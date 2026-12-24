"""Persistent task history and execution shared by providers and local media tools."""

import copy
import hashlib
import io
import ssl
import tempfile
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from datetime import UTC, datetime
from http.client import IncompleteRead
from pathlib import Path
from urllib.error import HTTPError, URLError

from sqlalchemy import and_, func, literal, literal_column, or_, select, union_all

from app.adapters.contracts import GenerationRequest, GenerationResult, JobHandle, ReferenceImage
from app.adapters.generation.audio_download import TemporaryDownloadError
from app.adapters.generation.read_errors import retryable_http_status
from app.core import audit
from app.core.config import settings
from app.core.database import SessionLocal
from app.core.errors import (
    AppError,
    CapabilityUnsupported,
    Conflict,
    NotFound,
    ProviderError,
    QuotaExceeded,
)
from app.core.localization import Message, msg
from app.models.generation import Generation, GenerationJob, Quota
from app.models.storage import Blob
from app.modules.generation import media_engine, receipt_retry
from app.modules.generation.error_copy import set_job_error
from app.storage import cas

ACTIVE = ("pending", "submitted", "running")
pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="media-job")


def event(job, status, message):
    job.status = status
    raw = dict(job.cost_raw or {})
    raw["events"] = [
        *raw.get("events", []),
        {"at": datetime.now(UTC).isoformat(), "status": status, "message": message},
    ][-100:]
    job.cost_raw = raw
    if status in {"succeeded", "failed", "canceled"}:
        from app.modules.harness.wake import job_finished

        job_finished(job)


