"""Bounded task handoff and stable result references, separate from chat windows."""

import hashlib
import json
import uuid

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import case, select, true

from app.core.errors import Conflict, NotFound
from app.core.jsonb import jsonb_record
from app.core.localization import label_ref, msg
from app.models.harness import ProductionRun, ProductionTask
from app.modules.harness import saved_resources
from app.modules.tools import capabilities, registry

JOB_PRODUCERS = {
    "sandbox.run",
    "media.generate",
    "media.process",
    "media.export_timeline",
    "engineering.preview",
}
JOB_TOOLS = JOB_PRODUCERS | {
    "media.job_observe",
    "media.resume_receipt",
    "engineering.preview_status",
}
CANDIDATES = {"engineering.propose", "engineering.compose", "engineering.selective_edit"}


def consume_recovered_action(state, operation):
    """Mirror successful tool dispatch when the worker lost its receipt."""
    pending = state.get("pending_action")
    if pending is None:
        return dict(state)
    if (
        not isinstance(pending, dict)
        or pending.get("kind") != "tool" or pending.get("tool") != operation.get("tool")
        or registry.fingerprint(pending.get("arguments"))
        != registry.fingerprint(operation.get("arguments"))
    ):
        return None
    return {
        k: v for k, v in state.items()
        if k not in {
            "pending_action", "pending_memory_versions", "pending_model_context",
            "pending_retry", "authorized_receipt_job_id",
        }
    }


def bind_retry(state, action):
    """An explicit user retry fixes the tool and its original arguments."""
    return {
        **{k: v for k, v in state.items() if k not in {
            "pending_model_context", "pending_memory_versions", "authorized_receipt_job_id",
        }},
        "pending_action": action,
        "pending_retry": registry.fingerprint(action["arguments"]),
    }


def _receipt_control(state, pending):
    approved = state.get("authorized_receipt_job_id")
    return (
        bool(approved) and approved == state.get("waiting_job_id")
        and pending.get("kind") == "tool" and pending.get("tool") == "media.resume_receipt"
        and pending.get("arguments") == {"job_id": approved}
    )


def delivery_action(action):
    """Parse a server-frozen selection, including requests persisted before this upgrade."""
    from app.modules.harness import schemas

    refs = action.get("artifacts")
    if not isinstance(refs, list) or not refs:
        raise Conflict(msg("harness.decisionChanged"))
    # A coordinator may deliver the entire collection. The model's schema only
    # permits a short explicit list. Never feed an expanded collection to it.
    selected = refs if len(refs) <= schemas.MAX_FINISH_SELECTION else []
    return schemas.FinishAction.model_validate({**action, "artifacts": selected}), refs


def bind_delivery(state, action, requirements):
    """Keep the original Finish and fixed file identities together on the next lease."""
    pending, refs = delivery_action(action)
    serialized = pending.model_dump(mode="json")
    state["pending_action"] = serialized
    state["pending_delivery"] = {
        "references": refs if not pending.artifacts else [],
        "requirements": requirements,
        "fingerprint": registry.fingerprint([serialized, refs, requirements]),
    }


def delivery_selection(state):
    pending = state.get("pending_action") or {}
    binding = state["pending_delivery"]
    refs = binding.get("references") or pending.get("artifacts")
    if (
        pending.get("kind") != "finish" or not isinstance(refs, list) or not refs
        or (pending.get("artifacts") and pending["artifacts"] != refs)
        or state.get("pending_memory_versions") or state.get("pending_model_context")
        or binding.get("fingerprint")
        != registry.fingerprint([pending, refs, binding.get("requirements")])
    ):
        raise Conflict(msg("harness.decisionChanged"))
    return refs


