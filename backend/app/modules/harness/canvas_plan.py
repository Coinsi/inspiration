"""Compile a saved canvas into ordinary, individually accountable media tasks.

Only the server can bind an approved task to a project target. A plan constructed
by the model or supplied in a request never receives such a binding. The direct
canvas worker never dispatches the chat-owned batches.
"""

import copy
import hashlib
import json
import uuid
from collections import defaultdict
from dataclasses import dataclass

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.orm import load_only

from app.adapters.contracts import ReferenceImage, reference_error
from app.core.errors import CapabilityUnsupported, Conflict, Forbidden
from app.core.localization import label_ref, msg
from app.core.permissions import require
from app.models.asset import Asset
from app.models.canvas import CanvasRun
from app.models.shot import Shot
from app.modules.canvas import service as canvas
from app.modules.canvas.schemas import StartRun
from app.modules.canvas.worker import node_inputs
from app.modules.generation import asset_sheets, references
from app.modules.generation import service as generation
from app.modules.generation.model_routing import quote_providers
from app.modules.harness import schemas
from app.modules.harness.media_tools import GenerateArgs, _points
from app.modules.skill.service import compose_documents


class CanvasPlan(BaseModel):
    model_config = ConfigDict(extra="forbid")

    canvas_id: uuid.UUID
    revision: int = Field(ge=0)
    target_node_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_-]{1,80}$")
    reuse_unchanged: bool = False


@dataclass
class Proposal:
    batch: CanvasRun
    plan: schemas.Plan
    estimates: dict[str, dict]
    nodes: dict[str, str]
    prompts: dict[str, str]

    def digest(self):
        return _digest({
            "fingerprints": self.batch.snapshot["fingerprints"],
            "sources": self.batch.steps,
            "controls": self.batch.snapshot["control_hashes"],
            "estimates": self.estimates,
            "plan": self.plan.model_dump(mode="json"),
            "prompts": self.prompts,
        })


def _digest(value):
    data = json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False)
    return hashlib.sha256(data.encode()).hexdigest()


def _controls(data):
    for name, role in (
        ("source_generation_id", "reference"),
        ("first_frame_id", "first_frame"),
        ("last_frame_id", "last_frame"),
    ):
        if data.get(name):
            yield references.Reference(generation_id=data[name], role=role)


def _static_media(db, ctx, snapshot, steps, nodes, keys):
    # Resolve all explicit frames and existing outputs in one authorized batch.
    ids = {
        item.generation_id for key in keys for item in _controls(nodes[key]["generate"])
    }
    for edge in snapshot["edges"]:
        if edge["target"] not in keys or edge["targetHandle"] != "reference":
            continue
        output = steps[edge["source"]].get("output", {})
        if gid := output.get("generation_id"):
            ids.add(uuid.UUID(gid))
    items = references.resolve_many(
        db, ctx.project.id, [references.Reference(generation_id=gid) for gid in ids],
        user_id=ctx.user.id,
    )
    if any(item["kind"] != "image" for item in items):
        raise CapabilityUnsupported(msg("canvas.imageSourceRequired"))
    return {item["id"]: item["blob_hash"] for item in items}


def _quote(provider, data, generation_input, refs, snapshot, key, asset_kind):
    caps = provider.capabilities()
    if problem := reference_error(refs, caps):
        raise CapabilityUnsupported(problem)
    prompt = generation_input.prompt_override
    if generation_input.request_type != "audio":
        prompt = generation.frozen_prompt(prompt, snapshot["project_guidance"])
        prompt, _ = compose_documents(snapshot["skill_snapshots"][key], prompt)
    if data["target_type"] != "asset" or generation_input.request_type != "image":
        asset_kind = None
    prompt, gen, sheet = asset_sheets.prepare_kind(asset_kind, generation_input, caps, prompt)
    gen = generation._validated_input(gen, caps, refs)
    request = generation._build_request(prompt, gen, refs)
    cost = asset_sheets.estimate_cost(provider, request, sheet)
    return prompt, {
        "estimated_points": float(_points(cost.points)),
        "request_type": gen.request_type.value,
        "reference_count": len(refs),
        "is_mock": gen.provider == "mock",
        "requires_execution_authorization": True,
        "submitted": False,
    }