def _finish_failed_receipt(db, job_id, handle, result):
    """Persist the original task's terminal receipt and its wallet outcome together."""
    from app.modules.engineering import delivery
    from app.modules.generation import billing
    from app.modules.generation.personal import record_result

    job = db.scalar(
        select(GenerationJob)
        .where(GenerationJob.id == job_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    delivery.fence(db, job_id)
    if job.external_job_id != handle.external_job_id or result.outputs:
        raise ValueError("供应商回执与原任务或结果不一致，请核对原任务")
    if job.status not in (*ACTIVE, "canceled"):
        return
    message = result.error or "供应商确认生成失败"
    failure = {"kind": result.failure_kind}
    if result.failure_code:
        failure["code"] = result.failure_code
    state = {**(job.routing_state or {}), "phase": "upstream_failed", "failure": failure}
    if "attempts" in state:
        state["attempts"] = [
            *state["attempts"],
            {
                "phase": "upstream_failed",
                "external_job_id": handle.external_job_id,
                "at": datetime.now(UTC).isoformat(),
                "provider_name": state.get("provider_name"),
                "channel_name": state.get("channel_name"),
                "message": message,
            },
        ]
    if (
        result.failure_kind == "provider_capacity"
        and job.status != "canceled"
        and delivery.eligible(job)
        and not state.get("resume")
        and not state.get("harness_receipt_recovery")
    ):
        from app.modules.generation.model_routing import remaining_routes

        if remaining_routes(job, state):
            # The provider explicitly terminated this attempt. Keep the original
            # reservation and authorized model, switch to an unused frozen route.
            job.external_job_id = None
            job.routing_state = {
                k: v
                for k, v in state.items()
                if k
                not in {
                    "external_job_id",
                    "poll_receipt",
                    "failure",
                    "provider_name",
                    "channel_name",
                }
            }
            job.routing_state = {
                **job.routing_state,
                "phase": "queued_alternate",
                "retry_route": True,
            }
            billing.awaiting_route(job)
            delivery.requeue(db, job, "上游已确认容量不足，等待同一模型的备用线路")
            db.commit()
            return
    job.routing_state = state
    billing.unsuccessful(db, job, confirmed_failure=True)
    set_job_error(job, message)
    if (
        result.failure_code == "OUTPUT_COUNT_MISMATCH"
        or (job.cost_raw or {}).get("billing", {}).get("phase") == "released"
    ):
        job.actual_cost = 0
    event(job, "canceled" if job.status == "canceled" else "failed", job.error)
    record_result(db, job)
    delivery.discard_image_receipt(db, job)
    db.commit()


def _wait_for_provider_capacity(db, job):
    """Retry a definite refusal on the frozen routes, under the existing reservation."""
    from app.modules.engineering import delivery
    from app.modules.generation import billing

    state = job.routing_state or {}
    retries = state.get("capacity_retries", 0)
    if (
        retries >= 4
        or job.external_job_id
        or state.get("resume")
        or state.get("retry_route")
        or not delivery.eligible(job)
    ):
        return False
    delay = 15 * 2**retries
    job.routing_state = {
        **state,
        "phase": "waiting_provider_capacity",
        "capacity_retries": retries + 1,
        "retry_at": time.time() + delay,
    }
    billing.awaiting_route(job)
    delivery.requeue(db, job, "上游暂时没有容量，已排队等待重试", delay=delay)
    db.commit()
    return True


def _target_models():
    from app.models.asset import Asset
    from app.models.creation import Creation
    from app.models.shot import Shot
    from app.models.timeline import Timeline
    from app.models.work import CreativeWork

    return {
        "shot": Shot,
        "asset": Asset,
        "timeline": Timeline,
        "creation": Creation,
        "work": CreativeWork,
    }


def available_target_query(project_id, targets):
    """The same scope and soft-delete tests for delivery and its live invalidation."""
    grouped = {}
    for kind, ident in targets:
        grouped.setdefault(kind, set()).add(ident)
    checks = []
    for kind, cls in _target_models().items():
        if kind not in grouped:
            continue
        query = select(literal(kind).label("kind"), cls.id).where(
            cls.project_id == project_id, cls.id.in_(grouped[kind])
        )
        if hasattr(cls, "deleted_at"):
            query = query.where(cls.deleted_at.is_(None))
        checks.append(query)
    return union_all(*checks) if checks else None


def available_targets(db, project_id, jobs):
    query = available_target_query(project_id, ((j.target_type, j.target_id) for j in jobs))
    if query is None:
        return set()
    return {(kind, ident) for kind, ident in db.execute(query)}


def validate_target(db, project_id, target_type, target_id):
    cls = _target_models().get(target_type)
    target = db.get(cls, target_id) if cls else None
    if target is None or target.project_id != project_id or getattr(target, "deleted_at", None):
        raise NotFound(msg('generation.theTargetDoesNotExist'))
    return target


def source(db, project_id, gen_id, image_only=False):
    return checked_source(db.get(Generation, gen_id), project_id, image_only)


def checked_source(g, project_id, image_only=False):
    if g is None or g.project_id != project_id or not g.output_blob_hash:
        raise NotFound(msg('generation.theMaterialIsNotFound'))
    if image_only and g.output_type != "image":
        raise CapabilityUnsupported(msg('generation.pleaseSelectThePictureMaterial'))
    return g


def reserve_check(db, project_id, points, *, user_id=None):
    # Serialize submits/retries for a project, including when there is no quota row yet.
    from app.models.identity import Project

    db.scalar(select(Project.id).where(Project.id == project_id).with_for_update())
    project_scope = and_(Quota.scope == "project", Quota.user_id.is_(None))
    scope = (
        or_(project_scope, and_(Quota.scope == "user", Quota.user_id == user_id))
        if user_id
        else project_scope
    )
    quotas = list(
        db.scalars(
            select(Quota)
            .where(Quota.project_id == project_id, scope)
            .order_by(Quota.user_id.asc().nulls_first(), Quota.id)
        )
    )
    active_costs = None
    for quota in quotas:
        label = "项目" if quota.user_id is None else "成员"
        if quota.blocked:
            raise QuotaExceeded(
                msg("generation.labelGenerationUsageHasBeenSuspendedPleaseContactThe", label=label)
            )
        if points <= 0 or not quota.limit_cost:
            continue
        if active_costs is None:
            estimated = func.sum(GenerationJob.estimated_cost)
            query = select(
                func.coalesce(estimated, 0),
                func.coalesce(estimated.filter(GenerationJob.created_by == user_id), 0),
            ).where(GenerationJob.project_id == project_id, GenerationJob.status.in_(ACTIVE))
            if not any(q.user_id is None and q.limit_cost for q in quotas):
                query = query.where(GenerationJob.created_by == user_id)
            active_costs = db.execute(query).one()
        reserved = active_costs[0] if quota.user_id is None else active_costs[1]
        if float(quota.used_cost) + float(reserved) + points > float(quota.limit_cost):
            raise QuotaExceeded(
                msg(
                    "generation.labelPointsAreInsufficientIncludingTheReservedPointsFor",
                    label=label,
                )
            )


def dispatch(db, job):
    if job.status != "pending":
        return job
    if not (job.cost_raw or {}).get("events"):
        event(job, "pending", "已加入队列")
    job.cost_raw = {
        **(job.cost_raw or {}),
        "executor": "eager" if settings.celery_eager else settings.generation_executor,
    }
    from app.modules.engineering import delivery

    if delivery.eligible(job):
        delivery.enqueue(db, job)
        db.commit()
        if settings.celery_eager:
            execute(db, job.id)
            db.refresh(job)
            while (
                job.status == "pending"
                and (job.routing_state or {}).get("phase") == "queued_alternate"
            ):
                execute(db, job.id)
                db.refresh(job)
        else:
            # Normal workers publish from the durable outbox, including after restart.
            db.refresh(job)
        return job
    db.commit()
    if settings.celery_eager:
        execute(db, job.id)
    elif settings.generation_executor == "local":
        pool.submit(_local, job.id)
    else:
        try:
            delivery.publish(job)
        except Exception:
            job = db.scalar(
                select(GenerationJob)
                .where(GenerationJob.id == job.id)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
            if job.status == "pending":
                from app.modules.generation.billing import unsuccessful

                unsuccessful(db, job)
                job.error = "任务队列连接失败，请启动 worker / Redis，或配置本地执行器后重试"
                event(job, "failed", job.error)
                db.commit()
    db.refresh(job)
    return job


def _local(job_id, *, receipt_only=False):
    with SessionLocal() as db:
        execute(db, job_id, receipt_only=receipt_only)


def recover_local():
    """Single-process local executor only: surface interrupted work and resume its queue."""
    from app.models.engineering import EngineeringDelivery
    from app.modules.engineering import delivery

    with SessionLocal() as db:
        rows = db.execute(
            select(GenerationJob, EngineeringDelivery.job_id)
            .outerjoin(EngineeringDelivery, EngineeringDelivery.job_id == GenerationJob.id)
            .where(
                GenerationJob.status.in_(ACTIVE),
                GenerationJob.cost_raw["executor"].astext == "local",
            )
        )
        pending = []
        for job, delivery_id in rows:
            if delivery_id and delivery.eligible(job):
                continue
            if job.status == "pending":
                pending.append(job.id)
            else:
                from app.modules.generation.billing import unsuccessful

                unsuccessful(db, job)
                job.error = "本地服务重启，任务执行已中断；云端请求可能已计费，请确认后重试"
                event(job, "failed", job.error)
        db.commit()
        for job_id in pending:
            pool.submit(_local, job_id)


def local_job(db, ctx, target_type, target_id, operation, snapshot, output_type, *, defer=False):
    validate_target(db, ctx.project.id, target_type, target_id)
    key = None
    if not defer and operation in {"refine", "render", "video_frames", "video_audio", "video_trim"}:
        from app.models.identity import Project
        from app.modules.narrative.tool_tasks import fingerprint

        key = fingerprint(
            [ctx.project.id, ctx.user.id, target_type, target_id, operation, snapshot]
        )
        db.scalar(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
        prior = db.scalar(
            select(GenerationJob)
            .where(GenerationJob.shot_input_key == key)
            .order_by(GenerationJob.created_at.desc())
            .limit(1)
        )
        if prior:
            return prior
    job = GenerationJob(
        shot_input_key=key,
        project_id=ctx.project.id,
        target_type=target_type,
        target_id=target_id,
        provider="local",
        request_type=output_type,
        status="pending",
        estimated_cost=0,
        created_by=ctx.user.id,
        params={},
        input_snapshot={
            "operation": operation,
            "prompt": "",
            "request_type": output_type,
            **snapshot,
        },
    )
    db.add(job)
    db.flush()
    audit.record(
        db,
        action=f"media.{operation}",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type=target_type,
        target_id=target_id,
        detail={"job": str(job.id)},
    )
    return job if defer else dispatch(db, job)


def refine(db, ctx, gen_id, options):
    g = source(db, ctx.project.id, gen_id, True)
    x, y, w, h = options.crop
    import math

    if (
        not all(math.isfinite(v) for v in options.crop)
        or min(x, y) < 0
        or min(w, h) <= 0
        or x + w > 1.00001
        or y + h > 1.00001
    ):
        raise CapabilityUnsupported(msg('generation.theCroppingAreaMustBeWithinTheImage'))
    return local_job(
        db,
        ctx,
        g.target_type,
        g.target_id,
        "refine",
        {
            "source_generation_id": str(g.id),
            "source_blob": g.output_blob_hash,
            "options": options.model_dump(),
        },
        "image",
    )


def timeline_render_snapshot(db, ctx, timeline_id, revision=None):
    from app.modules.timeline import editing
    from app.modules.timeline.schemas import TimelineDocumentIn

    timeline = editing.lock(db, ctx.project.id, timeline_id)
    if revision is not None and revision != timeline.revision:
        raise Conflict(msg('generation.theTimelineHasBeenModifiedPleaseReloadTheFile'))

    current = editing.document(db, ctx.project.id, timeline_id)
    data = TimelineDocumentIn.model_validate(current)
    return document_render_snapshot(db, ctx, timeline_id, data, current=current)[1]


def document_render_snapshot(db, ctx, timeline_id, data, *, current=None, allow_probe=True):
    from app.modules.timeline import editing, service

    data, cues, audio, visuals = editing.prepare_document(
        db, ctx, timeline_id, data, current=current, allow_probe=allow_probe
    )
    sources = service.clip_sources(db, ctx.project.id, data.items)
    return resolved_render_snapshot(data, cues, audio, visuals, sources)


def resolved_render_snapshot(data, cues, audio, visuals, sources):
    """Build an immutable recipe from the editor's already validated inputs."""
    clips = []
    for item, g in zip(data.items, sources, strict=True):
        if not g:
            raise CapabilityUnsupported(msg('generation.theFootageHasNotBeenSelectedYet'))
        item.generation_id = g.id
        if g.output_type not in ("image", "video"):
            raise CapabilityUnsupported(msg('generation.theVideoClipOnlySupportsImagesOrVideos'))
        if item.shot_id and (g.target_type != "shot" or g.target_id != item.shot_id):
            raise CapabilityUnsupported(msg('generation.theMaterialDoesNotBelongToThisShot'))
        duration = (item.out_point_ms - item.in_point_ms) if item.out_point_ms else item.duration_ms
        if duration <= 0:
            raise CapabilityUnsupported(msg('generation.pleaseSetThePositiveDurationOrAValidStart'))
        clips.append(
            {
                "shot_id": str(item.shot_id) if item.shot_id else None,
                "generation_id": str(g.id),
                "blob_hash": g.output_blob_hash,
                "output_type": g.output_type,
                "in_point_ms": item.in_point_ms,
                "duration_ms": duration,
                "gap_before_ms": item.gap_before_ms,
                "gap_after_ms": item.gap_after_ms,
                "transition": item.transition,
                **({"still_motion": item.still_motion.stored()}
                   if item.still_motion and g.output_type == "image" else {}),
            }
        )
    from app.modules.media.timing import duration as timeline_duration

    try:
        total = timeline_duration(clips)
    except ValueError as exc:
        raise CapabilityUnsupported(str(exc)) from exc
    if not clips or len(clips) > 100 or total > 1_800_000:
        raise CapabilityUnsupported(msg('generation.select1100SegmentsOfMaterialWithATotal'))
    return data.model_dump(mode="json"), {
        "clips": clips,
        "tracks": {
            "timeline_revision": data.revision,
            "subtitles": cues,
            "audio": [{**a.model_dump(mode="json"), "blob_hash": blob.hash} for a, blob in audio],
            "visuals": visuals,
        },
    }


def render_timeline(db, ctx, timeline_id, options):
    snapshot = timeline_render_snapshot(db, ctx, timeline_id, options.revision)
    return local_job(
        db,
        ctx,
        "timeline",
        timeline_id,
        "render",
        {
            "clips": snapshot["clips"],
            "options": {**options.model_dump(), **snapshot["tracks"]},
        },
        "video",
    )


def cancel(db, ctx, job_id):
    from app.models.harness import ProductionRun

    run_id = db.scalar(
        select(GenerationJob.input_snapshot["harness_origin"]["run_id"].astext).where(
            GenerationJob.id == job_id, GenerationJob.project_id == ctx.project.id
        )
    )
    run = (
        db.get(ProductionRun, run_id, with_for_update=True, populate_existing=True)
        if run_id
        else None
    )
    job = db.scalar(
        select(GenerationJob)
        .where(GenerationJob.id == job_id, GenerationJob.project_id == ctx.project.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if not job:
        raise NotFound(msg('generation.taskNotFound'))
    cancel_locked(db, ctx, run, job)
    db.flush()
    return job


def cancel_locked(db, ctx, run, job):
    """Caller already holds the owning run (if any) and this job, in that order."""
    from app.modules.harness.resources import settle_units

    if job.project_id != ctx.project.id or (run and run.project_id != ctx.project.id):
        raise NotFound(msg('generation.taskNotFound'))
    if job.target_type == "timeline":
        from app.core.permissions import require

        require(ctx.role, "timeline.edit")
    if job.status not in ACTIVE:
        raise Conflict(msg('generation.taskCompleted'))
    from app.modules.generation.billing import unsuccessful

    unsuccessful(db, job)
    if (
        run
        and not job.external_job_id
        and (job.status == "pending" or (job.routing_state or {}).get("phase") == "preparing")
        and not (job.routing_state or {}).get("resume")
    ):
        job.actual_cost = 0
        for key, entry in run.context.get("resource_reservations", {}).items():
            if entry.get("job_id") == str(job.id):
                settle_units(run, key, {unit: 0 for unit in entry["reserved"]})
    from app.modules.engineering.delivery import cancel_poll

    cancel_poll(db, job)
    event(job, "canceled", "已取消本地执行/结果接收；已发送的云端请求可能仍然计费")
    audit.record(
        db,
        action="generation.cancel",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="job",
        target_id=job.id,
    )



def retry(db, ctx, job_id, *, defer_dispatch=False, request_key=None):
    from app.models.identity import Project

    # The batch dispatcher and manual retry must acquire the same locks in the same order.
    db.scalar(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
    job = db.scalar(
        select(GenerationJob)
        .where(GenerationJob.id == job_id, GenerationJob.project_id == ctx.project.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if not job:
        raise NotFound(msg('generation.taskNotFound'))
    if job.target_type == "timeline":
        from app.core.permissions import require

        require(ctx.role, "timeline.edit")
    if job.status not in ("failed", "canceled"):
        raise Conflict(msg('generation.failedOrCanceledTasksCanBeRetried'))
    if job.provider.startswith("personal_") and job.created_by != ctx.user.id:
        raise Conflict(msg('generation.onlyTheOriginalSubmitterCanRetryTasksThatUsePersonal'))
    from app.modules.generation.model_routing import retry_allowed

    if not retry_allowed(job):
        raise Conflict(msg('generation.theSubmissionStatusOfTheUpstreamIsUncertainAutomatic'))
    children = select(GenerationJob.id).where(
        GenerationJob.project_id == ctx.project.id,
        GenerationJob.input_snapshot[literal_column("'retry_of'")].astext == str(job.id),
    )
    if child_id := db.scalar(children.limit(1)):
        child = db.get(GenerationJob, child_id)
        if (
            request_key
            and child.created_by == ctx.user.id
            and child.input_snapshot.get("retry_request_key") == str(request_key)
        ):
            return child
        raise Conflict(msg('generation.thisTaskHasBeenAttemptedAgainPleaseCheckThe'))
    validate_target(db, ctx.project.id, job.target_type, job.target_id)
    reserve_check(db, ctx.project.id, float(job.estimated_cost or 0), user_id=ctx.user.id)
    snapshot = copy.deepcopy(job.input_snapshot)
    from app.modules.generation.references import validate_snapshot as validate_references

    validate_references(db, ctx.project.id, snapshot, user_id=ctx.user.id)
    from app.modules.media.generation_reference import public_base

    # A user-triggered retry is a new submission; do not keep a retired domain.
    snapshot["reference_origin"] = public_base() or snapshot.get("reference_origin", "")
    if snapshot.get("library_origin"):
        from app.modules.library.materialization import validate_snapshot

        validate_snapshot(db, ctx.project.id, snapshot)
        target = validate_target(db, ctx.project.id, job.target_type, job.target_id)
        if target.status == "locked":
            raise Conflict(msg('generation.shotIsLockedPleaseUnlockItFirst'))
    snapshot["retry_of"] = str(job.id)
    snapshot.pop("retry_request_key", None)
    if request_key:
        snapshot["retry_request_key"] = str(request_key)
    routing_state = {}
    state = job.routing_state or {}
    from app.modules.generation.model_routing import resumable_profile

    if state.get("phase") != "upstream_failed" and (
        state.get("resume") or state.get("phase") in ("accepted", "generated")
    ):
        resume = state.get("resume") or state
        route = next(
            (
                r
                for r in snapshot.get("routing", {}).get("candidates", [])
                if r["provider_name"] == resume.get("provider_name")
            ),
            None,
        )
        if snapshot.get("personal_service"):
            route = {"model_profile": snapshot.get("model_profile", {})}
        receipt = state.get("poll_receipt", {})
        endpoint_hash = resume.get("endpoint_hash") or receipt.get("endpoint_hash")
        can_receive = (
            job.provider == "mock" or endpoint_hash or state.get("manual_receipt")
            or (route and resumable_profile(route["model_profile"]))
        )
        if not can_receive or not resume.get("external_job_id"):
            raise Conflict(
                msg('generation.theProviderMayHaveGeneratedAResultThisProtocol')
            )
        routing_state = {
            "resume": {
                "provider_name": resume.get("provider_name", job.provider),
                "external_job_id": resume["external_job_id"],
                **({"endpoint_hash": endpoint_hash} if endpoint_hash else {}),
            }
        }
    from app.modules.engineering import delivery
    from app.modules.generation.billing import retry_snapshot

    resuming = bool(routing_state.get("resume"))
    if job.status == "canceled" and resuming:
        delivery.retire_canceled_poll(db, job)
    retry_snapshot(db, job, snapshot, resuming=resuming)
    new = GenerationJob(
        project_id=ctx.project.id,
        target_type=job.target_type,
        target_id=job.target_id,
        provider=job.provider,
        request_type=job.request_type,
        status="pending",
        estimated_cost=job.estimated_cost,
        created_by=ctx.user.id,
        params=copy.deepcopy(job.params),
        input_snapshot=snapshot,
        routing_state=routing_state,
        shot_input_key=job.shot_input_key,
    )
    db.add(new)
    db.flush()
    from app.modules.generation.billing import prepare as prepare_billing

    prepare_billing(db, new)
    if state.get("manual_receipt"):
        delivery.resume_receipt(db, job, new)
    elif defer_dispatch and delivery.eligible(new):
        delivery.enqueue(db, new)
    audit.record(
        db,
        action="generation.retry",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="job",
        target_id=new.id,
        detail={"retry_of": str(job.id)},
    )
    if not defer_dispatch and state.get("manual_receipt"):
        return dispatch_receipt(db, new)
    return new if defer_dispatch else dispatch(db, new)


def dispatch_receipt(db, job):
    job_id = job.id
    db.commit()
    if settings.celery_eager:
        execute(db, job_id, receipt_only=True)
    db.refresh(job)
    return job


def _harness_output_limit(snapshot):
    """Only new application-owned production jobs opt into a frozen hard cap."""
    limits = snapshot.get("harness_resource_limits")
    if limits is None:
        return None
    value = limits.get("output_bytes") if isinstance(limits, dict) else None
    if not isinstance(value, int) or isinstance(value, bool) or value <= 0:
        raise ValueError("制作任务的输出大小限制无效，未执行生成")
    return value


def _check_output_limit(outputs, limit):
    if limit is None:
        return
    total = sum(data.stat().st_size if isinstance(data, Path) else len(data) for data, _ in outputs)
    if total > limit:
        raise ValueError(f"制作输出总大小超过已预留上限（{limit} 字节），未保存任何结果")


def _poll_endpoint(provider):
    endpoint = getattr(provider, "endpoint", None)
    return hashlib.sha256(endpoint.rstrip("/").encode()).hexdigest() if endpoint else None


class _ReceiptPaused(Exception):
    """The automatic read budget ended. Keep the original upstream receipt."""


def _defer_read(db, job_id, snap, receipt, *, download, temporary):
    from app.modules.engineering import delivery

    cursor = receipt_retry.next_read(
        job_id, receipt, download=download, temporary=temporary, now=time.time(),
        extended=(snap.get("harness_origin") or {}).get("extended_reads") is True,
    )
    if not cursor:
        raise _ReceiptPaused() from None
    state, delay = cursor
    db.rollback()
    delivery.wait_for_poll(db, job_id, delay, receipt=state)
    db.commit()


def _check_poll_endpoint(provider, expected):
    if expected and _poll_endpoint(provider) != expected:
        raise Conflict(msg('generation.videoTaskAddressHasChangedPleaseVerifyIt'))


def _submit_remote(db, job, provider, snap, materialized, materialized_mask, submission_phase):
    from app.modules.engineering import delivery
    from app.modules.harness.job_authorization import validate_job

    job_id, provider_name = job.id, job.provider
    req = GenerationRequest(
        request_type=snap["request_type"],
        prompt=snap["prompt"],
        params=snap.get("params", {}),
        provider_params=snap.get("provider_params", {}),
        count=snap.get("count", 1),
        references=materialized,
        mask=materialized_mask,
    )
    validate_job(db, job, snap, phase=submission_phase)
    from app.modules.generation import billing

    # Serialize the irreversible boundary with cancel. The marker and
    # reservation are committed before any provider network request.
    job = db.scalar(
        select(GenerationJob)
        .where(GenerationJob.id == job_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if job.status == "canceled":
        raise media_engine.Canceled()
    resume = (job.routing_state or {}).get("resume")
    if not resume:
        billing.dispatching(db, job)
        if job.shot_input_key and not hasattr(provider, "bind_job"):
            job.routing_state = {**(job.routing_state or {}), "phase": "dispatching"}
        delivery.record_remote_phase(job, "dispatching")
    delivery.fence(db, job_id)
    db.commit()
    if provider_name == "mock" and resume:
        handle = JobHandle(
            external_job_id=resume["external_job_id"],
            raw={
                "count": req.count,
                "type": req.request_type,
                "params": req.provider_params,
            },
        )
    elif resume and not hasattr(provider, "bind_job"):
        if not resume.get("endpoint_hash"):
            raise Conflict(msg('generation.theOriginalVideoChannelAddressIsMissingMakingItUnsafe'))
        _check_poll_endpoint(provider, resume["endpoint_hash"])
        handle = JobHandle(external_job_id=resume["external_job_id"])
    else:
        handle = provider.submit(req)
    if getattr(provider, "actual_route", None):
        snap["model_profile"] = provider.actual_route["model_profile"]
    # Do not overwrite a concurrent cancellation while recording the remote handle.
    job = db.scalar(
        select(GenerationJob)
        .where(GenerationJob.id == job_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    delivery.fence(db, job_id)
    delivery.record_remote_phase(job, "accepted", handle.external_job_id)
    job.external_job_id = handle.external_job_id
    if job.shot_input_key and not hasattr(provider, "bind_job"):
        job.routing_state = {
            **(job.routing_state or {}),
            "phase": "accepted", "external_job_id": handle.external_job_id,
        }
    billing.accepted(job)
    return handle


def _local_inputs(snapshot):
    """Load source metadata once and return the DB connection before slow media I/O."""
    hashes = set()
    if key := snapshot.get("source_blob"):
        hashes.add(key)
    hashes.update(clip["blob_hash"] for clip in snapshot.get("clips", []))
    if snapshot.get("operation") == "render":
        options = snapshot.get("options", {})
        for track in ("audio", "visuals"):
            hashes.update(item["blob_hash"] for item in options.get(track, []))
    for node in snapshot.get("engineering_plan", {}).get("nodes", []):
        if node["kind"] == "resource":
            hashes.add(node["payload"]["blob_hash"])
    if not hashes:
        return {}
    with SessionLocal() as lookup:
        return {row.hash: row for row in lookup.scalars(select(Blob).where(Blob.hash.in_(hashes)))}


def execute(db, job_id, *, receipt_only=False):
    # Claim exactly once; external work runs without holding a transaction open.
    job = db.get(GenerationJob, job_id, with_for_update=True, populate_existing=True)
    expected = {"running", "canceled"} if receipt_only else {"pending"}
    if not job or job.status not in expected or (receipt_only and not job.external_job_id):
        db.rollback()
        return
    from app.modules.engineering import delivery

    durable = delivery.eligible(job)
    lease_token = delivery.claim(db, job, receipt_only=receipt_only) if durable else None
    if (receipt_only or durable) and not lease_token:
        db.rollback()
        return
    if lease_token:
        db.info.setdefault(delivery.LEASE_CONTEXT, {})[job_id] = lease_token
    if not receipt_only:
        event(job, "submitted", "正在准备输入")
    snap = copy.deepcopy(job.input_snapshot)
    project_id, provider_name, user_id = job.project_id, job.provider, job.created_by
    routing = job.routing_state or {}
    external_id = job.external_job_id
    db.commit()
    from app.modules.harness.job_authorization import SubmissionPaused

    release_token = lease_token
    stop_heartbeat = None

    def lost_ownership():
        with SessionLocal() as check:
            return delivery.status_if_owned(check, job_id, lease_token) in (None, "canceled")

    canceled = media_engine.cancellation_probe(lost_ownership)

    def check_poll(handle):
        # Losing a lease is not a user cancellation. A newer worker may already
        # be receiving this exact upstream job; never cancel it from a stale one.
        status = delivery.status_if_owned(db, job_id, lease_token)
        if status is None:
            raise delivery.LeaseLost("Generation worker no longer owns this receipt")
        if status == "canceled":
            db.rollback()
            try:
                provider.cancel(handle)
            except Exception:
                pass
            raise media_engine.Canceled()

    files = ExitStack()
    from app.modules.media.generation_reference import reference_origin

    files.enter_context(reference_origin(snap.get("reference_origin", "")))
    cached_files = {}

    def disk_blob(key):
        if key not in cached_files:
            blob = inputs.get(key)
            if not blob:
                raise ValueError("源文件不存在")
            cached_files[key] = files.enter_context(cas.local_file(blob, canceled))
        return cached_files[key]

    def read_blob(key):
        blob = inputs.get(key)
        if not blob:
            raise ValueError("源文件不存在")
        try:
            return cas.read_bytes(blob)
        except Exception as exc:
            raise ValueError("无法读取源文件，请检查对象存储服务或重新上传素材") from exc

    try:
        output_limit = _harness_output_limit(snap)
        from app.modules.harness.job_authorization import validate_job

        submission_phase = (
            "resume" if routing.get("harness_receipt_recovery") else "submit"
        )
        if not receipt_only:
            validate_job(db, job, snap, phase=submission_phase)
            db.commit()
        if lease_token:
            stop_heartbeat = delivery.heartbeat(job_id, lease_token, SessionLocal)
        from app.modules.generation.service import _materialize_references, _provider_instance

        if not receipt_only:
            from app.modules.generation.references import validate_snapshot as validate_references

            validate_target(db, project_id, job.target_type, job.target_id)
            validate_references(db, project_id, snap, user_id=user_id)
            db.commit()
        operation = snap.get("operation", "generate")
        materialized = []
        materialized_mask = None
        provider = None
        if provider_name != "local":
            if not receipt_only:
                refs = [ReferenceImage(**r) for r in snap.get("references", [])]
                if snap.get("mask"):
                    refs.append(ReferenceImage(**snap["mask"]))
                from app.modules.generation.minimax_models import can_stream_images

                materialized = _materialize_references(
                    db, refs, remote_images=can_stream_images(snap)
                )
                if snap.get("mask"):
                    materialized_mask = materialized.pop()
            provider = _provider_instance(
                db, project_id, provider_name, snap, user_id=user_id,
                receipt_only=receipt_only or bool(routing.get("resume")),
            )
            if hasattr(provider, "bind_job"):
                provider.bind_job(job_id)
            if materialized_mask and "inpaint" not in provider.capabilities().features:
                raise ValueError("供应商当前不支持局部重绘")
        if not receipt_only:
            db.commit()
            job = db.get(GenerationJob, job_id, with_for_update=True, populate_existing=True)
            if not delivery.owned(db, job_id, lease_token) or job.status == "canceled":
                db.rollback()
                return
            event(
                job,
                "running",
                {
                    "refine": "正在处理图片",
                    "render": "正在合成 MP4",
                    "engineering_image": "正在合成工程图像",
                    "engineering_render": "正在渲染工程内容",
                    "video_frames": "正在提取视频帧",
                    "video_audio": "正在提取音轨",
                    "video_trim": "正在导出视频片段",
                    "library_materialize": "正在从原视频制作创作素材",
                    "character": "正在根据参考图生成角色素材",
                }.get(operation, "正在向供应商提交并等待结果"),
            )
            db.commit()
        cost_raw = {}
        warnings = []
        media_details = []
        output_mimes = []
        inputs = (
            _local_inputs(snap) if provider_name == "local" and operation != "library_materialize"
            else {}
        )
        if operation == "refine":
            outputs = [
                (
                    media_engine.transform_image(read_blob(snap["source_blob"]), snap["options"]),
                    "image",
                )
            ]
        elif operation in ("engineering_image", "engineering_render"):
            from app.modules.engineering import executors

            outputs = [
                files.enter_context(
                    executors.execute(snap["engineering_plan"], read_blob, disk_blob, canceled)
                )
            ]
            output_mimes = [executors.resolve(snap["engineering_plan"]["executor"]).mime]
        elif operation == "render":
            outputs = [
                (
                    files.enter_context(
                        media_engine.render_file(
                            snap["clips"], disk_blob, snap["options"], canceled
                        )
                    ),
                    "video",
                )
            ]
        elif operation == "library_materialize":
            from app.modules.library.materialization import process

            data, typ, details = process(db, snap, canceled)
            outputs = [(data, typ)]
            media_details = [details]
        elif operation in ("video_frames", "video_audio", "video_trim"):
            from app.modules.generation.video_tools import process_files

            processed = files.enter_context(
                process_files(disk_blob(snap["source_blob"]), snap["options"], canceled)
            )
            outputs = [(data, typ) for data, typ, _ in processed]
            media_details = [details for _, _, details in processed]
        else:
            from app.models.engineering import EngineeringDelivery

            if receipt_only:
                if routing.get("harness_receipt_recovery"):
                    from app.modules.harness.recovery_tools import validate_resume_guard

                    validate_resume_guard(db, job)
                receipt = routing["poll_receipt"]
                if hasattr(provider, "bind_receipt"):
                    provider.bind_receipt(
                        routing["provider_name"],
                        saved_image=bool(receipt.get("saved_image")),
                    )
                    snap["model_profile"] = provider.actual_route["model_profile"]
                _check_poll_endpoint(provider, receipt.get("endpoint_hash"))
                raw = (
                    db.scalar(
                        select(EngineeringDelivery.image_receipt)
                        .where(EngineeringDelivery.job_id == job_id)
                    )
                    if receipt.get("saved_image")
                    else {}
                )
                handle = JobHandle(external_job_id=external_id, raw=raw or {})
            else:
                handle = _submit_remote(
                    db, job, provider, snap, materialized, materialized_mask, submission_phase
                )
                profile = snap.get("model_profile") or {
                    "protocol": getattr(provider, "name", ""), "modality": job.request_type,
                }
                from app.modules.generation.model_routing import resumable_profile

                if (
                    job.request_type == "image"
                    and lease_token
                    and job.provider != "mock"
                    and job.status != "canceled"
                ):
                    # Keep the private SDK handle until outputs and billing commit. Some
                    # synchronous image APIs return bytes/URLs only in the POST response.
                    db.get(EngineeringDelivery, job_id).image_receipt = handle.raw
                    job.routing_state = {
                        **(job.routing_state or {}),
                        "poll_receipt": {
                            "saved_image": True,
                            "started_at": time.time(),
                            "endpoint_hash": _poll_endpoint(provider),
                        },
                    }
                if (
                    job.request_type in ("video", "audio")
                    and lease_token
                    and not settings.celery_eager
                    and resumable_profile(profile)
                ):
                    job.routing_state = {
                        **(job.routing_state or {}),
                        "poll_receipt": {
                            "started_at": time.time(),
                            "endpoint_hash": _poll_endpoint(provider),
                        },
                    }
                    delivery.wait_for_poll(db, job_id, 0)
                    db.commit()
                    release_token = None
                    return
                receipt = (job.routing_state or {}).get("poll_receipt", {})
                db.commit()
            can_park = bool(lease_token and receipt and not settings.celery_eager)
            result = None
            for _ in range(600):
                check_poll(handle)
                try:
                    validate_job(db, job, snap, phase="receipt")
                    db.commit()
                except delivery.LeaseLost:
                    raise
                except Exception:
                    with SessionLocal() as check:
                        still_owned = delivery.owned(check, job_id, lease_token)
                    if still_owned:
                        try:
                            provider.cancel(handle)
                        except Exception:
                            pass
                    raise
                try:
                    result = provider.poll(handle)
                except (ProviderError, ConnectionError, TimeoutError, IncompleteRead) as exc:
                    if not can_park:
                        raise
                    _defer_read(
                        db, job_id, snap, receipt, download=False,
                        temporary=receipt_retry.is_temporary(exc),
                    )
                    release_token = None
                    return
                # A successful provider read closes the poll outage. A separate
                # interrupted download still has its own bounded retry window.
                if receipt:
                    receipt = {**receipt, "consecutive_errors": 0}
                    receipt.pop("poll_error_since", None)
                if result.status != "running":
                    delivery.fence(db, job_id)
                    break
                if can_park:
                    receipt = {**receipt, "provider_status": result.provider_status}
                    age = max(0, time.time() - receipt.get("started_at", time.time()))
                    delivery.wait_for_poll(db, job_id, min(120, 5 + int(age / 60)), receipt=receipt)
                    db.commit()
                    release_token = None
                    return
                time.sleep(2)
            if result and result.status == "failed" and result.failure_kind:
                _finish_failed_receipt(db, job_id, handle, result)
                return
            if (
                result
                and result.status == "succeeded"
                and job.request_type == "image"
                and len(result.outputs) != snap.get("count", 1)
            ):
                failure = GenerationResult.image_count_mismatch(
                    snap.get("count", 1), len(result.outputs)
                )
                _finish_failed_receipt(db, job_id, handle, failure)
                return
            if not result or result.status != "succeeded" or not result.outputs:
                raise ValueError(
                    (result.error if result else None) or "供应商未返回有效结果或任务超时"
                )
            if delivery.policy(job) in {"video_receipt", "remote_receipt", "image_receipt"}:
                delivery.remote_phase(db, job_id, "generated", handle.external_job_id)
                db.commit()
            outputs = []
            received_bytes = 0
            for out in result.outputs:
                data = out.data
                if data is None and out.url:
                    download_limit = 256 * 1024 * 1024
                    if output_limit is not None:
                        download_limit = min(download_limit, max(0, output_limit - received_bytes))
                    try:
                        if snap["request_type"] == "audio":
                            from app.adapters.generation.audio_download import fetch_audio

                            data = fetch_audio(out.url, download_limit)
                        else:
                            with urllib.request.urlopen(out.url, timeout=120) as response:
                                data = response.read(download_limit + 1)
                    except (
                        TimeoutError,
                        ConnectionError,
                        IncompleteRead,
                        URLError,
                        TemporaryDownloadError,
                    ) as exc:
                        transient = (
                            retryable_http_status(exc.code)
                            if isinstance(exc, HTTPError)
                            else not isinstance(
                                getattr(exc, "reason", None), ssl.SSLCertVerificationError
                            )
                        )
                        if not (transient and receipt and lease_token):
                            raise
                        # The paid submission already has a durable receipt. Only repeat its read.
                        _defer_read(db, job_id, snap, receipt, download=True, temporary=True)
                        release_token = None
                        return
                    if len(data) > 256 * 1024 * 1024:
                        raise ValueError("供应商输出超过 256 MB")
                if not data:
                    raise ValueError("供应商返回了空文件")
                received_bytes += len(data)
                if output_limit is not None and received_bytes > output_limit:
                    raise ValueError("供应商输出总大小超过已预留上限，未保存任何结果")
                if out.type != snap["request_type"]:
                    raise ValueError("供应商返回的媒体类型与请求不一致")
                data, dimensions = media_engine.validate_output(data, out.type)
                requested_size = snap.get("provider_params", {}).get("size")
                if out.type == "audio":
                    output_mimes.append(dimensions["mime"])
                if dimensions and requested_size and "x" in str(requested_size):
                    actual_size = f"{dimensions['width']}x{dimensions['height']}"
                    if requested_size != actual_size:
                        warnings.append(
                            f"供应商未遵守请求尺寸 {requested_size}，实际返回 {actual_size}；"
                            "请核对网关支持的参数"
                        )
                if out.type == "image" and snap.get("asset_sheet"):
                    from app.modules.generation.asset_sheets import finish

                    data, dimensions = finish(data, snap["asset_sheet"])
                media_details.append(dimensions)
                outputs.append((data, out.type))
            cost_raw = result.cost_raw or {}
        # Check the complete batch before even its first CAS write. Local tools
        # return temporary paths, providers may return bytes or normalized images.
        # Partial writes would consume storage despite a failed budget decision.
        _check_output_limit(outputs, output_limit)
        if operation in {"engineering_image", "engineering_render", "render", "refine"}:
            # Persist real output metadata before downstream tools see the file.
            # A native audio preview is also a reusable production input.
            from PIL import Image

            from app.modules.generation.video_tools import probe_file

            media_details = []
            for data, typ in outputs:
                if typ == "image":
                    with Image.open(data if isinstance(data, Path) else io.BytesIO(data)) as image:
                        media_details.append({"width": image.width, "height": image.height})
                elif isinstance(data, Path):
                    media_details.append(probe_file(data, canceled))
                else:
                    directory = Path(files.enter_context(tempfile.TemporaryDirectory()))
                    target = directory / "output.media"
                    target.write_bytes(data)
                    media_details.append(probe_file(target, canceled))
        if lost_ownership():
            raise media_engine.Canceled()
        _check_output_limit(outputs, output_limit)
        receipt_phase = "receipt" if provider_name != "local" and job.external_job_id else "submit"
        validate_job(db, job, snap, phase=receipt_phase)
        db.commit()
        # Store bytes before the final row lock so cancel is still responsive during I/O.
        blobs = [
            (
                (cas.put_file if isinstance(data, Path) else cas.put_bytes)(
                    db,
                    data,
                    output_mimes[index]
                    if index < len(output_mimes)
                    else {"video": "video/mp4", "image": "image/png", "audio": "audio/mp4"}[typ],
                    **{
                        name: media_details[index][name]
                        for name in ("width", "height", "duration_ms")
                        if index < len(media_details) and name in media_details[index]
                    },
                ),
                typ,
            )
            for index, (data, typ) in enumerate(outputs)
        ]
        job = db.scalar(
            select(GenerationJob)
            .where(GenerationJob.id == job_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if job.status not in ACTIVE or not delivery.owned(db, job_id, lease_token):
            db.rollback()
            return
        validate_job(db, job, snap, phase=receipt_phase)
        points = (
            provider.actual_cost()
            if hasattr(provider, "actual_cost")
            else float(job.estimated_cost or 0)
        )
        from app.modules.generation.billing import settle

        settle(db, job, points)
        from app.modules.media import renditions

        for index, (blob, typ) in enumerate(blobs):
            if provider_name != "mock":
                renditions.enqueue(db, blob)
            db.add(
                Generation(
                    project_id=job.project_id,
                    job_id=job.id,
                    target_type=job.target_type,
                    target_id=job.target_id,
                    provider=job.provider,
                    model=snap.get("model_profile", {}).get("model"),
                    output_type=typ,
                    output_blob_hash=blob.hash,
                    prompt_snapshot=snap.get("prompt", ""),
                    params=snap.get("params", {}),
                    input_refs={
                        **(
                            {
                                "routing": {
                                    "model_id": snap["routing"]["model_id"],
                                    "model_revision": snap["routing"]["revision"],
                                    "model_name": snap["routing"]["name"],
                                    "provider_name": (job.routing_state or {}).get("provider_name"),
                                    "channel_name": (job.routing_state or {}).get("channel_name"),
                                }
                            }
                            if snap.get("routing")
                            else {}
                        ),
                        "variant_index": index,
                        "skills": snap.get("skills", []),
                        "original_prompt": snap.get("original_prompt", snap.get("prompt", "")),
                        **(
                            {"agent_origin": snap["agent_origin"]}
                            if snap.get("agent_origin")
                            else {}
                        ),
                        **(
                            {"canvas_origin": snap["canvas_origin"]}
                            if snap.get("canvas_origin")
                            else {}
                        ),
                        "operation": operation,
                        **(
                            {"shot_dependencies": snap["shot_dependencies"]}
                            if "shot_dependencies" in snap
                            else {}
                        ),
                        **(
                            {"script_source_revision": snap["script_source_revision"]}
                            if snap.get("script_source_revision")
                            else {}
                        ),
                        **(
                            {"scene_visual_source": snap["scene_visual_source"]}
                            if snap.get("scene_visual_source")
                            else {}
                        ),
                        **(
                            {
                                "engineering_plan": {
                                    "executor": snap["engineering_plan"]["executor"],
                                    "root": snap["engineering_plan"]["root"],
                                    "fingerprint": snap["engineering_plan"]["fingerprint"],
                                }
                            }
                            if snap.get("engineering_plan")
                            else {}
                        ),
                        **(
                            {
                                "engineering_change_id": snap["engineering_change_id"],
                                "engineering_work_id": snap["engineering_work_id"],
                            }
                            if snap.get("engineering_change_id")
                            else {}
                        ),
                        **(
                            {"library_origin": snap["library_origin"]}
                            if snap.get("library_origin")
                            else {}
                        ),
                        "source_generation_id": snap.get("source_generation_id"),
                        "first_frame_id": snap.get("first_frame_id"),
                        "last_frame_id": snap.get("last_frame_id"),
                        "reference_sources": snap.get("reference_sources", []),
                        "character_preset": snap.get("character_preset"),
                        "clips": snap.get("clips", []),
                        "options": snap.get("options", {}),
                        "references": snap.get("references", []),
                        "mask": snap.get("mask"),
                        "edit_source_id": snap.get("edit_source_id"),
                        "provider_params": snap.get("provider_params", {}),
                        "actual_media": media_details[index] if index < len(media_details) else {},
                    },
                    cost_points=points / len(blobs),
                    cost_raw=cost_raw,
                )
            )
        event(job, "succeeded", f"已保存 {len(blobs)} 个结果")
        from app.modules.generation.personal import record_result

        record_result(db, job)
        delivery.discard_image_receipt(db, job)
        if warnings:
            job.cost_raw = {**(job.cost_raw or {}), "warnings": warnings}
        job.actual_cost = points
        # Atomic increment prevents simultaneous completions losing usage.
        from sqlalchemy import update

        quota_scope = and_(Quota.scope == "project", Quota.user_id.is_(None))
        if job.created_by:
            quota_scope = or_(
                quota_scope, and_(Quota.scope == "user", Quota.user_id == job.created_by)
            )
        db.execute(
            update(Quota)
            .where(Quota.project_id == job.project_id, quota_scope)
            .values(used_cost=Quota.used_cost + points)
        )
        db.commit()
    except SubmissionPaused:
        db.rollback()
        job = db.scalar(select(GenerationJob).where(GenerationJob.id == job_id).with_for_update())
        if job.status in ACTIVE and delivery.owned(db, job_id, lease_token):
            delivery.requeue(db, job, "制作暂停，等待恢复后提交", delay=5)
            db.commit()
    except (media_engine.Canceled, delivery.LeaseLost):
        db.rollback()
    except Exception as exc:
        db.rollback()
        job = db.scalar(select(GenerationJob).where(GenerationJob.id == job_id).with_for_update())
        if job and job.status in (*ACTIVE, "canceled") and delivery.owned(db, job_id, lease_token):
            from app.modules.generation.billing import unsuccessful
            from app.modules.generation.model_routing import SubmissionRejected

            rejected = isinstance(exc, SubmissionRejected)
            if rejected and (job.routing_state or {}).get("phase") == "dispatching":
                job.routing_state = {**job.routing_state, "phase": "rejected"}
            if rejected and exc.detail.get("kind"):
                job.routing_state = {
                    **(job.routing_state or {}),
                    "failure": {"kind": exc.detail["kind"]},
                }
            if job.status == "canceled":
                # A definite rejection may arrive after the user canceled during submit.
                if rejected or (job.routing_state or {}).get("phase") in ("rejected", "skipped"):
                    if (
                        rejected
                        and not job.external_job_id
                        and not (job.routing_state or {}).get("resume")
                    ):
                        job.actual_cost = 0
                    unsuccessful(db, job, explicitly_rejected=rejected)
                    db.commit()
                return
            if (
                rejected
                and exc.detail.get("kind") == "provider_capacity"
                and _wait_for_provider_capacity(db, job)
            ):
                return
            state = job.routing_state or {}
            if (
                (rejected or state.get("phase") == "preparing")
                and not job.external_job_id
                and not state.get("resume")
            ):
                job.actual_cost = 0
            unsuccessful(db, job, explicitly_rejected=rejected)
            message = exc.message if isinstance(exc, AppError) else str(exc)
            if isinstance(exc, _ReceiptPaused):
                message = msg("harness.receptionLimitReachedPleaseCheckTheStatusOfThe")
            if (
                isinstance(exc, ValueError)
                and len(exc.args) == 1
                and isinstance(exc.args[0], Message)
            ):
                message = exc.args[0]
            set_job_error(job, message)
            event(job, "failed", job.error)
            from app.modules.generation.personal import record_result

            record_result(db, job)
            if isinstance(exc, _ReceiptPaused):
                delivery.pause_receipt(db, job)
                release_token = None
            else:
                delivery.discard_image_receipt(db, job)
            db.commit()
    finally:
        if stop_heartbeat:
            stop_heartbeat()
        files.close()
        db.info.get(delivery.LEASE_CONTEXT, {}).pop(job_id, None)
        # A stale error may have reacquired the job row before discovering that
        # its token is obsolete. Release that transaction before cleanup opens
        # another session, or its own row lock would deadlock cleanup.
        db.rollback()
        delivery.release(job_id, release_token, SessionLocal)