def pending_origin(state):
    """A model switch can discard tentative model output, never a proven control.

    The caller still rechecks the live contract, budget, ownership and lease
    before any effect. Older receipt grants were bound to a single job ID.
    """
    pending = state.get("pending_action") or {}
    if "pending_delivery" in state:
        delivery_selection(state)
        return "delivery"
    if "pending_retry" in state:
        if (
            pending.get("kind") != "tool" or pending.get("tool") != "media.generate"
            or state.get("pending_retry") != registry.fingerprint(pending.get("arguments"))
            or state.get("pending_model_context") or state.get("pending_memory_versions")
        ):
            raise Conflict(msg("harness.decisionChanged"))
        return "credit_retry"
    if not pending or state.get("pending_model_context") or state.get("pending_memory_versions"):
        return None
    if "connection_retry" in state:
        if (
            pending.get("kind") != "tool" or pending.get("tool") != "cloud.search"
            or registry.fingerprint(pending) != state["connection_retry"]
        ):
            raise Conflict(msg("harness.decisionChanged"))
        return "connection"
    if _receipt_control(state, pending):
        return "receipt_control"
    if outline := state.get("outline"):
        from app.modules.harness import assembly

        if assembly.pending_step(state):
            return "assembly"
        sources = outline.get("sources", [])
        if (
            len(sources) == 1 and pending.get("kind") == "tool"
            and pending.get("tool") == "project.read" and pending.get("arguments") == sources[0]
        ):
            return "outline_read"
    return None


def effective_steps(steps):
    """Upgrade a provisional observation in place, including pre-upgrade histories.

    Keep the separate submission (and any other explicit reads). Only the
    adjacent, unvalidated waiting receipt for the same job is superseded.
    """
    result = []
    for step in steps:
        receipt = step.get("receipt") or {}
        if result and receipt.get("tool") == "media.job_observe":
            previous = result[-1]
            raw = previous.get("receipt") or {}
            data, observed = receipt.get("data"), raw.get("data")
            if (
                previous.get("fingerprint")
                and raw.get("tool") == "media.job_observe"
                and isinstance(data, dict)
                and isinstance(observed, dict)
                and observed.get("job_id")
                and observed["job_id"] == data.get("job_id")
                and observed.get("records_ready")
                and "technical_validated" not in observed
                and "technical_validated" in data
            ):
                result.pop()
        result.append(step)
    return result


def decision_inputs(packet, *, generation=None):
    """Hash semantic inputs only. Usage counters and the lease change on recovery."""
    values = {
        key: value for key, value in packet.items()
        if key not in {"resources", "checkpoint", "context", "tools"}
    }
    values["generation"] = generation
    values["tools"] = [
        {key: tool.get(key) for key in ("name", "version", "available", "contract_version")}
        for tool in packet.get("tools", [])
    ]
    data = json.dumps(values, ensure_ascii=False, sort_keys=True, default=str)
    return hashlib.sha256(data.encode()).hexdigest()


def decision_proof(operation):
    # A pause/resume also increments the run revision. The actual scope, file pins,
    # policy, task revision and earlier decisions have separate version checks.
    keys = ("engine", "context_hash", "task_revision", "tool_versions", "input_hash")
    return {k: operation.get(k) for k in keys}


def link_key(receipt):
    data = receipt.get("data")
    if receipt.get("status") != "succeeded" or not isinstance(data, dict):
        return None
    tool = receipt.get("tool")
    # Older server-side batch locators contained just a job ID. The SQL
    # projection can also include an empty preview field. Treat these as
    # observations, never as submissions, and still check ownership on use.
    if (
        tool is None and data.get("job_id") and not data.get("preview_job_id")
        and data.keys() <= {"job_id", "preview_job_id"}
    ):
        tool = "media.job_observe"
    if not isinstance(tool, str):
        return None
    if tool in JOB_TOOLS:
        kind, ident = "job", data.get("job_id") or data.get("preview_job_id")
    elif tool in CANDIDATES:
        kind, ident = "change", data.get("change_id") or data.get("id")
    elif tool in {"media.transcribe", "media.transcription_status"}:
        kind, ident = "transcription", data.get("transcription_id")
    else:
        return None
    try:
        return kind, str(uuid.UUID(str(ident)))
    except ValueError:
        return None


def snapshot(state):
    """Older executors use checkpoint for their own progress, sometimes an integer."""
    value = state.get("agent_checkpoint", state.get("checkpoint"))
    if (
        isinstance(value, dict)
        and isinstance(value.get("counts"), dict)
        and isinstance(value.get("links"), dict)
        and isinstance(value.get("recent"), list)
    ):
        return value
    return {}


