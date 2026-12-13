"""Review-only E2B tool. No network or cloud side effects while proposing or approving."""

import json
import uuid
from datetime import timedelta
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import func, select, text

from app.adapters import e2b_runner as runner
from app.core.config import settings
from app.core.errors import CapabilityUnsupported, Conflict, Forbidden, QuotaExceeded
from app.core.localization import label_ref, msg, render_labels
from app.core.permissions import require
from app.models.generation import GenerationJob
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask, SandboxExecution
from app.modules.harness import media_context, resources, service
from app.modules.harness.context import ContextReference
from app.modules.harness.memory import SECRET
from app.modules.tools import capabilities, registry

TOOL = "sandbox.run"
EXTENSIONS = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
    "audio/mp4": "m4a",
    "audio/ogg": "ogg",
}


class SandboxInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["attachment", "media_version", "generation"]
    id: uuid.UUID
    expected_blob_hash: str = Field(pattern=r"^[a-f0-9]{64}$")


class Program(BaseModel):
    model_config = ConfigDict(extra="forbid")
    summary: str = Field(min_length=1, max_length=240)
    code: str = Field(min_length=1, max_length=16000)
    inputs: list[SandboxInput] = Field(default_factory=list, max_length=6)
    passages: list[int] = Field(default_factory=list, max_length=6, exclude_if=lambda v: not v)
    output: Literal["image", "text"]

    @model_validator(mode="after")
    def validate_program(self):
        if not self.code.strip() or "\0" in self.code or SECRET.search(self.code):
            raise ValueError(render_labels(msg("sandbox.invalidProgram")))
        if self.passages and (
            self.output != "text" or len(self.inputs) + len(self.passages) > 6
            or len(set(self.passages)) != len(self.passages) or min(self.passages) < 1
        ):
            raise ValueError(render_labels(msg("sandbox.invalidInput")))
        if len({(item.kind, item.id) for item in self.inputs}) != len(self.inputs):
            raise ValueError(render_labels(msg("sandbox.invalidInput")))
        return self


def fingerprint(value):
    return runner.digest(json.dumps(value, sort_keys=True, separators=(",", ":")).encode())


def _authorized(ctx, run, task, *, image=False):
    require(ctx.role, "agent.run")
    if image:
        require(ctx.role, "generation.trigger")
    if not runner.configured():
        raise CapabilityUnsupported(msg("sandbox.unavailable"))
    if (
        not run
        or not task
        or task.run_id != run.id
        or not run.conversation_id
        or not run.context.get("allow_sandbox")
        or ctx.user.id != run.created_by
        or ctx.project.id != run.project_id
        or "candidate" not in run.policy["effects"]
    ):
        raise Forbidden(msg("sandbox.disabled"))


def _passages(db, ctx, run, task, numbers):
    """Only exact windows read from files explicitly attached to this turn.

    Never use previous conversation locators, chapter IDs from model output or
    the search snippets. The snapshot is recomputed at every transfer boundary.
    """
    from app.modules.harness import text_tools
    from app.modules.tools.contracts import ToolContext

    pins = run.context.get("project_files") or []
    known = {s["number"]: s for s in task.state.get("research", {}).get("sources", [])}
    windows = []
    for number in numbers:
        source = known.get(number)
        if not source or not any(text_tools.covers(pin, source) for pin in pins):
            raise Forbidden(msg("sandbox.invalidInput"))
        ref = text_tools.Location.model_validate({
            key: source[key] for key in text_tools.Location.model_fields
        })
        windows.append((ref, source["start"], source["end"]))
    context = ToolContext(input_context={"project_files": pins})
    result = text_tools.read_windows(db, ctx, context, windows)
    for number, source in zip(numbers, result["sources"], strict=True):
        if (not any(text_tools.covers(pin, source) for pin in pins)
                or len(source["text"]) != known[number]["end"] - source["start"]):
            raise Conflict(msg("sandbox.changed"))
        yield number, source, source["text"].encode("utf-8")