def compile_plan(db, ctx, context, args, *, approval_key=None):
    require(ctx.role, "generation.trigger")
    document = canvas.get_canvas(
        db, ctx.project.id, args.canvas_id, lock=approval_key is not None
    )
    batch = canvas.prepare_run(
        db, ctx, document,
        StartRun(request_key=approval_key or uuid.UUID(int=0), **args.model_dump(
            exclude={"canvas_id"}
        )),
    )
    snapshot = batch.snapshot
    nodes = {node["id"]: node["data"] for node in snapshot["nodes"]}
    incoming = defaultdict(list)
    for edge in snapshot["edges"]:
        incoming[edge["target"]].append(edge)
    keys = {}
    for key in canvas.graph_order(snapshot):
        if nodes[key]["kind"] != "generate":
            batch.steps[key].update(status="succeeded", output=snapshot["resolved"][key])
        elif not batch.steps[key].get("reused"):
            keys[key] = f"canvas_{len(keys) + 1}"
    if not keys:
        raise Conflict(msg("canvas.allReusable"))
    if len(keys) > 64:
        raise CapabilityUnsupported(msg("canvas.planTooLarge"))
    selected = {(str(s["id"]), s["revision"]) for s in context.skill_snapshot}
    for key in keys:
        if any(
            (s["id"], s["revision"]) not in selected for s in snapshot["skill_snapshots"][key]
        ):
            raise Forbidden(msg("harness.generateOnlyTheFixedSkillVersionSelectedInThis"))
    providers = quote_providers(
        db, ctx.project.id, ctx.user.id, (nodes[k]["generate"]["provider"] for k in keys)
    )
    asset_ids = {
        uuid.UUID(nodes[k]["target_id"]) for k in keys if nodes[k]["target_type"] == "asset"
    }
    shot_ids = {
        uuid.UUID(nodes[k]["target_id"]) for k in keys if nodes[k]["target_type"] == "shot"
    }
    labels, asset_kinds = {}, {}
    if asset_ids:
        for asset in db.execute(
            select(Asset.id, Asset.type, Asset.name).where(
                Asset.project_id == ctx.project.id, Asset.id.in_(asset_ids),
                Asset.deleted_at.is_(None),
            )
        ):
            labels["asset", str(asset.id)] = asset.name
            asset_kinds[asset.id] = asset.type
    if shot_ids:
        for shot in db.execute(
            select(Shot.id, Shot.title).where(
                Shot.project_id == ctx.project.id, Shot.id.in_(shot_ids), Shot.deleted_at.is_(None)
            )
        ):
            labels["shot", str(shot.id)] = shot.title
    media = _static_media(db, ctx, snapshot, batch.steps, nodes, keys)
    snapshot["control_hashes"] = {str(gid): digest for gid, digest in media.items()}
    tasks, estimates, prompts = [], {}, {}
    # Missing future images are represented only in this in-memory quote. They
    # can never reach the batch, a receipt, a provider or the execution code.
    preview = copy.deepcopy(batch.steps)
    for key, tag in keys.items():
        data, edges = nodes[key], incoming[key]
        gen, refs = node_inputs(snapshot, key, data, edges, preview)
        static = []
        for edge in edges:
            if edge["targetHandle"] != "reference" or edge["source"] in keys:
                continue
            output = batch.steps[edge["source"]]["output"]
            if gid := output.get("generation_id"):
                if media[uuid.UUID(gid)] != output["blob_hash"]:
                    raise Conflict(msg("canvas.inputsChanged"))
                static.append(references.Reference(generation_id=gid))
        provider = providers[gen.provider]
        caps = provider.capabilities()
        for control in _controls(data["generate"]):
            feature = control.role if control.role != "reference" else "img2img"
            if feature not in caps.features and not (
                feature == "img2img" and "reference" in caps.features
            ):
                raise CapabilityUnsupported(msg(
                    "generation.supplierDoesNotIndicateSupportForFeature", feature=feature
                ))
            if control.role != "reference" and gen.request_type != "video":
                raise CapabilityUnsupported(
                    msg("generation.theFirstAndLastFramesAreOnlyUsedForVideo")
                )
            refs.append(ReferenceImage(
                blob_hash=media[control.generation_id],
                role="ref" if control.role == "reference" else control.role,
            ))
            static.append(control)
        if not gen.prompt_override.strip() or len(gen.prompt_override) > 6000:
            raise CapabilityUnsupported(msg("canvas.chatPromptLength"))
        prompt, estimates[tag] = _quote(
            provider, data, gen, refs, snapshot, key, asset_kinds.get(uuid.UUID(data["target_id"]))
        )
        prompts[key] = _digest(prompt)
        preview[key] = {"output": {"text": prompt, "blob_hash": _digest(key)}}
        params = GenerateArgs(
            provider=gen.provider, prompt=gen.prompt_override, request_type=gen.request_type,
            params=gen.params, provider_params=gen.provider_params, count=gen.count,
            references=static, skills=gen.skills,
        )
        tasks.append(schemas.TaskSpec(
            key=tag, kind="tool", tool="media.generate", expected_output="artifact",
            goal=data["label"] or key,
            dependencies=list(dict.fromkeys(
                keys[edge["source"]] for edge in edges if edge["source"] in keys
            )),
            arguments=params.model_dump(mode="json"),
        ))
        estimates[tag]["canvas"] = {
            "node_id": key, "target_type": data["target_type"], "target_id": data["target_id"],
            "target_name": labels.get((data["target_type"], data["target_id"])) or "",
            "canvas_id": str(document.id), "revision": document.revision,
            "inputs": [
                {"node_id": edge["source"], "type": edge["targetHandle"],
                 "name": nodes[edge["source"]]["label"]}
                for edge in edges
            ],
        }
    plan = schemas.Plan(
        summary=label_ref(
            "canvas.chatSummary", name=document.name, revision=document.revision,
            count=len(tasks), reused=sum(bool(s.get("reused")) for s in batch.steps.values()),
        ),
        tasks=tasks,
    )
    if len(plan.model_dump_json().encode()) > 1_000_000:
        raise CapabilityUnsupported(msg("canvas.planTooLarge"))
    return Proposal(batch, plan, estimates, {tag: k for k, tag in keys.items()}, prompts)


