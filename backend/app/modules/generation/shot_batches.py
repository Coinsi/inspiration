"""A durable list of independent frozen shot jobs, also usable after leaving the page."""

import logging
import threading
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Annotated, Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.database import SessionLocal, get_db
from app.core.deps import (
    ProjectContext,
    current_project_context,
    get_project_context,
    require_action,
)
from app.core.errors import AppError, Conflict, Forbidden, NotFound
from app.core.localization import msg
from app.core.permissions import require
from app.models.generation import GenerationJob
from app.models.identity import Project
from app.models.narrative import Scene
from app.models.shot import Shot, ShotBatch, ShotBatchItem
from app.modules.generation import batch_quote, jobs, schemas, service
from app.modules.generation.model_routing import retry_allowed

router = APIRouter()
TRIGGER = require_action("generation.trigger")
log = logging.getLogger(__name__)


class BatchIn(BaseModel):
    request_key: uuid.UUID
    shot_ids: list[uuid.UUID] = Field(min_length=1, max_length=100)
    provider: str = Field(min_length=1, max_length=64)
    media_type: Literal["image", "video"] = "image"
    quote_key: str | None = Field(default=None, pattern="^[0-9a-f]{64}$")


class RetryIn(BaseModel):
    job_id: uuid.UUID | None


def recovery(job):
    if job.status != "failed":
        return None
    state = job.routing_state or {}
    kind = (state.get("failure") or {}).get("kind")
    if kind in {
        "content_moderation",
        "input_moderation",
        "output_moderation",
        "invalid_parameters",
        "provider_configuration",
    }:
        return "edit"
    if not retry_allowed(job):
        return "verify"
    if state.get("phase") in {"accepted", "generated"} or state.get("resume"):
        return "receive"
    if job.external_job_id and state.get("phase") != "upstream_failed":
        return "verify"
    return "retry"


def scheduled_retry(item, job):
    return (
        job
        and job.status == "failed"
        and item.state == "watch"
        and item.attempts == 1
        and (job.routing_state or {}).get("phase") in {"rejected", "upstream_failed"}
        and (job.routing_state or {}).get("failure", {}).get("kind") == "provider_capacity"
        and not (job.input_snapshot or {}).get("retry_of")
        and recovery(job) == "retry"
    )


def describe(db, batch):
    return _describe_batches(db, [batch])[0]


def _describe_batches(db, batches):
    if not batches:
        return []
    results = {
        b.id: {"id": b.id, "scene_id": b.scene_id, **b.options, "items": []} for b in batches
    }
    # Most entries are active or finished. Only failed ones need recovery
    # metadata; never hydrate every frozen prompt, shot and provider response.
    job = GenerationJob
    failed = job.status == "failed"
    hints = func.jsonb_build_object(
        "retry_of",
        job.input_snapshot["retry_of"],
        "harness_origin",
        job.input_snapshot["harness_origin"],
        "model_profile",
        func.coalesce(job.input_snapshot["model_profile"], func.jsonb_build_object()),
        "routing",
        func.coalesce(job.input_snapshot["routing"], func.jsonb_build_object()),
    )
    rows = db.execute(
        select(
            ShotBatchItem,
            Shot.title,
            Shot.code,
            Shot.deleted_at,
            job.status,
            job.error,
            job.provider,
            job.external_job_id,
            case((failed, job.routing_state)).label("routing_state"),
            case((failed, hints)).label("hints"),
        )
        .select_from(ShotBatchItem)
        .join(ShotBatch, ShotBatch.id == ShotBatchItem.batch_id)
        .join(Shot, and_(Shot.id == ShotBatchItem.shot_id, Shot.project_id == ShotBatch.project_id))
        .outerjoin(
            job,
            and_(
                job.id == ShotBatchItem.job_id,
                job.project_id == ShotBatch.project_id,
                job.created_by == ShotBatch.created_by,
                job.target_type == "shot",
                job.target_id == ShotBatchItem.shot_id,
            ),
        )
        .where(ShotBatchItem.batch_id.in_(results.keys()))
        .order_by(ShotBatchItem.batch_id, Shot.ordinal, Shot.id)
    )
    for row in rows:
        item = row.ShotBatchItem
        current = (
            SimpleNamespace(
                status=row.status,
                error=row.error,
                provider=row.provider,
                external_job_id=row.external_job_id,
                routing_state=row.routing_state,
                input_snapshot=row.hints or {},
            )
            if row.status
            else None
        )
        results[item.batch_id]["items"].append(
            {
                "id": item.id,
                "shot_id": item.shot_id,
                "title": row.title or row.code,
                "job_id": item.job_id if current else None,
                "status": "failed" if item.state == "failed" or not current else row.status,
                "error": item.error or row.error,
                "action": recovery(current)
                if current
                else (None if row.deleted_at or item.job_id else "prepare"),
                "auto_retry_pending": bool(scheduled_retry(item, current)),
                "attempts": item.attempts,
            }
        )
    return list(results.values())