def proposal(db, ctx, run, task, args):
    _authorized(ctx, run, task, image=args.output == "image")
    expected = task.specification.get("expected_output", "reply")
    if (
        task.kind == "tool"
        and expected != "reply"
        and not (
            expected == "artifact"
            and args.output == "image"
            and task.specification.get("output_requirements", {}).get("media_type", "image")
            == "image"
        )
    ):
        raise CapabilityUnsupported(msg("harness.reviewIsNotAnArtifact"))
    refs = [ContextReference(**item.model_dump()) for item in args.inputs]
    sources = media_context._sources(db, ctx, refs) if refs else {}
    allowed = {
        (item["kind"], str(item["id"]), item.get("expected_blob_hash"))
        for item in (task.specification.get("references") or run.context.get("references", []))
        if item.get("start_ms") is None and not item.get("region")
    }
    # A complete, immutable output of this run can be used in a follow-up action.
    # A crop or selected interval never grants the rest of the source file.
    jobs = {row.job_id for (kind, _), (row, _, _) in sources.items() if kind == "generation"}
    produced = (
        set(
            db.scalars(
                select(GenerationJob.id).where(
                    GenerationJob.id.in_(jobs),
                    GenerationJob.project_id == run.project_id,
                    GenerationJob.created_by == run.created_by,
                    GenerationJob.status == "succeeded",
                    GenerationJob.input_snapshot["harness_origin"]["run_id"].astext == str(run.id),
                )
            )
        )
        if jobs
        else set()
    )
    inputs, blobs = [], []
    for index, ref in enumerate(refs, start=1):
        _, blob, info, _ = media_context._resolve(db, ctx, ref, sources=sources)
        if (ref.kind, str(ref.id), blob.hash) not in allowed and not (
            ref.kind == "generation" and sources[ref.kind, ref.id][0].job_id in produced
        ):
            raise Forbidden(msg("sandbox.invalidInput"))
        if not blob.size_bytes or blob.mime not in EXTENSIONS:
            raise CapabilityUnsupported(msg("sandbox.invalidInput"))
        inputs.append(
            {
                "name": info["name"],
                "file": f"input_{index}.{EXTENSIONS[blob.mime]}",
                "bytes": blob.size_bytes,
                "mime": blob.mime,
                "sha256": blob.hash,
                "kind": ref.kind,
                "id": str(ref.id),
            }
        )
        blobs.append(blob)
    if args.passages:
        for number, source, data in _passages(db, ctx, run, task, args.passages):
            inputs.append({
                "name": " · ".join(filter(None, (source.get("parent_name"), source["name"]))),
                "file": f"input_{len(inputs) + 1}.txt", "bytes": len(data),
                "mime": "text/plain", "sha256": runner.digest(data),
                "kind": "passage", "id": source["id"], "number": number,
                "start": source["start"], "end": source["start"] + len(source["text"]),
                "source_kind": source["kind"], "expected_updated_at": source["expected_updated_at"],
            })
            blobs.append(data)
    size = sum(item["bytes"] for item in inputs)
    if size > runner.MAX_INPUT:
        raise CapabilityUnsupported(msg("sandbox.inputTooLarge"))
    limit = runner.MAX_IMAGE if args.output == "image" else runner.MAX_TEXT
    return {
        "summary": args.summary,
        "code_sha256": runner.digest(args.code.encode()),
        "inputs": inputs,
        "output": args.output,
        "output_limit": limit,
        "input_bytes": size,
        "timeout_seconds": settings.e2b_sandbox_timeout_seconds,
        "template": settings.e2b_template,
        "internet_access": False,
        "requires_user_approval": True,
        "provider": "E2B",
    }, blobs


def propose(db, ctx, context, args):
    grant = context.input_context.get("execution", {})
    try:
        run_id, task_id = (uuid.UUID(str(grant[k])) for k in ("run_id", "task_id"))
    except (KeyError, ValueError):
        raise Forbidden(msg("sandbox.disabled")) from None
    run, task = db.get(ProductionRun, run_id), db.get(ProductionTask, task_id)
    return proposal(db, ctx, run, task, args)[0]


def daily_usage(db, user_id):
    return db.scalar(
        select(func.count())
        .select_from(SandboxExecution)
        .where(
            SandboxExecution.created_by == user_id,
            SandboxExecution.created_at >= service.now() - timedelta(days=1),
        )
    )


def approve(db, ctx, context, args, snapshot):
    """Only versioned user approval can issue a single-use execution grant."""
    try:
        review_id = uuid.UUID(str(context.input_context["approval_key"]))
    except (ValueError, KeyError):
        raise Forbidden(msg("sandbox.disabled")) from None
    review = db.get(ProductionAttempt, review_id)
    if not review:
        raise Conflict(msg("sandbox.changed"))
    task = db.get(ProductionTask, review.task_id)
    run = db.get(ProductionRun, task.run_id)
    saved = review.result.get("review", {})
    if (
        task.status != "waiting_review"
        or task.state.get("review_id") != str(review_id)
        or saved.get("tool") != TOOL
        or saved.get("version") != registry.CATALOG[TOOL].version
        or saved.get("arguments") != args.model_dump(mode="json")
        or saved.get("result") != snapshot
        or proposal(db, ctx, run, task, args)[0] != snapshot
        or run.context.get("guidance_pending")
    ):
        raise Conflict(msg("sandbox.changed"))
    db.execute(
        text("SELECT pg_advisory_xact_lock(91360, hashtext(:owner))"),
        {"owner": str(run.created_by)},
    )
    if daily_usage(db, run.created_by) >= settings.e2b_daily_limit:
        raise QuotaExceeded(msg("sandbox.dailyLimit"))
    resources.reserve_units(
        run,
        "sandbox:" + str(review_id),
        {
            "media_transfer_bytes": snapshot["input_bytes"] + snapshot["output_limit"],
            "output_storage_bytes": snapshot["output_limit"],
        },
    )
    db.add(
        SandboxExecution(
            id=review_id,
            run_id=run.id,
            task_id=task.id,
            created_by=run.created_by,
            fingerprint=fingerprint(saved),
            state="approved",
        )
    )
    return {"sandbox_execution_id": str(review_id), "status": "approved"}


def register_tools():
    if TOOL not in registry.CATALOG:
        registry.register(
            registry.Tool(
                TOOL, label_ref("tools.sandboxRun"), Program, review=True, group="sandbox"
            ),
            propose,
            approve,
        )
        capabilities.register_contract(
            TOOL,
            capabilities.ToolPolicy(
                effect="candidate",
                permissions=("agent.run",),
                scope="conversation",
                idempotency="proposal_only",
                cancellation="not_applicable",
                recovery="repeat_proposal",
                output_kind="sandbox_proposal",
            ),
        )
