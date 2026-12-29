"""SQL-paginated task projection. Never load complete media or conversation histories."""

from sqlalchemy import String, case, cast, func, literal, or_, select, union_all
from sqlalchemy.dialects.postgresql import JSONB

from app.core.localization import display
from app.models.agent import AgentRun
from app.models.canvas import Canvas, CanvasRun
from app.models.conversation import ConversationMessage
from app.models.generation import Generation
from app.models.generation import GenerationJob as Job
from app.models.library import LibraryMedia, MediaVersion
from app.models.media_index import MediaIndex
from app.models.media_processing import MediaProcessingRun
from app.models.transcription import TranscriptionRun
from app.modules.generation.task_center import base_query

ACTIVE = ("pending", "submitted", "running")
ATTENTION = ("failed", "partial", "paused", "needs_review")
CATEGORIES = {
    "story": ("creative", "adaptation"),
    "generation": ("generation",),
    "media": ("import", "index", "processing", "transcription"),
    "workflow": ("agent", "canvas"),
}


def normalized(column):
    return case(
        (column.in_(["queued", "uploading"]), "pending"),
        (
            column.in_(
                ["thinking", "processing", "waiting", "waiting_job", "probing", "transcoding"]
            ),
            "running",
        ),
        (column == "waiting_review", "needs_review"),
        (column.in_(["ready", "completed"]), "succeeded"),
        else_=column,
    )


def projection(model, kind, title, target_type, target_id, available, provider, operation,
               *, status=None, scene_progress=None):
    return select(
        model.id.label("id"),
        literal(kind).label("kind"),
        title.label("target_name"),
        (literal(target_type) if isinstance(target_type, str) else target_type).label(
            "target_type"
        ),
        target_id.label("target_id"),
        available.label("target_available"),
        (normalized(model.status) if status is None else status).label("status"),
        model.status.label("raw_status"),
        provider.label("provider"),
        operation.label("operation"),
        model.created_at.label("created_at"),
        model.updated_at.label("updated_at"),
        model.error.label("error"),
        literal("").label("request_type"),
        literal(None, String).label("model_name"),
        literal(0).label("result_count"),
        literal(False).label("has_warnings"),
        (literal(None, JSONB) if scene_progress is None else scene_progress).label(
            "scene_progress"
        ),
    )


def queries(ctx):
    from app.modules.activity.story import story_queries

    pid = ctx.project.id
    gen, title = base_query(pid)
    # Keep the generation source resolution's project isolation.
    cols = gen.selected_columns
    gen = gen.with_only_columns(
        Job.id.label("id"),
        literal("generation").label("kind"),
        title.label("target_name"),
        Job.target_type.label("target_type"),
        Job.target_id.label("target_id"),
        cols.target_available,
        Job.status.label("status"),
        Job.status.label("raw_status"),
        Job.provider.label("provider"),
        func.coalesce(Job.input_snapshot["operation"].astext, "generate").label("operation"),
        Job.created_at,
        Job.updated_at,
        Job.error,
        Job.request_type,
        func.coalesce(
            Job.input_snapshot["routing"]["name"].astext,
            Job.input_snapshot["model_profile"]["display_name"].astext,
        ).label("model_name"),
        cols.result_count,
        case(
            (
                func.jsonb_typeof(Job.cost_raw["warnings"]) == "array",
                func.jsonb_array_length(Job.cost_raw["warnings"]) > 0,
            ),
            else_=False,
        ).label("has_warnings"),
        literal(None, JSONB).label("scene_progress"),
    )
    private = (
        select(ConversationMessage.id)
        .where(
            ConversationMessage.execution_kind == "project_agent",
            ConversationMessage.execution_id == AgentRun.id,
        )
        .exists()
    )
    agent = projection(
        AgentRun,
        "agent",
        func.left(AgentRun.goal, 160),
        "agent_run",
        AgentRun.id,
        literal(True),
        literal(display('activity.creativeChat')),
        literal("agent"),
    ).where(AgentRun.project_id == pid, or_(AgentRun.created_by == ctx.user.id, ~private))
    canvas = (
        projection(
            CanvasRun,
            "canvas",
            Canvas.name,
            "canvas",
            Canvas.id,
            Canvas.id.is_not(None),
            literal(display('activity.canvas')),
            literal("canvas"),
            status=case(
                (CanvasRun.status == "agent_running", "running"),
                (CanvasRun.status == "agent_inactive", "paused"),
                else_=CanvasRun.status,
            ),
        )
        .join(Canvas, (Canvas.id == CanvasRun.canvas_id) & (Canvas.project_id == pid))
        .where(CanvasRun.project_id == pid)
    )
    result = {"generation": gen, "agent": agent, "canvas": canvas}
    for model, kind, provider in (
        (MediaVersion, "import", literal(display('activity.assetImport'))),
        (MediaIndex, "index", literal(display('activity.visualIndex'))),
        (MediaProcessingRun, "processing", MediaProcessingRun.provider),
        (TranscriptionRun, "transcription", literal(display('activity.transcriptionAndCaptions'))),
    ):
        q = projection(
            model,
            kind,
            LibraryMedia.name,
            "media",
            LibraryMedia.id,
            LibraryMedia.deleted_at.is_(None),
            provider,
            literal(kind),
        ).select_from(model)
        if model is not MediaVersion:
            q = q.join(MediaVersion, MediaVersion.id == model.version_id)
        q = q.join(LibraryMedia, LibraryMedia.id == MediaVersion.media_id).where(
            LibraryMedia.project_id == pid
        )
        if model is TranscriptionRun:
            q = q.where(TranscriptionRun.project_id == pid)
        result[kind] = q
    result.update(story_queries(ctx, projection))
    return result


