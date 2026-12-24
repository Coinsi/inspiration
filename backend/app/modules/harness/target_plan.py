"""Batch explicit generation candidates into versioned project destinations."""

import uuid
from dataclasses import dataclass
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from app.core.errors import CapabilityUnsupported, Conflict
from app.core.localization import label_ref, msg
from app.core.permissions import require
from app.modules.generation import asset_sheets, references, shot_references, workbench
from app.modules.generation import service as generation
from app.modules.generation.model_routing import quote_providers
from app.modules.harness import project_tools, schemas, story_inputs
from app.modules.harness.compiled_plans import model_identity
from app.modules.harness.media_tools import GenerateArgs, _create_request, _points
from app.modules.identity.preferences import guide
from app.modules.skill.service import compose_documents, version_batches
from app.modules.tools.registry import fingerprint


class Destination(project_tools.FileReference):
    kind: Literal["shot", "asset"]


class Item(BaseModel):
    model_config = ConfigDict(extra="forbid")
    target: Destination
    generation: GenerateArgs


class Request(BaseModel):
    model_config = ConfigDict(extra="forbid")
    items: list[Item] = Field(min_length=1, max_length=64)


@dataclass
class Proposal:
    plan: schemas.Plan
    estimates: dict
    bindings: dict

    @property
    def digest(self):
        return fingerprint([self.plan.model_dump(mode="json"), self.bindings])


def _destinations(db, ctx, context, items):
    unique = {(t.kind, t.id): t for t in (item.target for item in items)}
    # Multiple variations of one target must agree about which version was read.
    if any(item.target != unique[item.target.kind, item.target.id] for item in items):
        raise Conflict(msg("projectTools.changed"))
    validate_destination_scope(context, unique)
    records = project_tools.bind_files(db, ctx, list(unique.values()), destinations=True)
    return dict(zip(unique, records, strict=True))


def validate_destination_scope(context, unique):
    fixed = {
        (item["kind"], item["id"]): project_tools.FileReference.model_validate(
            {k: item[k] for k in ("kind", "id", "expected_updated_at")}
        )
        for item in context.input_context.get("project_files", [])
        if item.get("kind") in {"shot", "asset"}
    }
    from app.modules.harness.authoring import check_scope

    # File pins identify an input version. They cannot widen a write grant.
    check_scope(context, {(kind, str(ident)) for kind, ident in unique})
    for kind, ident in unique:
        ref = fixed.get((kind, str(ident)))
        if ref and ref.expected_updated_at != unique[kind, ident].expected_updated_at:
            raise Conflict(msg("projectTools.changed"))


def compile_plan(db, ctx, context, args):
    require(ctx.role, "generation.trigger")
    require(ctx.role, "agent.run")
    if len(args.model_dump_json().encode()) > 512_000:
        raise CapabilityUnsupported(msg("targetPlan.tooLarge"))
    destinations = _destinations(db, ctx, context, args.items)
    requests = [_create_request(context, i.generation, uuid.UUID(int=0)) for i in args.items]
    # Count is the supported way to ask for variations. Compare the normalized
    # request, including inherited work and trimmed prompts, before pricing.
    seen = set()
    for item, request in zip(args.items, requests, strict=True):
        signature = (
            item.target.kind, item.target.id,
            fingerprint(request.model_dump(mode="json", exclude={"count"})),
        )
        if signature in seen:
            raise Conflict(msg("targetPlan.duplicate"))
        seen.add(signature)
    story_inputs.attach(
        db, ctx, requests, [item.target.model_dump(mode="json") for item in args.items],
        context.input_context.get("studio"),
    )
    direct = {}
    providers = quote_providers(
        db, ctx.project.id, ctx.user.id, (r.provider for r in requests), direct_snapshots=direct
    )
    limits = {name: provider.capabilities() for name, provider in providers.items()}
    media = references.resolve_many(
        db,
        ctx.project.id,
        [ref for r in requests for ref in r.references],
        user_id=ctx.user.id,
        allow_audio=any(r.request_type == "video" for r in requests),
    )
    skills = version_batches(
        db,
        ctx.project.id,
        [r.skills if r.request_type != "audio" else [] for r in requests],
        actor_id=ctx.user.id,
    )
    tasks, quotes, bindings = [], {}, {}
    offset = 0
    for item, request, documents in zip(args.items, requests, skills, strict=True):
        target, arguments = item.target, item.generation
        key = f"candidate_{len(tasks) + 1}"
        destination = destinations[target.kind, target.id]
        title = destination["name"] or destination["code"] or str(target.id)
        provider, caps = providers[request.provider], limits[request.provider]
        end = offset + len(request.references)
        gen, refs = workbench._prepare_input(request, caps, media[offset:end])
        labels = [
            {"role": r.role, "name": m["title"][:120]}
            for r, m in zip(request.references, media[offset:end], strict=True)
        ]
        offset = end
        labels.extend(request._shot_labels)
        prompt = gen.prompt_override
        if request.request_type != "audio":
            prompt = guide(db, ctx.project.id, prompt, "generation")
        prompt, provenance = compose_documents(documents, prompt)
        category = destination["asset_kind"] if gen.request_type == "image" else None
        prompt, gen, sheet = asset_sheets.prepare_kind(category, gen, caps, prompt)
        gen = generation._validated_input(gen, caps, refs)
        payload = generation._build_request(prompt, gen, refs)
        price = _points(asset_sheets.estimate_cost(provider, payload, sheet).points)
        snapshot = (
            provider.snapshot() if hasattr(provider, "snapshot") else direct[request.provider]
        )
        metadata = {
            "target_type": target.kind,
            "target_id": str(target.id),
            "target_name": title,
            **({"continuity": shot_references.summary(request)} if request._continuity else {}),
            "code": destination["code"],
            "inputs": labels,
            "sheet": bool(sheet),
            "skills": [s["name"] for s in provenance],
        }
        bindings[key] = {
            "target": target.model_dump(mode="json"),
            **({
                "story": story_inputs.pin(request), "sources": shot_references.sources(request)
            } if request._continuity else {}),
            "metadata": metadata,
            "prompt_hash": fingerprint(payload.prompt),
            "model": model_identity(snapshot),
            "params": payload.provider_params,
            "sheet": sheet,
            "skills": provenance,
            "references": [
                {"role": ref.role, "kind": ref.kind, "blob_hash": ref.blob_hash} for ref in refs
            ],
            "points": str(price),
        }
        quotes[key] = {
            "target": metadata,
            **({"media_inputs": bindings[key]["references"]} if request._continuity else {}),
            "binding_digest": fingerprint(bindings[key]),
            "estimated_points": float(price),
            "request_type": gen.request_type.value,
            "reference_count": len(refs),
            "is_mock": gen.provider == "mock",
            "requires_execution_authorization": True,
            "submitted": False,
        }
        tasks.append(
            schemas.TaskSpec(
                key=key,
                kind="tool",
                tool="media.generate",
                expected_output="artifact",
                goal=label_ref(
                    "targetPlan.shot" if target.kind == "shot" else "targetPlan.asset", title=title
                ),
                arguments=arguments.model_dump(mode="json"),
            )
        )
    return Proposal(
        schemas.Plan(summary=label_ref("targetPlan.summary", count=len(tasks)), tasks=tasks),
        quotes,
        bindings,
    )