def propose(db, ctx, context, args):
    proposal = compile_plan(db, ctx, context, args)
    return {
        "canvas_id": str(args.canvas_id), "revision": args.revision,
        "proposed_tasks": len(proposal.plan.tasks), "submitted": False,
        "approval": {
            "request": args.model_dump(mode="json"),
            "digest": proposal.digest(),
            "plan": proposal.plan.model_dump(mode="json"),
            "estimates": proposal.estimates,
        },
    }


def review(db, ctx, run, parent, plan, key):
    from app.modules.harness.plan_contracts import assert_frozen_tool, tool_context

    pending = parent.state["pending_canvas"]
    context = tool_context(run, parent.specification)
    contract = parent.state.get("contract") or parent.specification.get("contract", {})
    assert_frozen_tool("canvas.plan", contract, ctx=ctx, context=context)
    proposal = compile_plan(
        db, ctx, context, CanvasPlan.model_validate(pending["request"]),
        approval_key=uuid.uuid5(parent.id, str(key)),
    )
    if proposal.digest() != pending["digest"] or proposal.plan != plan:
        raise Conflict(msg("canvas.inputsChanged"))
    return proposal


def bind(db, ctx, run, tasks, proposal):
    batch = proposal.batch
    # Distinct non-dispatchable status also protects a rolling upgrade where
    # an older standalone canvas worker still searches for 'running'.
    batch.status = "agent_running"
    batch.snapshot = {
        **batch.snapshot,
        "agent_run_id": str(run.id),
        "conversation_id": str(run.conversation_id),
        "prompts": proposal.prompts,
    }
    canvas.record_run(db, ctx, batch)
    nodes = {}
    for task in tasks:
        key = proposal.nodes[task.specification["key"]]
        nodes[str(task.id)] = key
        task.specification = {
            **task.specification,
            "canvas_binding": {"batch": str(batch.id), "node": key},
        }
    run.context = {
        **run.context,
        "canvas_batches": {
            **run.context.get("canvas_batches", {}),
            str(batch.id): {"nodes": nodes, "state": "agent_running", "terminal": {}},
        },
    }