def catalog(db, ctx, status="", operation="", search="", offset=0, limit=24, category=""):
    sources = queries(ctx)
    kinds = CATEGORIES[category] if category else sources.keys()
    tasks = union_all(*(sources[k] for k in kinds)).subquery()
    query = select(tasks)
    if operation:
        query = query.where(tasks.c.operation == operation)
    if search.strip():
        query = query.where(
            or_(
                tasks.c.target_name.icontains(search.strip(), autoescape=True),
                cast(tasks.c.id, String).icontains(search.strip(), autoescape=True),
            )
        )
    scope = query.subquery()
    counts = dict(db.execute(select(scope.c.status, func.count()).group_by(scope.c.status)).all())
    selected = (
        ACTIVE
        if status == "active"
        else ATTENTION
        if status == "attention"
        else (status,)
        if status
        else tuple(counts)
    )
    if status:
        query = query.where(tasks.c.status.in_(selected))
    rows = (
        db.execute(
            query.order_by(case((tasks.c.kind.in_(CATEGORIES["story"]), tasks.c.updated_at),
                                else_=tasks.c.created_at).desc(), tasks.c.kind, tasks.c.id.desc())
            .offset(offset)
            .limit(limit + 1)
        )
        .mappings()
        .all()
    )
    # Fetch one visual output per visible job, never the full library or a
    # thumbnail from the target's current (potentially unrelated) selection.
    items = [dict(row) for row in rows[:limit]]
    job_ids = [
        item["id"] for item in items if item["kind"] == "generation" and item["result_count"]
    ]
    if job_ids:
        previews = db.execute(
            select(Generation.job_id, Generation.output_blob_hash)
            .where(
                Generation.project_id == ctx.project.id,
                Generation.job_id.in_(job_ids),
                Generation.is_job_output(),
                Generation.output_blob_hash.is_not(None),
                Generation.output_type.in_(("image", "video")),
                Generation.provider != "mock",
            )
            .distinct(Generation.job_id)
            .order_by(Generation.job_id, Generation.created_at, Generation.id)
        )
        hashes = dict(previews.all())
        for item in items:
            if item["kind"] == "generation" and item["id"] in hashes:
                item["preview_hash"] = hashes[item["id"]]
    return {
        "items": items,
        "counts": counts,
        "total": sum(counts.get(s, 0) for s in selected),
        "has_more": len(rows) > limit,
    }
