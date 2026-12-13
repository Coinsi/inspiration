"""Durable delivery with distinct local replay and remote receipt policies.

Publishing is not worker acknowledgement. Pending jobs are redelivered after a
bounded delay; jobs.execute claims under its job row lock before doing any work.
Asynchronous videos park their upstream receipt between polls. A lost poll of an
ordinary video can resume from that receipt. Harness worker losses require explicit
recovery, and an uncertain paid submission is never replayed.
"""

import copy
import logging
import threading
import uuid
from contextlib import ExitStack, contextmanager, nullcontext
from contextvars import ContextVar
from datetime import UTC, datetime, timedelta
from functools import cache
from time import monotonic

from kombu.exceptions import OperationalError as BrokerUnavailable
from sqlalchemy import and_, bindparam, case, func, or_, select, true, update
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Bundle, aliased

from app.core.config import settings
from app.core.database import SessionLocal
from app.core.localization import msg
from app.models.engineering import EngineeringDelivery, GenerationDispatchTurn
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun
from app.modules.generation.error_copy import set_job_error

log = logging.getLogger(__name__)
BATCH_SIZE = 32
SWEEP_SECONDS = 5
DRAIN_SECONDS = 0.25
LEASE_SECONDS = 60
LEASE_CONTEXT = "generation_delivery_leases"


class LeaseLost(RuntimeError):
    """A stale worker must not write receipts, publish outputs, or cancel upstream."""


def policy(job):
    snapshot = job.input_snapshot if job.input_snapshot is not None else {}
    if not isinstance(snapshot, dict):
        return None
    operation = snapshot.get("operation")
    if operation is not None and not isinstance(operation, str):
        return None
    origin = snapshot.get("harness_origin")
    if origin is not None and not isinstance(origin, dict):
        return None
    if (
        job.provider != "local"
        and isinstance(origin, dict)
        and origin.get("tool", "media.generate") == "media.generate"
        and all(origin.get(key) for key in ("run_id", "task_id", "request_key"))
        and snapshot.get("operation", "generate") in {"generate", "inpaint"}
    ):
        return "remote_receipt"
    if (
        origin is None
        and snapshot.get("operation", "generate") == "generate"
        and job.provider not in {"mock", "local"}
        and getattr(job, "request_type", None) in ("video", "audio")
    ):
        return "video_receipt"
    if (
        origin is None
        and job.provider not in {"local", "mock"}
        and getattr(job, "request_type", None) == "image"
    ):
        return "image_receipt"
    return "local_replay" if _local_eligible(job) else None


def _local_eligible(job):
    snapshot = job.input_snapshot or {}
    engineering = bool(snapshot.get("engineering_change_id")) and snapshot.get("operation") in {
        "render",
        "engineering_image",
        "engineering_render",
    }
    process = (snapshot.get("harness_origin") or {}).get(
        "tool"
    ) == "media.process" and snapshot.get("operation") in {
        "refine",
        "video_frames",
        "video_audio",
        "video_trim",
    }
    timeline = (
        (snapshot.get("harness_origin") or {}).get("tool") == "media.export_timeline"
        and snapshot.get("operation") == "render"
    )
    ordinary = snapshot.get("harness_origin") is None and snapshot.get("operation") in {
        "refine",
        "render",
        "video_frames",
        "video_audio",
        "video_trim",
        "library_materialize",
    }
    return job.provider == "local" and (engineering or process or timeline or ordinary)


def eligible(job):
    return policy(job) is not None