def propose(db, ctx, context, args):
    proposal = compile_plan(db, ctx, context, args)
    return {
        "proposed_tasks": len(args.items),
        "submitted": False,
        "approval": {
            "request": args.model_dump(mode="json"),
            "digest": proposal.digest,
            "plan": proposal.plan.model_dump(mode="json"),
            "estimates": proposal.estimates,
        },
    }


def review(db, ctx, context, parent, plan, command):
    pending = parent.state["pending_target"]
    proposal = compile_plan(db, ctx, context, Request.model_validate(pending["request"]))
    if proposal.digest != pending["digest"] or proposal.plan != plan:
        raise Conflict(msg("targetPlan.changed"))
    return proposal


def bind(db, ctx, run, tasks, proposal):
    for task in tasks:
        key = task.specification["key"]
        task.specification = {**task.specification, "target_binding": proposal.bindings[key]}


def validate_job(task, job, snapshot):
    binding = task.specification["target_binding"]
    original = task.specification["arguments"]
    preflight = task.specification["contract"]["preflight"]
    if (
        preflight.get("binding_digest") != fingerprint(binding)
        or preflight.get("target") != binding["metadata"]
        or job.target_type != binding["target"]["kind"]
        or str(job.target_id) != binding["target"]["id"]
        or job.provider != original["provider"]
        or snapshot.get("operation", "generate") != "generate"
        or snapshot.get("request_type") != original["request_type"]
        or snapshot.get("count") != original["count"]
        or snapshot.get("params") != original["params"]
        or snapshot.get("provider_params") != binding["params"]
        or snapshot.get("skills") != binding["skills"]
        or snapshot.get("asset_sheet") != binding["sheet"]
        or snapshot.get("reference_sources") != binding.get("sources", original["references"])
        or snapshot.get("references") != binding["references"]
        or fingerprint(snapshot.get("prompt")) != binding["prompt_hash"]
        or model_identity(snapshot) != binding["model"]
        or _points(job.estimated_cost) != _points(binding["points"])
    ):
        raise Conflict(msg("targetPlan.changed"))


def current(db, ctx, binding):
    if story := binding.get("story"):
        story_inputs.restore(db, ctx, story)
    else:
        project_tools.bind_files(db, ctx, [Destination.model_validate(binding["target"])])


def submit(db, ctx, run, task, args, data, binding):
    from app.modules.harness.compiled_plans import check_destination

    destination = Destination.model_validate(binding["target"])
    check_destination(run, task, destination.kind, destination.id)
    if story := binding.get("story"):
        story_inputs.restore(db, ctx, story, data)
    _, gen, refs = workbench.prepare(db, ctx, data)
    job = workbench._persist_job(
        db, ctx, data, gen, refs, None, target=(destination.kind, str(destination.id))
    )
    # The shot recipe was just reloaded above. The dispatch worker repeats
    # that check in its own transaction before contacting the provider.
    if not story:
        current(db, ctx, binding)
    validate_job(task, job, job.input_snapshot)
    return job