def attach(item, job):
    item.job_id = job.id
    item.state = "dispatch" if job.status == "pending" else "watch"
    item.error = None
    item.attempts = 1


def prepare(db, ctx, batch, item):
    try:
        with db.begin_nested():
            data = schemas.GenerateIn(
                provider=batch.options["provider"],
                request_type=batch.options["media_type"],
                count=1,
            )
            job = service.submit(
                db, ctx, "shot", item.shot_id, data, defer_dispatch=True, reuse_shot=True
            )
            attach(item, job)
    except Exception as exc:
        if not isinstance(exc, AppError):
            log.exception("Could not prepare shot batch item %s", item.id)
        item.state = "failed"
        item.error = exc.message if isinstance(exc, AppError) else "镜头输入准备失败，请检查后重试"


@router.post("/scenes/{scene_id}/generation-batches/preview")
def preview(
    scene_id: uuid.UUID,
    data: BatchIn,
    ctx: Annotated[ProjectContext, Depends(TRIGGER)],
    db: Annotated[Session, Depends(get_db, scope="function")],
):
    db.scalar(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
    shots = batch_quote.selected_shots(db, ctx, scene_id, list(dict.fromkeys(data.shot_ids)))
    return batch_quote.review(db, ctx, scene_id, data, shots).response


@router.post("/scenes/{scene_id}/generation-batches", status_code=202)
def create(
    scene_id: uuid.UUID,
    data: BatchIn,
    ctx: ProjectContext = Depends(TRIGGER),
    db=Depends(get_db, scope="function"),
):
    db.scalar(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
    scene = db.get(Scene, scene_id)
    if not scene or scene.project_id != ctx.project.id or scene.deleted_at:
        raise NotFound(msg('generation.theSceneDoesNotExist'))
    ids = list(dict.fromkeys(data.shot_ids))
    options = {"media_type": data.media_type, "provider": data.provider}
    previous = db.scalar(
        select(ShotBatch).where(
            ShotBatch.project_id == ctx.project.id,
            ShotBatch.created_by == ctx.user.id,
            ShotBatch.request_key == data.request_key,
        )
    )
    if previous:
        result = describe(db, previous)
        if (
            previous.scene_id != scene_id
            or options != previous.options
            or set(ids) != {i["shot_id"] for i in result["items"]}
        ):
            raise Conflict(msg('generation.thisSubmissionHasBeenUsedForAnotherSequence'))
        return result
    reviewed = None
    if data.quote_key:
        shots = batch_quote.selected_shots(db, ctx, scene_id, ids)
        reviewed = batch_quote.review(db, ctx, scene_id, data, shots)
        if data.quote_key != reviewed.response["quote_key"]:
            raise Conflict(msg("harness.quoteChanged"))
    else:
        # Older clients can submit a partial batch. Keep deleted rows in the
        # sequence so prepare() reports each unavailable item independently.
        valid = set(db.scalars(select(Shot.id).where(
            Shot.id.in_(ids), Shot.project_id == ctx.project.id, Shot.scene_id == scene_id,
        )))
        if valid != set(ids):
            raise NotFound(msg("generation.theSelectedShotHasChangedPleaseRefreshTheList"))
    batch = ShotBatch(
        project_id=ctx.project.id,
        scene_id=scene_id,
        created_by=ctx.user.id,
        request_key=data.request_key,
        options=options,
    )
    db.add(batch)
    db.flush()
    items = [ShotBatchItem(batch_id=batch.id, shot_id=sid) for sid in ids]
    db.add_all(items)
    db.flush()
    for item in items:
        if reviewed:
            # All approved jobs and reservations commit together. Retrying a
            # partially written, re-priced batch must never cost more.
            attach(item, batch_quote.persist(db, ctx, item, reviewed))
        else:
            prepare(db, ctx, batch, item)
    db.commit()
    if settings.celery_eager:
        for item in items:
            if item.state == "dispatch":
                dispatch_item(db, item)
    return describe(db, batch)


@router.get("/scenes/{scene_id}/generation-batches")
def batches(
    scene_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db=Depends(get_db, scope="function"),
):
    rows = db.scalars(
        select(ShotBatch)
        .where(
            ShotBatch.project_id == ctx.project.id,
            ShotBatch.scene_id == scene_id,
            ShotBatch.created_by == ctx.user.id,
        )
        .order_by(ShotBatch.created_at.desc(), ShotBatch.id.desc())
        .limit(10)
    )
    return _describe_batches(db, list(rows))


def retry_one(db, ctx, item, job):
    # Other batches may follow the same job; the project lock prevents retry branches.
    db.scalar(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
    if (
        not job.shot_input_key
        or job.project_id != ctx.project.id
        or job.created_by != ctx.user.id
        or job.target_type != "shot"
        or job.target_id != item.shot_id
    ):
        raise Conflict(msg("generation.theShotTaskDoesNotExist"))
    latest = db.scalar(
        select(GenerationJob)
        .where(
            GenerationJob.project_id == ctx.project.id,
            GenerationJob.created_by == ctx.user.id,
            GenerationJob.target_type == "shot",
            GenerationJob.target_id == item.shot_id,
            GenerationJob.shot_input_key == job.shot_input_key,
        )
        .order_by(GenerationJob.created_at.desc(), GenerationJob.id)
        .limit(1)
    )
    if latest.id == job.id:
        latest = jobs.retry(db, ctx, job.id, defer_dispatch=True)
    item.job_id, item.state = latest.id, "dispatch" if latest.status == "pending" else "watch"
    item.attempts += 1
    item.error = None


@router.post("/shot-batch-items/{item_id}/retry")
def retry_item(
    item_id: uuid.UUID,
    data: RetryIn,
    ctx: ProjectContext = Depends(TRIGGER),
    db=Depends(get_db, scope="function"),
):
    row = db.execute(
        select(ShotBatchItem, ShotBatch)
        .join(ShotBatch)
        .where(
            ShotBatchItem.id == item_id,
            ShotBatch.project_id == ctx.project.id,
            ShotBatch.created_by == ctx.user.id,
        )
        .with_for_update(of=ShotBatchItem)
    ).first()
    if not row:
        raise NotFound(msg('generation.theShotTaskDoesNotExist'))
    item, batch = row
    if item.job_id == data.job_id:
        if item.job_id is None:
            prepare(db, ctx, batch, item)
        else:
            job = db.get(GenerationJob, item.job_id)
            if not _owns_job(batch, item, job):
                raise NotFound(msg("generation.theShotTaskDoesNotExist"))
            if recovery(job) not in {"retry", "receive"}:
                raise Conflict(msg('generation.pleaseAdjustTheInputAccordingToTheCauseOf'))
            retry_one(db, ctx, item, job)
        db.commit()
        if settings.celery_eager:
            if item.state == "dispatch":
                dispatch_item(db, item)
            elif item.state == "watch" and item.job_id:
                current = db.get(GenerationJob, item.job_id)
                if current.status == "running" and (current.routing_state or {}).get(
                    "poll_receipt"
                ):
                    jobs.dispatch_receipt(db, current)
    return describe(db, batch)


def process(db, item):
    job = db.get(GenerationJob, item.job_id)
    batch = db.get(ShotBatch, item.batch_id)
    ctx = current_project_context(db, batch.project_id, batch.created_by)
    if not ctx:
        raise Forbidden(msg('generation.accountOrProjectPermissionsHaveChanged'))
    if not _owns_job(batch, item, job):
        raise NotFound(msg("generation.theShotTaskDoesNotExist"))
    require(ctx.role, "generation.trigger")
    if scheduled_retry(item, job):
        retry_one(db, ctx, item, job)
        job = db.get(GenerationJob, item.job_id)
    item.state, item.updated_at = "watch", datetime.now(UTC)
    if job.status == "pending":
        jobs.dispatch(db, job)
    else:
        db.commit()


def _owns_job(batch, item, job):
    return (
        job is not None
        and job.project_id == batch.project_id
        and job.created_by == batch.created_by
        and job.target_type == "shot"
        and job.target_id == item.shot_id
    )


def dispatch_item(db, item):
    item_id, job_id, attempts = item.id, item.job_id, item.attempts
    try:
        process(db, item)
    except Exception as exc:
        db.rollback()
        item = db.get(ShotBatchItem, item_id, with_for_update=True, populate_existing=True)
        if not item or item.job_id != job_id or item.attempts != attempts:
            return
        if not isinstance(exc, AppError):
            log.exception("Could not dispatch shot batch item %s", item.id)
        item.state = "failed"
        item.error = exc.message if isinstance(exc, AppError) else "镜头任务调度失败，请检查后重试"
        job = db.scalar(
            select(GenerationJob).where(GenerationJob.id == item.job_id).with_for_update()
        )
        if _owns_job(db.get(ShotBatch, item.batch_id), item, job) and job.status == "pending":
            from app.modules.generation.billing import unsuccessful

            unsuccessful(db, job)
            job.error = item.error
            jobs.event(job, "failed", item.error)
        db.commit()


def run_once(session_factory=SessionLocal):
    # Republish only pending jobs; execute() claims a job once before contacting the provider.
    cutoff = datetime.now(UTC) - timedelta(seconds=30)
    pending = and_(GenerationJob.status == "pending", ShotBatchItem.updated_at < cutoff)
    capacity = and_(
        GenerationJob.status == "failed",
        ShotBatchItem.attempts == 1,
        GenerationJob.updated_at < cutoff,
        GenerationJob.routing_state["phase"].astext.in_(("rejected", "upstream_failed")),
        GenerationJob.input_snapshot["retry_of"].astext.is_(None),
        GenerationJob.routing_state["failure"]["kind"].astext == "provider_capacity",
    )
    with session_factory() as db:
        item = db.scalar(
            select(ShotBatchItem)
            .join(GenerationJob, GenerationJob.id == ShotBatchItem.job_id)
            .where(
                or_(
                    ShotBatchItem.state == "dispatch",
                    and_(ShotBatchItem.state == "watch", or_(pending, capacity)),
                )
            )
            .order_by(ShotBatchItem.created_at, ShotBatchItem.id)
            .with_for_update(of=ShotBatchItem, skip_locked=True)
            .limit(1)
        )
        if not item:
            return False
        dispatch_item(db, item)
        return True


def start():
    stop = threading.Event()

    def loop():
        while not stop.is_set():
            try:
                worked = run_once()
            except Exception:
                log.exception("Shot batch dispatcher unavailable")
                worked = False
            stop.wait(0.15 if worked else 2)

    thread = threading.Thread(target=loop, name="shot-batch-dispatch", daemon=True)
    thread.start()

    def shutdown():
        stop.set()
        thread.join(timeout=5)

    shutdown.is_alive = thread.is_alive
    return shutdown