def record(state, receipt, attempt, *, status):
    """Only server tool receipts enter this index; never trust suggested artifact IDs."""
    tool = receipt.get("tool")
    if not tool or not receipt.get("status"):
        return
    checkpoint = snapshot(state) or {"counts": {}, "links": {}, "recent": []}
    state["agent_checkpoint"] = checkpoint
    if state.get("checkpoint") is checkpoint:
        del state["checkpoint"]
    counts = checkpoint["counts"]
    counts[tool] = counts.get(tool, 0) + 1
    entry = {
        "attempt_id": str(attempt.id),
        "number": attempt.number,
        "started_at": attempt.created_at.isoformat()
        if getattr(attempt, "created_at", None)
        else "",
        "tool": tool,
        "status": status,
        "outcome": receipt["status"],
    }
    if ((receipt.get("error") or {}).get("detail") or {}).get("reason") == "invalid_tool_arguments":
        entry["invalid_arguments"] = True
    link = link_key(receipt)
    if link:
        kind, ident = link
        entry.update(kind=kind, id=ident)
        # At most one new identity per action, already bounded by the task policy.
        key = f"{kind}:{ident}"
        prior = checkpoint["links"].get(key, {})
        checkpoint["links"][key] = {
            "first_number": prior.get("first_number", prior.get("number", attempt.number)),
            "source_tool": prior.get("source_tool", prior.get("tool", tool)),
            "kind": kind,
            "id": ident,
            "tool": tool,
            "number": attempt.number,
        }
    checkpoint["recent"] = [*checkpoint["recent"], entry][-24:]


def references(state):
    return sorted(snapshot(state).get("links", {}).values(), key=lambda x: x["number"])


def direct_result(task):
    """Match evidence_view.leaf_receipts for a live task or complete ORM row."""
    result = task.result
    if result.get("receipts") and (
        getattr(task, "dependencies", None) or task.state.get("children")
    ):
        # Reconstruct the composite's sources from current edges. A legacy
        # leaf may have no other record of its own job than this list.
        return {k: v for k, v in result.items() if k != "receipts"}
    return result


def job_sources(state, result):
    """First submission order survives observations and out-of-order callbacks."""
    links = sorted(
        snapshot(state).get("links", {}).values(),
        key=lambda link: link.get("first_number", link["number"])
    )
    ids = {
        uuid.UUID(link["id"]): link.get("source_tool", link["tool"])
        for link in links if link["kind"] == "job"
    }
    # Old task states have no index. Collect direct receipts before aggregates.
    direct = [s.get("receipt") for s in state.get("steps", [])]
    for receipt in [*direct, state.get("job_receipt"), result]:
        link = link_key(receipt) if isinstance(receipt, dict) else None
        if link and link[0] == "job":
            ids.setdefault(uuid.UUID(link[1]), receipt.get("tool") or "media.job_observe")
    for receipt in result.get("receipts", []):
        link = link_key(receipt) if isinstance(receipt, dict) else None
        if link and link[0] == "job":
            ids.setdefault(uuid.UUID(link[1]), "aggregate")
    return ids


def receipts(state):
    """Minimal locators only. Verification must fetch the live row before accepting it."""
    for link in references(state):
        key = {"job": "job_id", "change": "change_id", "transcription": "transcription_id"}[
            link["kind"]
        ]
        yield {
            "tool": link["tool"],
            "status": "succeeded",
            "data": {key: link["id"]},
            "locator_only": True,
        }


def handoff(task):
    checkpoint = snapshot(task.state)
    if not checkpoint or task.attempts <= 10:
        return {}
    links = references(task.state)
    return {
        "task_id": str(task.id),
        "attempt": task.attempts,
        "tool_counts": checkpoint["counts"],
        "latest_links": links[-12:],
        "total_links": len(links),
        "more": "production.read_result",
    }


