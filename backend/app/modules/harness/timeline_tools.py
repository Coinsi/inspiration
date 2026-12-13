"""Read an editable timeline and export an exact revision without locking a cut."""

import uuid
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from app.core.errors import CapabilityUnsupported, Conflict, Forbidden, NotFound
from app.core.localization import label_ref, msg
from app.core.permissions import require
from app.models.material import GeneratedMaterialState
from app.models.timeline import Timeline
from app.models.work import CreativeWork
from app.modules.generation import jobs, media_engine
from app.modules.generation.schemas import RenderIn
from app.modules.harness import resources, technical_validation
from app.modules.harness.execution_guard import authorize
from app.modules.harness.media_tools import observe_job
from app.modules.harness.process_tools import prior_local_job
from app.modules.harness.project_changes import _pin
from app.modules.media.timing import duration
from app.modules.timeline import editing, service
from app.modules.timeline.schemas import TimelineDocumentIn
from app.modules.tools import capabilities, registry
from app.modules.tools.capabilities import ToolPolicy

EXPORT = "media.export_timeline"
READ = "media.read_timeline"


class ReadTimeline(BaseModel):
    model_config = ConfigDict(extra="forbid")
    timeline_id: uuid.UUID
    revision: int | None = Field(default=None, ge=0)
    track: Literal["items", "visuals", "audio", "subtitles"] = "items"
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=10, ge=1, le=16)


class ExportTimeline(RenderIn):
    model_config = ConfigDict(extra="forbid")
    timeline_id: uuid.UUID
    revision: int = Field(ge=0)
    max_output_mib: int = Field(
        default=512, ge=1, le=technical_validation.MAX_SOURCE_BYTES // (1024 * 1024)
    )


def _check_work(db, ctx, timeline_id, work_id, selected):
    if not work_id:
        return
    from app.modules.conversation.works import timeline_link

    work_id = uuid.UUID(str(work_id))
    query = select(CreativeWork.id).where(
        CreativeWork.id == work_id, CreativeWork.project_id == ctx.project.id
    )
    if not selected:
        query = query.where(timeline_link(work_id, timeline_id))
    if not db.scalar(query):
        raise Forbidden(msg("timelineTools.chooseWork"))


def capture(db, ctx, context, args, *, lock=False):
    project = ctx.project.id
    row = (
        editing.lock(db, project, args.timeline_id)
        if lock
        else service._get_timeline(db, project, args.timeline_id)
    )
    _pin(context, "timeline", row)
    if args.revision is not None and args.revision != row.revision:
        raise Conflict(msg("generation.theTimelineHasBeenModifiedPleaseReloadTheFile"))
    selected = any(
        f["kind"] == "timeline" and str(f["id"]) == str(row.id)
        for f in context.input_context.get("project_files", [])
    )
    _check_work(db, ctx, row.id, context.work_id, selected)
    current = editing.capture(db, row)
    if not lock:
        # Read-only browsing and plan preflight must not take a project lock.
        # Detect a save between the separate reads for the different tracks.
        revision = db.scalar(
            select(Timeline.revision).where(
                Timeline.project_id == project, Timeline.id == row.id, Timeline.deleted_at.is_(None)
            )
        )
        if revision != row.revision:
            raise Conflict(msg("projectTools.changed"))
    return current, selected


def _document(db, ctx, context, args, *, lock=False):
    current, selected = capture(db, ctx, context, args, lock=lock)
    return current.timeline, current.document, selected


def _item(row):
    item = dict(row)
    if isinstance(transition := item.get("transition"), dict):
        item["transition"] = {key: transition.get(key) for key in ("type", "duration_ms")}
    for field in ("note", "text"):
        if len(item.get(field) or "") > 400:
            item[field] = item[field][:400]
            item[field + "_truncated"] = True
    return item


def read_timeline(db, ctx, context, args):
    require(ctx.role, "agent.run")
    line, current, _ = _document(db, ctx, context, args)
    try:
        total = duration(current["items"])
    except ValueError as exc:
        raise CapabilityUnsupported(str(exc)) from exc
    items = current[args.track]
    page = [_item(i) for i in items[args.offset : args.offset + args.limit]]
    for position, item in enumerate(page, args.offset + 1):
        item["position"] = position
    if args.track == "items" and page:
        from app.modules.timeline.schemas import TimelineItemIn

        rows = [TimelineItemIn.model_validate(i) for i in page]
        sources = service.clip_sources(db, ctx.project.id, rows)
        for item, source in zip(page, sources, strict=True):
            item["resolved_generation_id"] = str(source.id) if source else None
            item["media_type"] = source.output_type if source else None
    after = args.offset + len(page)
    return {
        "timeline_id": str(line.id),
        "name": line.name,
        "revision": line.revision,
        "tracks": {k: len(current[k]) for k in ("items", "audio", "visuals", "subtitles")},
        "duration_ms": total,
        "track": args.track,
        "items": page,
        "next_offset": after if after < len(items) else None,
    }