def existing_job(db, run, task, request_key):
    from app.models.generation import GenerationJob

    record = run.context.get("budget_reservations", {}).get(str(request_key))
    if not record:
        return None
    job = db.get(GenerationJob, uuid.UUID(record["job_id"]))
    if not job or (
        job.project_id != run.project_id or job.created_by != run.created_by
        or job.input_snapshot.get("harness_origin", {}).get("request_key") != str(request_key)
    ):
        raise Conflict(msg("harness.theSystemRequestIdentifierBelongsToAnotherExecutionStep"))
    return job


def _reference_sources(nodes, edges, steps, data):
    sources = []
    for edge in edges:
        if edge["targetHandle"] != "reference":
            continue
        prior = steps[edge["source"]]["output"]
        if gid := prior.get("generation_id"):
            sources.append({"generation_id": gid, "role": "reference"})
        else:
            asset = nodes[edge["source"]]
            if asset["kind"] != "asset" or not prior.get("blob_hash"):
                raise Forbidden(msg("canvas.imageSourceRequired"))
            sources.append({"asset_id": asset["target_id"], "role": "reference"})
    sources.extend(item.model_dump(mode="json") for item in _controls(data["generate"]))
    return sources


def submit(db, ctx, run, task, args, binding):
    """Called under the production lock, before dispatch, inside the budget savepoint."""
    batch_id, key = binding["batch"], binding["node"]
    link = run.context.get("canvas_batches", {}).get(batch_id, {})
    if (
        link.get("nodes", {}).get(str(task.id)) != key
        or task.state.get("plan_grant") not in run.context.get("plan_grants", [])
        or args.model_dump(mode="json") != task.specification["arguments"]
    ):
        raise Forbidden(msg("canvas.chatProposalOnly"))
    batch = db.get(CanvasRun, uuid.UUID(batch_id), populate_existing=True, with_for_update=True)
    if (
        not batch or batch.status != "agent_running"
        or batch.project_id != run.project_id or batch.created_by != run.created_by
        or batch.snapshot.get("agent_run_id") != str(run.id)
    ):
        raise Conflict(msg("canvas.manageInChat"))
    snapshot = batch.snapshot
    nodes = {n["id"]: n["data"] for n in snapshot["nodes"]}
    edges = [e for e in snapshot["edges"] if e["target"] == key]
    data, step = nodes[key], batch.steps[key]
    if step.get("job_id") or any(
        batch.steps[e["source"]].get("status") != "succeeded" for e in edges
    ):
        raise Conflict(msg("canvas.inputsChanged"))
    gen, refs = node_inputs(snapshot, key, data, edges, batch.steps)
    if gen.prompt_override != args.prompt or gen.provider != args.provider:
        raise Conflict(msg("canvas.inputsChanged"))
    sources = _reference_sources(nodes, edges, batch.steps, data)
    job = generation.submit(
        db, ctx, data["target_type"], uuid.UUID(data["target_id"]), gen,
        extra_references=refs,
        skill_snapshot=snapshot["skill_snapshots"][key],
        project_guidance=snapshot["project_guidance"],
        execution_origin={"run_id": batch_id, "node_id": key, "attempt": 1},
        defer_dispatch=True,
    )
    attached = job.input_snapshot["references"]
    if len(sources) != len(attached):
        raise Conflict(msg("canvas.inputsChanged"))
    for source, ref in zip(sources, attached, strict=True):
        pinned = snapshot["control_hashes"].get(source.get("generation_id"))
        if pinned is not None and pinned != ref["blob_hash"]:
            raise Conflict(msg("canvas.inputsChanged"))
    if (
        _digest(job.input_snapshot["prompt"]) != snapshot["prompts"][key]
        or _points(job.estimated_cost)
        > _points(task.specification["contract"]["preflight"]["estimated_points"])
    ):
        raise Conflict(msg("canvas.inputsChanged"))
    job.input_snapshot = {
        **job.input_snapshot, "work_id": str(run.work_id) if run.work_id else None,
        "reference_sources": sources,
    }
    batch.steps = {
        **batch.steps, key: {"status": "running", "job_id": str(job.id), "attempt": 1}
    }
    return job