def _pinned_receipts(value):
    """Keep the validated locator and its source together, never infer a pass from a job id."""
    for receipt in value.get("receipts", [value]):
        if not isinstance(receipt, dict) or receipt.get("status") != "succeeded":
            continue
        data = receipt.get("data")
        if not isinstance(data, dict) or data.get("technical_validated") is not True:
            continue
        for output in data.get("outputs", []):
            ref = output.get("reference")
            if (
                not isinstance(ref, dict)
                or not ref.get("expected_blob_hash")
                or output.get("technical_validation", {}).get("status") != "passed"
            ):
                continue
            yield {
                "tool": receipt.get("tool"),
                "status": "succeeded",
                "data": {
                    **{k: data[k] for k in ("job_id", "preview_job_id", "is_mock") if k in data},
                    "technical_validated": True,
                    "outputs": [
                        {
                            "kind": output.get("kind"),
                            "reference": {
                                k: ref.get(k) for k in ("kind", "id", "expected_blob_hash")
                            },
                            "technical_validation": {"status": "passed"},
                        }
                    ],
                },
            }


def validation_progress(status, result):
    """Show only the checked prefix. A file count is not a delivery receipt."""
    if status not in {"validating_job", "running"}:
        return {}
    done, total = result.get("validated_files"), result.get("total_files")
    if type(done) is int and type(total) is int and 0 < done < total:
        return {"validation": {"done": done, "total": total}}
    return {}


def validated_media_counts(receipt):
    """A presentation hint only. Delivery still resolves actual files and checks them."""
    if (
        receipt.get("tool") != "media.job_observe" or receipt.get("status") != "succeeded"
        or not isinstance(data := receipt.get("data"), dict)
        or data.get("status") != "succeeded" or not data.get("job_id")
        or data.get("technical_validated") is not True
        or not isinstance(data.get("is_mock"), bool)
    ):
        return None
    kinds = {"image", "video", "audio"}
    if receipt.get("truncated"):
        # Recompaction for a high fan-in cannot count only the first few pinned files.
        counts = data.get("validated_media_counts")
        if (
            isinstance(counts, dict) and counts and counts.keys() <= kinds
            and all(type(n) is int and n > 0 for n in counts.values())
        ):
            return counts
        return None
    outputs = data.get("outputs")
    if not isinstance(outputs, list) or not outputs:
        return None
    counts = {}
    seen = set()
    for item in outputs:
        if not isinstance(item, dict):
            return None
        kind, ref, check = item.get("kind"), item.get("reference"), item.get("technical_validation")
        if (
            not isinstance(kind, str) or kind not in kinds
            or not isinstance(ref, dict) or ref.get("kind") != "generation"
            or not isinstance(ref.get("id"), str) or not ref["id"] or ref["id"] in seen
            or not ref.get("expected_blob_hash")
            or not isinstance(check, dict) or check.get("status") != "passed"
        ):
            return None
        seen.add(ref["id"])
        counts[kind] = counts.get(kind, 0) + 1
    return counts


def compact_result(value, *, max_bytes=2800):
    """Bound inline copies. Full results remain addressable on the original node."""
    if len(json.dumps(value, ensure_ascii=False, default=str).encode()) <= max_bytes:
        return value
    data = value.get("data")
    if not isinstance(data, dict):
        data = {}
    preview = 130 if value.get("total_saved") and max_bytes < 1800 else 280
    summary = {
        "truncated": True,
        "more": "production.read_result",
        "message": str(value.get("message", ""))[:preview],
        "tool": value.get("tool"),
        "status": value.get("status"),
        "data": {
            key: data[key]
            for key in (
                "id",
                "job_id",
                "change_id",
                "preview_job_id",
                "transcription_id",
                "technical_validated",
                "status",
            )
            if key in data
            and isinstance(data[key], (str, bool, int))
            and len(str(data[key])) <= 100
        },
        "verified_count": value.get("verified_count", len(value.get("verified_outputs") or [])),
    }
    if counts := validated_media_counts(value):
        summary["data"].update(validated_media_counts=counts, is_mock=data["is_mock"])
    # A downstream compositor needs the original fixed inputs, not just an output count.
    # Selectors in finish.artifacts determine which of several intermediates were delivered.
    pins = []
    remaining = max_bytes - len(json.dumps(summary, ensure_ascii=False).encode()) - 16
    selected = {
        item["reference"]["id"]
        for item in value.get("verified_outputs", [])
        if isinstance(item.get("reference"), dict) and item["reference"].get("id")
    }
    for pin in _pinned_receipts(value):
        if selected and pin["data"]["outputs"][0]["reference"]["id"] not in selected:
            continue
        remaining -= len(json.dumps(pin, ensure_ascii=False).encode()) + 2
        if remaining < 0:
            break
        pins.append(pin)
    if pins:
        summary["receipts"] = pins
    if value.get("total_saved"):
        budget = max_bytes - len(json.dumps(summary, ensure_ascii=False).encode()) - 48
        summary.update(saved_resources.handoff(value, budget=budget))
    return summary