def _sources(snapshot):
    options = snapshot["options"]
    return [*snapshot["clips"], *options["audio"], *options["visuals"]]


def _visible(db, snapshot):
    ids = {uuid.UUID(str(item["generation_id"])) for item in _sources(snapshot)}
    if not ids or db.scalar(
        select(GeneratedMaterialState.generation_id)
        .where(
            GeneratedMaterialState.generation_id.in_(ids),
            GeneratedMaterialState.deleted_at.is_not(None),
        )
        .limit(1)
    ):
        raise NotFound(msg("generation.theMaterialIsNotFound"))


def _selection(timeline_id, snapshot):
    return {
        "timeline_id": str(timeline_id),
        "revision": snapshot["options"]["timeline_revision"],
        "digest": registry.fingerprint(
            [
                snapshot["clips"],
                snapshot["options"],
                snapshot.get("work_id"),
                snapshot["explicit_timeline"],
            ]
        ),
    }


def _prepare(db, ctx, context, args, *, lock=False):
    require(ctx.role, "agent.run")
    require(ctx.role, "timeline.edit")
    line, current, selected = _document(db, ctx, context, args, lock=lock)
    _, plan = jobs.document_render_snapshot(
        db,
        ctx,
        line.id,
        TimelineDocumentIn.model_validate(current),
        current=current,
        allow_probe=False,
    )
    options = args.model_dump(mode="json", exclude={"timeline_id", "max_output_mib"})
    snapshot = {
        "work_id": str(context.work_id) if context.work_id else None,
        "explicit_timeline": selected,
        "clips": plan["clips"],
        "options": {**options, **plan["tracks"]},
    }
    _visible(db, snapshot)
    required = output_requirements(snapshot)
    if (
        required["width"] * required["height"] * (required["duration_ms"] / 1000) * 24
        > technical_validation.MAX_DECODE_PIXELS
    ):
        raise CapabilityUnsupported(msg("timelineTools.decodeLimit"))
    return snapshot, {
        **_selection(line.id, snapshot),
        "duration_ms": required["duration_ms"],
        "clips": len(snapshot["clips"]),
        "model_charge_points": 0,
        "output_bytes": args.max_output_mib * 1024 * 1024,
    }