def _status(run, tasks):
    statuses = {t.status for t in tasks}
    if statuses == {"succeeded"}:
        return "succeeded"
    if run.status in {"canceled", "superseded"}:
        return "canceled"
    if run.status == "paused" and run.error.get("code") == "PERMISSION_REVOKED":
        return "agent_inactive"
    if run.status == "paused" or (run.status == "needs_attention" and "uncertain" in statuses):
        return "paused"
    if statuses <= {"failed", "blocked", "canceled", "superseded", "succeeded"}:
        return "failed" if "failed" in statuses else "canceled"
    return "agent_running"


def _guard_resume(db, batch):
    canvas.get_canvas(db, batch.project_id, batch.canvas_id, lock=True)
    if db.scalar(select(CanvasRun.id).where(
        CanvasRun.canvas_id == batch.canvas_id, CanvasRun.id != batch.id,
        CanvasRun.status.in_(["running", "paused", "agent_running"]),
    ).limit(1)):
        raise Conflict(msg("canvas.thisCanvasHasUnfinishedBatchesPleaseContinueOrCancel"))


def sync(db, run, rows):
    """Project only verified outputs. Idle polling performs no extra SQL or writes."""
    from app.modules.canvas.worker import _reconcile

    tasks = {str(t.id): t for t in rows}
    updates = {}
    for batch_id, info in run.context["canvas_batches"].items():
        members = [tasks[tid] for tid in info["nodes"]]
        terminal = {
            info["nodes"][str(t.id)]: t.status for t in members
            if t.status in {"succeeded", "failed", "canceled", "superseded"}
        }
        status = _status(run, members)
        if status == info["state"] and terminal == info.get("terminal", {}):
            continue
        updates[uuid.UUID(batch_id)] = {
            "state": status, "nodes": info["nodes"], "terminal": terminal,
        }
    if not updates:
        return
    batches = db.scalars(
        select(CanvasRun).where(
            CanvasRun.id.in_(updates), CanvasRun.project_id == run.project_id,
            CanvasRun.created_by == run.created_by,
        ).options(load_only(
            CanvasRun.id, CanvasRun.project_id, CanvasRun.canvas_id, CanvasRun.created_by,
            CanvasRun.status, CanvasRun.steps, CanvasRun.error,
        )).order_by(CanvasRun.id).with_for_update().execution_options(populate_existing=True)
    ).all()
    if len(batches) != len(updates):
        raise Conflict(msg("canvas.theBatchDoesNotExist"))
    for batch in batches:
        item = updates[batch.id]
        if (
            batch.status in {"failed", "agent_inactive"}
            and item["state"] in {"agent_running", "paused"}
        ):
            _guard_resume(db, batch)
        steps = copy.deepcopy(batch.steps)
        completed = {}
        for key in item["nodes"].values():
            status = item["terminal"].get(key)
            step = steps[key]
            if status == "succeeded" and step["status"] != "succeeded":
                completed[key] = step
            if status == "failed":
                step.update(status="failed", error=msg("canvas.chatNodeFailed"))
            elif status in {"canceled", "superseded"}:
                step.update(status="canceled")
            elif not status and step["status"] == "failed":
                step.update(status="running" if step.get("job_id") else "waiting")
                step.pop("error", None)
        if completed:
            _reconcile(db, batch, completed)
            if any(step.get("status") != "succeeded" for step in completed.values()):
                raise Conflict(msg("canvas.missingResult"))
        batch.steps = steps
        batch.status = item["state"]
        batch.error = msg("canvas.chatNodeFailed") if batch.status == "failed" else None
    run.context = {
        **run.context,
        "canvas_batches": {
            **run.context["canvas_batches"],
            **{str(key): value for key, value in updates.items()},
        },
    }