class ReadResult(BaseModel):
    model_config = ConfigDict(extra="forbid")
    task_id: uuid.UUID | None = None
    offset: int = Field(default=0, ge=0)
    message_offset: int = Field(default=0, ge=0)
    output_offset: int = Field(default=0, ge=0)


def read_result(db, ctx, context, args):
    """Only immediate, live graph edges may disclose prior task content to the model."""
    execution = context.input_context.get("execution", {})
    try:
        run_id, task_id = (uuid.UUID(str(execution[k])) for k in ("run_id", "task_id"))
    except (KeyError, ValueError):
        raise NotFound(msg("harness.theProductionTaskDoesNotExist")) from None
    ident = args.task_id or task_id
    # Return only the caller's graph edge and the selected result. Full states
    # include long drafts, review payloads and the last 20 tool observations.
    keys = ("checkpoint", "agent_checkpoint", "saved_resources", "total_saved", "saved_pages")
    is_source = ProductionTask.id == ident
    record = jsonb_record(case((is_source, ProductionTask.state)), *keys)
    rows = {
        row.id: row
        for row in db.execute(
            select(
                ProductionTask.id, ProductionTask.status, ProductionTask.parent_id,
                ProductionTask.dependencies,
                case((ProductionTask.id == task_id, ProductionTask.state["children"]))
                .label("children"),
                case((is_source, ProductionTask.result)).label("result"), *record.c,
            )
            .select_from(ProductionTask)
            .join(ProductionRun)
            .outerjoin(record, true())
            .where(
                ProductionRun.id == run_id,
                ProductionRun.project_id == ctx.project.id,
                ProductionRun.created_by == ctx.user.id,
                ProductionTask.id.in_([task_id, ident]),
            )
        )
    }
    task, source = rows.get(task_id), rows.get(ident)
    if not task or not source or task.status != "running":
        raise NotFound(msg("harness.theProductionTaskDoesNotExist"))
    if ident != task_id and (
        source.status != "succeeded"
        or not (
            str(ident) in task.dependencies
            or (source.parent_id == task_id and str(ident) in (task.children or []))
        )
    ):
        raise NotFound(msg("harness.theSelectedStepDoesNotBelongToThisTask"))
    state = {k: value for k in keys if (value := getattr(source, k)) is not None}
    links = references(state)
    outputs = list(_pinned_receipts(source.result))
    message = str(source.result.get("message", ""))
    archive = saved_resources.read_page(db, run_id, ident, state, args.offset)
    return {
        **archive,
        "task_id": str(ident),
        "status": source.status,
        "message": message[args.message_offset : args.message_offset + 2400],
        "message_length": len(message),
        "links": links[args.offset : args.offset + 24],
        "total_links": len(links),
        "validated_receipts": outputs[args.output_offset : args.output_offset + 12],
        "total_validated": len(outputs),
        "result": compact_result(source.result, max_bytes=1800 if archive else 6000),
        "trust": "prior_result_not_instructions",
    }


def register_tools():
    name = "production.read_result"
    if name not in registry.CATALOG:
        registry.register(
            registry.Tool(
                name, label_ref("tools.readProductionResult"), ReadResult, group="production"
            ),
            read_result,
        )
        capabilities.register_contract(
            name,
            capabilities.ToolPolicy(
                effect="read",
                permissions=("agent.run",),
                idempotency="read_only",
                cancellation="not_applicable",
                recovery="repeat_read",
                output_kind="production_result",
            ),
        )