def output_requirements(snapshot, requested=None):
    """Use the frozen edit as ground truth, even when no manual checks were set."""
    width, height = media_engine.render_dimensions(snapshot["options"])
    expected = {
        "media_type": "video",
        "width": width,
        "height": height,
        "has_video": True,
        "has_audio": True,  # Muted exports carry a silent stereo stream.
        "duration_ms": duration(snapshot["clips"]),
        "duration_tolerance_ms": 125,
    }
    # Enforce the intersection of the frame clock tolerance and any tighter brief.
    required = {k: v for k, v in (requested or {}).items() if v is not None}
    for k in ("media_type", "width", "height", "has_video", "has_audio"):
        if k in required and expected[k] != required[k]:
            raise CapabilityUnsupported(msg("timelineTools.mismatch"))
    target = required.get("duration_ms", expected["duration_ms"])
    tolerance = required.get("duration_tolerance_ms", 250)
    lo = max(expected["duration_ms"] - 125, target - tolerance)
    hi = min(expected["duration_ms"] + 125, target + tolerance)
    if hi < lo:
        raise CapabilityUnsupported(msg("timelineTools.mismatch"))
    span = min((hi - lo) // 2, 125)
    return {**expected, "duration_ms": lo + span, "duration_tolerance_ms": span}


def preflight(db, ctx, context, args):
    return _prepare(db, ctx, context, args)[1]


def export_timeline(db, ctx, context, args):
    require(ctx.role, "agent.run")
    require(ctx.role, "timeline.edit")
    grant = context.input_context.get("execution", {})
    pair = authorize(db, ctx, context)
    if not pair:
        raise Forbidden(msg("harness.theProductionTaskLacksASustainableAccountabilityForExecution"))
    run, task = pair
    if str(run.work_id) != str(context.work_id) or "preview" not in run.policy.get("effects", []):
        raise Forbidden(msg("harness.thisProductionNoLongerGrantsAuthorizationForThisTool"))
    try:
        key = str(uuid.UUID(str(grant["request_key"])))
    except (KeyError, ValueError) as exc:
        raise Forbidden(msg("harness.theTaskExecutionCredentialsAreInvalid")) from exc
    origin = {
        "tool": EXPORT,
        "request_key": key,
        "fingerprint": registry.fingerprint(args.model_dump(mode="json")),
        "run_id": str(run.id),
        "task_id": str(task.id),
        "plan_revision": task.revision,
    }
    # Reattachment precedes any attempt to recompile the live timeline. The
    # editor may have advanced while the original immutable export was running.
    prior = prior_local_job(db, ctx, origin)
    if prior:
        return {**observe_job(db, ctx, prior), "reused": True, "revision": args.revision}
    snapshot, details = _prepare(db, ctx, context, args, lock=True)
    if binding := task.state.get("outline", {}).get("export"):
        from app.modules.harness import assembly

        assembly.check_render(binding, snapshot)
    if task.kind == "tool" and task.specification["contract"]["preflight"] != details:
        raise Conflict(msg("projectTools.changed"))
    output_requirements(snapshot, task.specification.get("output_requirements"))
    cap = details["output_bytes"]
    with db.begin_nested():
        job = jobs.local_job(
            db,
            ctx,
            "timeline",
            args.timeline_id,
            "render",
            {
                **snapshot,
                "harness_origin": origin,
                "harness_resource_limits": {
                    "output_bytes": cap,
                    "reservation_key": "preview:" + key,
                },
            },
            "video",
            defer=True,
        )
        resources.reserve_render(
            run, key, _selection(args.timeline_id, snapshot), job_id=job.id, cap=cap
        )
        db.flush()
    # The job, exact inputs, limits and replayable delivery commit together.
    jobs.dispatch(db, job)
    return {
        **observe_job(db, ctx, job),
        "reused": False,
        "revision": args.revision,
        "model_charge_points": 0,
        "duration_ms": details["duration_ms"],
    }


def validate_render(db, ctx, run, job, snapshot, key):
    from app.modules.harness.job_authorization import _references

    limits = snapshot.get("harness_resource_limits") or {}
    entry = run.context.get("resource_reservations", {}).get("preview:" + key) or {}
    if (
        job.target_type != "timeline"
        or job.provider != "local"
        or job.request_type != "video"
        or snapshot.get("operation") != "render"
        or limits.get("reservation_key") != "preview:" + key
        or entry.get("job_id") != str(job.id)
        or not limits.get("output_bytes")
        or entry.get("reserved")
        != {
            "output_storage_bytes": limits["output_bytes"],
            "media_transfer_bytes": limits["output_bytes"],
        }
        or run.context.get("preview_reservations", {}).get(key)
        != _selection(job.target_id, snapshot)
    ):
        raise Forbidden(msg("harness.resourceReservationForTheProductionTaskHasExpired"))
    _check_work(db, ctx, job.target_id, run.work_id, snapshot["explicit_timeline"])
    _visible(db, snapshot)
    _references(
        db,
        ctx,
        [("generation", item["generation_id"], item["blob_hash"]) for item in _sources(snapshot)],
    )


def register_tools():
    from app.modules.harness.plan_contracts import _PREFLIGHTS, register_preflight

    for name, description, schema, handler, policy in [
        (
            READ,
            label_ref("tools.media.read_timeline"),
            ReadTimeline,
            read_timeline,
            ToolPolicy(
                effect="read",
                permissions=("agent.run",),
                idempotency="read_only",
                cancellation="not_applicable",
                recovery="repeat_read",
                output_kind="timeline_page",
            ),
        ),
        (
            EXPORT,
            label_ref("tools.media.export_timeline"),
            ExportTimeline,
            export_timeline,
            ToolPolicy(
                effect="preview",
                permissions=("agent.run", "timeline.edit"),
                idempotency="business_key",
                starts_job=True,
                recovery="query_job",
                cancellation="job_cooperative",
                output_kind="timeline_render_job",
                output_schema={"type": "object", "required": ["job_id", "status", "materialized"]},
            ),
        ),
    ]:
        if name not in registry.CATALOG:
            registry.register(
                registry.Tool(name, description, schema, group="media"), handler
            )
            capabilities.register_contract(name, policy)
    if EXPORT not in _PREFLIGHTS:
        register_preflight(EXPORT, preflight)