def enqueue(db, job):
    """Never commit here: candidate link, job and delivery must commit together."""
    if not eligible(job):
        raise ValueError("Job does not satisfy a durable production delivery contract")
    row = db.get(EngineeringDelivery, job.id)
    origin = (job.input_snapshot or {}).get("harness_origin") or {}
    run_id = origin.get("run_id") if origin.get("tool", "media.generate") in {
        "media.generate", "media.process", "media.export_timeline", "engineering.preview",
    } else None
    if row is None:
        row = EngineeringDelivery(
            job_id=job.id, dispatch_run_id=run_id, next_attempt_at=datetime.now(UTC)
        )
        db.add(row)
    elif job.status == "pending" and row.state != "pending":
        # Only the explicit same-job receipt recovery may rearm a remote claim.
        # The caller holds the job lock and has validated the frozen recovery guard.
        if policy(job) == "remote_receipt":
            state = job.routing_state or {}
            if not state.get("harness_receipt_recovery") or not state.get("resume"):
                raise ValueError("Remote execution cannot be requeued without receipt recovery")
        if row.lease_expires_at and row.lease_expires_at > datetime.now(UTC):
            raise LeaseLost("The previous worker still owns this job")
        row.state, row.next_attempt_at, row.last_error = "pending", datetime.now(UTC), None
        row.lease_token, row.lease_expires_at = None, None
    # A workbench submission can enqueue before the caller attaches the
    # production grant. Bind on dispatch inside the same transaction so the
    # scheduler can skip paused runs without publishing a message per job.
    if run_id and not row.dispatch_run_id:
        row.dispatch_run_id = run_id
    db.flush()
    return row


_batch_connection = ContextVar("generation_batch_connection", default=None)


def _new_connection():
    from app.tasks.celery_app import celery_app

    return celery_app.connection_for_write(
        connect_timeout=2,
        transport_options={
            "max_retries": 0,
            "socket_timeout": 2,
            "socket_connect_timeout": 2,
        },
    )


@contextmanager
def _batch_publisher():
    """Share a lazy writer only within this synchronous post-commit batch."""
    with ExitStack() as scope:
        @cache
        def connection():
            return scope.enter_context(_new_connection())

        token = _batch_connection.set(connection)
        try:
            yield
        finally:
            _batch_connection.reset(token)


def publish(job, *, receipt_only=False):
    if settings.generation_executor == "local":
        from app.modules.generation import jobs

        jobs.pool.submit(jobs._local, job.id, receipt_only=receipt_only)
    else:
        from app.tasks.generation_tasks import run_generation_job

        writer = _batch_connection.get()
        with nullcontext(writer()) if writer else _new_connection() as connection:
            run_generation_job.apply_async(
                args=[str(job.id)],
                kwargs={"receipt_only": True} if receipt_only else {},
                retry=False,
                connection=connection,
            )


def claim(db, job, *, receipt_only=False):
    """Caller already holds the job lock. Tokens fence late workers after recovery."""
    row = db.scalar(
        select(EngineeringDelivery)
        .where(EngineeringDelivery.job_id == job.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if receipt_only and (not row or row.state != "awaiting_poll"):
        return None  # Duplicate delivery while polling, after completion, or before acceptance.
    if (
        receipt_only
        and job.status != "canceled"
        and row.poll_not_before
        and row.poll_not_before > datetime.now(UTC)
    ):
        return None
    if row is None:
        row = enqueue(db, job)
    state = job.routing_state or {}
    if (
        state.get("phase") == "waiting_provider_capacity"
        and state["retry_at"] > datetime.now(UTC).timestamp()
    ):
        return None  # An old broker message cannot bypass the provider cooldown.
    if row.lease_expires_at and row.lease_expires_at > datetime.now(UTC):
        raise LeaseLost("The previous worker still owns this job")
    row.lease_token = uuid.uuid4()
    row.lease_expires_at = datetime.now(UTC) + timedelta(seconds=LEASE_SECONDS)
    if not receipt_only and policy(job) in {"remote_receipt", "image_receipt", "video_receipt"}:
        if (job.routing_state or {}).get("phase") in (
            None,
            "queued_alternate",
            "waiting_provider_capacity",
        ) and not job.external_job_id:
            job.routing_state = {**(job.routing_state or {}), "phase": "preparing"}
    row.poll_not_before = None
    row.state = "polling" if receipt_only else "acknowledged"
    return row.lease_token


def requeue(db, job, message, *, delay=0):
    """Caller holds the job lock and has proof the next submission is safe."""
    from app.modules.generation.jobs import event

    fence(db, job.id)
    row = db.get(EngineeringDelivery, job.id, with_for_update=True)
    event(job, "pending", message)
    row.state, row.next_attempt_at = "pending", datetime.now(UTC) + timedelta(seconds=delay)
    row.lease_token, row.lease_expires_at, row.image_receipt = None, None, None


def wait_for_poll(db, job_id, delay, *, receipt=None):
    """Persist a continuation under the job and delivery locks, in that order."""
    if receipt is None:
        # Initial acceptance: caller owns the job lock and has unflushed receipt data.
        job = db.get(GenerationJob, job_id)
    else:
        # A poll or download ran without a transaction. Refresh after re-locking
        # to preserve concurrent cancellation and never overwrite a newer lease.
        job = db.get(GenerationJob, job_id, with_for_update=True, populate_existing=True)
        if job.status == "canceled":
            delay = 0
        else:
            job.routing_state = {**job.routing_state, "poll_receipt": receipt}
    row = db.get(EngineeringDelivery, job.id, with_for_update=True, populate_existing=True)
    token = db.info.get(LEASE_CONTEXT, {}).get(job.id)
    if token is not None and (
        not row
        or row.lease_token != token
        or not row.lease_expires_at
        or row.lease_expires_at <= datetime.now(UTC)
    ):
        raise LeaseLost("Generation worker lease expired; receipt belongs to a newer owner")
    if row is None or not job.external_job_id:
        raise ValueError("缺少已保存的上游任务编号或执行记录")
    row.state = "awaiting_poll"
    row.poll_not_before = datetime.now(UTC) + timedelta(seconds=delay)
    row.next_attempt_at = row.poll_not_before
    row.lease_token, row.lease_expires_at, row.last_error = None, None, None


def fence(db, job_id):
    """Enforce the executing session's token at every provider receipt mutation.

    Callers take the job row lock before this check; recovery uses the same lock
    order. Standalone legacy adapter calls have no worker token and are unchanged.
    """
    token = db.info.get(LEASE_CONTEXT, {}).get(job_id)
    if token is not None and not owned(db, job_id, token):
        raise LeaseLost("Generation worker lease expired; receipt belongs to a newer owner")


def remote_phase(db, job_id, phase, external_job_id=None):
    """Also track bare adapters, whose submit may not implement durable phases."""
    job = db.scalar(
        select(GenerationJob)
        .where(GenerationJob.id == job_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    fence(db, job_id)
    record_remote_phase(job, phase, external_job_id)


def record_remote_phase(job, phase, external_job_id=None):
    """Record a phase on an already locked job after the worker's lease check."""
    if policy(job) not in {"remote_receipt", "video_receipt", "image_receipt"}:
        return
    if phase == "dispatching" and job.status == "canceled":
        from app.modules.generation.media_engine import Canceled

        raise Canceled()
    state = copy.deepcopy(job.routing_state or {})
    state["phase"] = phase
    if external_job_id:
        if job.external_job_id and job.external_job_id != external_job_id:
            raise ValueError("A receipt cannot replace the frozen upstream job identifier")
        state["external_job_id"] = external_job_id
        job.external_job_id = external_job_id
    job.routing_state = state


def cancel_poll(db, job):
    """Make a parked receipt immediately eligible for upstream cancellation."""
    receipt = (job.routing_state or {}).get("poll_receipt")
    if not receipt:
        return
    row = db.get(EngineeringDelivery, job.id, with_for_update=True, populate_existing=True)
    if row:
        if row.state == "awaiting_poll":
            row.next_attempt_at = datetime.now(UTC)
        if receipt.get("saved_image"):
            row.image_receipt = None


def retire_canceled_poll(db, job):
    """A manual resume takes over the receipt. Old messages must not cancel it."""
    from app.core.errors import Conflict

    row = db.get(EngineeringDelivery, job.id, with_for_update=True, populate_existing=True)
    if not row:
        return
    if row.lease_token and row.lease_expires_at and row.lease_expires_at > datetime.now(UTC):
        # A worker might already be issuing the upstream cancellation. Do not hand
        # the handle to a new receiver until it has released the original lease.
        raise Conflict(msg("generation.thisServiceIsStillGeneratingTasksPleaseTryAgain"))
    row.state = "acknowledged"
    row.lease_token = row.lease_expires_at = row.poll_not_before = None


def pause_receipt(db, job):
    """Close the lease without deleting an accepted job's private response."""
    row = db.get(EngineeringDelivery, job.id, with_for_update=True, populate_existing=True)
    fence(db, job.id)
    job.routing_state = {**job.routing_state, "manual_receipt": True}
    row.state, row.last_error = "acknowledged", "ReceiptPaused"
    row.lease_token = row.lease_expires_at = row.poll_not_before = None


def resume_receipt(db, original, target):
    """Transfer a paused receipt atomically. Never create a pending submission."""
    from app.core.errors import Conflict
    from app.modules.generation import billing, jobs, receipt_retry

    state = original.routing_state
    receipt = state.get("poll_receipt", {})
    prior = db.get(EngineeringDelivery, original.id, with_for_update=True, populate_existing=True)
    if (
        not state.get("manual_receipt")
        or not receipt
        or not original.external_job_id
        or original.external_job_id != state.get("external_job_id")
        or not prior
        or prior.last_error != "ReceiptPaused"
        or prior.lease_token
        or (receipt.get("saved_image") and prior.image_receipt is None)
    ):
        raise Conflict(msg("generation.theProviderMayHaveGeneratedAResultThisProtocol"))
    if target is original and target.input_snapshot.get(billing.KEY):
        # An operator may have resolved the hold while the receipt was paused.
        billing.prepare(db, target)
    row = prior if target is original else enqueue(db, target)
    if row is not prior and receipt.get("saved_image"):
        row.image_receipt, prior.image_receipt = prior.image_receipt, None
    target.routing_state = {
        **{k: v for k, v in state.items() if k not in ("manual_receipt", "system_error")},
        "resume": target.routing_state["resume"],
        "poll_receipt": receipt_retry.resumed(receipt),
    }
    target.external_job_id, target.error = original.external_job_id, None
    billing.accepted(target)
    jobs.event(target, "running", "继续接收原任务结果")
    row.state, row.last_error = "awaiting_poll", None
    row.next_attempt_at = row.poll_not_before = datetime.now(UTC)
    db.flush()


def discard_image_receipt(db, job):
    """Discard private response data in the same transaction as the terminal job."""
    if (job.routing_state or {}).get("poll_receipt", {}).get("saved_image"):
        row = db.get(EngineeringDelivery, job.id, with_for_update=True)
        if row:
            row.image_receipt = None


def release(job_id, token, sessions):
    """A completed worker need not wait for expiry before explicit receipt recovery."""
    if token is None:
        return
    with sessions() as db:
        terminal = (
            select(GenerationJob.id)
            .where(
                GenerationJob.id == job_id,
                GenerationJob.status.in_(("succeeded", "failed", "canceled")),
            )
            .exists()
        )
        db.execute(
            update(EngineeringDelivery)
            .where(
                EngineeringDelivery.job_id == job_id,
                EngineeringDelivery.lease_token == token,
                terminal,
            )
            .values(
                lease_token=None, lease_expires_at=None, state="acknowledged", image_receipt=None
            )
            .execution_options(synchronize_session=False)
        )
        db.commit()


def _remote_lost(job, row):
    from app.modules.generation.jobs import event
    from app.modules.harness.recovery_tools import resume_problem

    state = copy.deepcopy(job.routing_state or {})
    known = bool(
        job.external_job_id
        and state.get("external_job_id") == job.external_job_id
        and state.get("phase") in {"accepted", "generated"}
    )
    # A claim alone does not prove that submission never reached the provider.
    # Leave a durable uncertain marker, including for adapters without phases.
    if not known and state.get("phase") != "upstream_failed":
        state["phase"] = "submission_unknown"
    if known and state.get("poll_receipt", {}).get("saved_image"):
        # A manual receiver can itself lose its lease. The private response
        # remains in the same outbox record and must never become a new POST.
        state["manual_receipt"] = True
    job.status, job.routing_state = "failed", state
    recovery = "resume_receipt" if known and resume_problem(job) is None else "uncertain"
    state["harness_delivery"] = {
        "policy": "remote_receipt",
        "recovery": recovery,
        "worker_lost_at": datetime.now(UTC).isoformat(),
        "automatic_resubmit": False,
    }
    job.routing_state = state
    job.error = (
        "生成工作进程失联，原上游任务编号已保留；可继续接收同一任务，不会重新生成"
        if recovery == "resume_receipt"
        else "生成工作进程失联，无法安全确认或接收上游结果；"
        "费用预留保留，请核对原任务，禁止自动重发"
    )
    event(job, "failed", job.error)
    row.state = "acknowledged"  # Terminal delivery; never picked by pump.
    row.last_error = "ReceiptPaused" if state.get("manual_receipt") else "RemoteWorkerLost"


def status_if_owned(db, job_id, token):
    """Read cancellation and lease ownership in one snapshot, without locking either row."""
    query = select(GenerationJob.status).where(GenerationJob.id == job_id)
    if token is not None:
        query = query.join(
            EngineeringDelivery, EngineeringDelivery.job_id == GenerationJob.id
        ).where(
            EngineeringDelivery.lease_token == token,
            EngineeringDelivery.lease_expires_at > datetime.now(UTC),
        )
    return db.scalar(query)


def owned(db, job_id, token):
    if token is None:
        return True
    row = db.execute(
        select(EngineeringDelivery.lease_token, EngineeringDelivery.lease_expires_at).where(
            EngineeringDelivery.job_id == job_id
        )
    ).first()
    return bool(row and row[0] == token and row[1] and row[1] > datetime.now(UTC))


def heartbeat(job_id, token, sessions):
    stop = threading.Event()

    def run():
        while not stop.wait(10):
            try:
                with sessions() as db:
                    row = db.scalar(
                        select(EngineeringDelivery)
                        .where(EngineeringDelivery.job_id == job_id)
                        .with_for_update()
                    )
                    if (
                        not row
                        or row.lease_token != token
                        or not row.lease_expires_at
                        or row.lease_expires_at <= datetime.now(UTC)
                    ):
                        return  # Expired ownership is never resurrected by a delayed heartbeat.
                    row.lease_expires_at = datetime.now(UTC) + timedelta(seconds=LEASE_SECONDS)
                    db.commit()
            except Exception:
                log.exception("Production heartbeat failed; lease will expire unless renewed")

    thread = threading.Thread(target=run, name="engineering-lease", daemon=True)
    thread.start()

    def shutdown():
        stop.set()
        thread.join(timeout=2)

    return shutdown


def recover_expired(limit=20):
    from app.modules.generation.jobs import event

    recovered = 0
    if limit <= 0:
        return 0
    with SessionLocal() as db:
        # Lock jobs before delivery rows, just like claim and cancel. A heartbeat
        # may have renewed a lease between the two reads, so recheck it under lock.
        now = datetime.now(UTC)
        jobs = db.scalars(
            select(GenerationJob)
            .join(EngineeringDelivery, EngineeringDelivery.job_id == GenerationJob.id)
            .where(
                or_(
                    GenerationJob.status.in_(("submitted", "running")),
                    and_(
                        GenerationJob.status == "canceled",
                        EngineeringDelivery.state == "polling",
                    ),
                ),
                EngineeringDelivery.lease_expires_at <= now,
            )
            .order_by(EngineeringDelivery.lease_expires_at, EngineeringDelivery.job_id)
            .with_for_update(of=GenerationJob, skip_locked=True)
            .limit(limit)
        ).all()
        if not jobs:
            return 0
        deliveries = {
            row.job_id: row
            for row in db.scalars(
                select(EngineeringDelivery)
                .where(
                    EngineeringDelivery.job_id.in_([job.id for job in jobs]),
                    EngineeringDelivery.lease_expires_at <= now,
                )
                .with_for_update(skip_locked=True)
            )
        }
        for job in jobs:
            row = deliveries.get(job.id)
            if not row:
                continue
            if not eligible(job):
                row.lease_expires_at = None
                row.state = "rejected"
            else:
                row.lease_token = None
                row.lease_expires_at = None
                state = job.routing_state or {}
                if state.get("phase") == "preparing" and not job.external_job_id:
                    event(job, "pending", "提交前执行中断，已重新排队")
                    row.state, row.next_attempt_at = "pending", datetime.now(UTC)
                elif (
                    state.get("poll_receipt")
                    and job.external_job_id
                    and job.status != "canceled"
                    and not state.get("harness_receipt_recovery")
                ):
                    row.state, row.next_attempt_at = "awaiting_poll", datetime.now(UTC)
                elif policy(job) == "remote_receipt" and job.status != "canceled":
                    _remote_lost(job, row)
                elif row.state == "polling" and job.external_job_id:
                    row.state, row.next_attempt_at = "awaiting_poll", datetime.now(UTC)
                elif policy(job) in {"video_receipt", "image_receipt"}:
                    state = job.routing_state or {}
                    known = job.external_job_id and state.get("phase") in {"accepted", "generated"}
                    if not known:
                        job.routing_state = {**state, "phase": "submission_unknown"}
                    set_job_error(job, msg("generation.workerInterrupted"))
                    event(job, "failed", job.error)
                    row.state, row.last_error = "acknowledged", "RemoteWorkerLost"
                else:
                    row.state = "pending"
                    row.next_attempt_at = datetime.now(UTC)
                    job.error = None
                    event(job, "pending", "工程工作进程租约过期，已从固定输入重新排队")
                recovered += 1
        db.commit()
    return recovered


def _ready_batch(db, now, limit):
    blocked = (
        select(ProductionRun.id)
        .where(
            ProductionRun.id == EngineeringDelivery.dispatch_run_id,
            or_(
                ProductionRun.status == "paused",
                ProductionRun.context["guidance_pending"].astext.is_not(None),
            ),
        )
        .exists()
    )
    due = EngineeringDelivery.next_attempt_at
    ranked = (
        select(
            EngineeringDelivery.job_id,
            due,
            GenerationDispatchTurn.served_at,
            func.row_number()
            .over(partition_by=GenerationJob.created_by, order_by=(due, EngineeringDelivery.job_id))
            .label("position"),
        )
        .join(GenerationJob, GenerationJob.id == EngineeringDelivery.job_id)
        .outerjoin(
            GenerationDispatchTurn, GenerationDispatchTurn.user_id == GenerationJob.created_by
        )
        .where(
            EngineeringDelivery.state.in_(("pending", "awaiting_poll")),
            due <= now,
            or_(
                EngineeringDelivery.state != "pending", GenerationJob.status != "pending", ~blocked
            ),
        )
        .subquery()
    )

    def fair_order(candidate):
        return (
            candidate.c.position,
            candidate.c.served_at.asc().nulls_first(),
            candidate.c.next_attempt_at,
            candidate.c.job_id,
        )

    # Sort narrow keys once. A correlated primary-key lookup locks only the jobs
    # we take and walks past locked entries without joining the backlog to itself.
    ordered = select(ranked).order_by(*fair_order(ranked)).offset(0).subquery()
    # Policy needs only these control fields. Never hydrate prompts, routing
    # credentials, receipt handles or model parameters to publish an ID.
    job = GenerationJob
    snapshot = job.input_snapshot
    contract = case((func.jsonb_typeof(snapshot) == "object", func.jsonb_build_object(
        "operation", func.coalesce(snapshot["operation"], func.to_jsonb("generate")),
        "harness_origin", snapshot["harness_origin"],
        "engineering_change_id", case((job.provider == "local", snapshot["engineering_change_id"])),
        type_=JSONB,
    )))
    locked = (
        select(
            EngineeringDelivery.job_id, EngineeringDelivery.state, EngineeringDelivery.attempts,
            EngineeringDelivery.dispatch_run_id, EngineeringDelivery.next_attempt_at,
            EngineeringDelivery.last_error,
            job.id, job.created_by, job.provider, job.status, job.request_type,
            func.nullif(job.external_job_id, "").is_not(None).label("has_receipt"),
            contract.label("input_snapshot"),
        )
        .join(GenerationJob, GenerationJob.id == EngineeringDelivery.job_id)
        .where(
            EngineeringDelivery.job_id == ordered.c.job_id,
            EngineeringDelivery.state.in_(("pending", "awaiting_poll")),
            due <= now,
        )
        .correlate(ordered)
        .with_for_update(of=EngineeringDelivery, skip_locked=True)
        .limit(1)
        .lateral()
    )
    columns = locked.c
    metadata = Bundle(
        "job", columns.id, columns.created_by, columns.provider, columns.status,
        columns.request_type, columns.has_receipt, columns.input_snapshot,
    )
    query = (
        select(aliased(EngineeringDelivery, locked), metadata)
        .select_from(ordered)
        .join(locked, true())
        .order_by(*fair_order(ordered))
        .limit(limit)
    )
    return db.execute(query).all()


def pump(limit=20):
    """Return the number of due deliveries inspected, regardless of broker health."""
    return _pump_batch(limit)[0] if limit > 0 else 0


def _pump_batch(limit):
    from sqlalchemy.dialects.postgresql import insert

    now = datetime.now(UTC)
    turns, messages = {}, []
    redeliver = now + timedelta(seconds=30)
    with SessionLocal() as db:
        batch = _ready_batch(db, now, limit)
        for position, (row, job) in enumerate(batch):
            receipt = row.state == "awaiting_poll"
            expected = {"running", "canceled"} if receipt else {"pending"}
            if job.status not in expected or (receipt and not job.has_receipt):
                row.state, row.last_error = "acknowledged", None
                continue
            if job.input_snapshot is None or not eligible(job):
                row.state, row.last_error = "rejected", "Job no longer satisfies delivery contract"
                continue
            if job.created_by:
                turns[job.created_by] = now + timedelta(microseconds=position)
            row.attempts += 1
            row.next_attempt_at, row.last_error = redeliver, None
            messages.append((job, row.state, row.attempts))
        if turns:
            stmt = insert(GenerationDispatchTurn).values(
                [{"user_id": uid, "served_at": turns[uid]} for uid in sorted(turns)]
            )
            db.execute(
                stmt.on_conflict_do_update(
                    index_elements=["user_id"],
                    set_={
                        "served_at": func.greatest(
                            GenerationDispatchTurn.served_at, stmt.excluded.served_at
                        )
                    },
                )
            )
        db.commit()

    # A crash at any point leaves the committed redelivery deadline intact.
    errors = []
    broker_error = None
    with _batch_publisher():
        for job, state, attempt in messages:
            # Each sweep uses one broker. Bound a connection outage to one failed
            # connection per batch. Other failures are specific to the message.
            error_type = broker_error
            if not error_type:
                try:
                    if state == "awaiting_poll":
                        publish(job, receipt_only=True)
                    else:
                        publish(job)
                except BrokerUnavailable as exc:
                    broker_error = error_type = type(exc).__name__
                except Exception as exc:
                    error_type = type(exc).__name__
            if error_type:
                errors.append(
                    {
                        "jid": job.id,
                        "prior_state": state,
                        "attempt_no": attempt,
                        "error_type": error_type,
                        "retry_at": datetime.now(UTC)
                        + timedelta(seconds=min(300, 5 * 2 ** min(attempt, 6))),
                    }
                )
    if errors:
        table = EngineeringDelivery.__table__
        with SessionLocal() as db:
            db.execute(
                table.update()
                .where(
                    table.c.job_id == bindparam("jid"),
                    table.c.state == bindparam("prior_state"),
                    table.c.attempts == bindparam("attempt_no"),
                    table.c.next_attempt_at == redeliver,
                )
                .values(last_error=bindparam("error_type"), next_attempt_at=bindparam("retry_at")),
                errors,
            )
            db.commit()
    return len(batch), broker_error is not None


def start():
    stop = threading.Event()

    def run():
        next_recovery = 0.0
        while not stop.is_set():
            delay = SWEEP_SECONDS
            try:
                if monotonic() >= next_recovery:
                    recover_expired(limit=BATCH_SIZE)
                    next_recovery = monotonic() + SWEEP_SECONDS
                taken, offline = _pump_batch(BATCH_SIZE)
                # Drain a burst promptly while retaining the idle cadence and
                # the broker-outage backoff. Recheck fairness for every page.
                if taken == BATCH_SIZE and not offline:
                    delay = DRAIN_SECONDS
            except Exception:
                log.exception(
                    "Engineering delivery sweep failed; committed jobs remain recoverable"
                )
            stop.wait(delay)

    thread = threading.Thread(target=run, name="engineering-delivery", daemon=True)
    thread.start()

    def shutdown():
        stop.set()
        thread.join(timeout=5)

    shutdown.is_alive = thread.is_alive
    return shutdown
