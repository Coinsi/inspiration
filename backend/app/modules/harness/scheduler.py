"""Find actionable runs without locking or loading idle production graphs."""

from datetime import timedelta

from sqlalchemy import UUID, String, and_, case, cast, func, or_, select
from sqlalchemy.orm import aliased

from app.models.engineering import EngineeringChange
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun as Run
from app.models.harness import ProductionTask as Task
from app.models.transcription import TranscriptionRun

PAGE_SIZE = 30


def _id(value):
    # A malformed legacy pointer must reach domain validation, never fail the page.
    canonical = r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
    return case((value.op("~*")(canonical), cast(value, UUID)))


def _changed(model, pointer, *conditions):
    # Only suppress a known, unchanged, nonterminal operation. Recheck everything
    # under the run lock before changing state or accepting a receipt.
    return (
        ~select(model.id).where(model.id == _id(pointer), *conditions).correlate(Run, Task).exists()
    )


def _dispatchable():
    dep = aliased(Task)
    incomplete = (
        select(dep.id)
        .where(
            dep.run_id == Run.id,
            dep.status != "succeeded",
            Task.dependencies.op("?")(cast(dep.id, String)),
        )
        .correlate(Task, Run)
        .exists()
    )
    return and_(
        Task.status.in_(("queued", "validating_job")),
        or_(
            Run.status.in_(("queued", "running")),
            and_(
                Run.status == "paused",
                Task.role == "impact",
                Run.context["guidance_pending"].astext.is_not(None),
            ),
        ),
        or_(Task.dependencies == [], ~incomplete),
    )


def candidates(db, cursor=None, *, allow_dispatch=True, sweep=False):
    waiting = Task.status == "waiting_job"
    transcription = Task.status == "waiting_transcription"
    candidate = Task.status == "waiting_candidate"
    uncertain = Task.status == "uncertain"
    if not sweep:
        # Provider heartbeats can change updated_at every few seconds without
        # changing the public receipt. Compare the observable status, not time.
        waiting &= Task.state["missing_output_since"].astext.is_(None)
        waiting &= or_(
            Task.state["waiting_job_fingerprint"].astext.is_(None),
            _changed(
                GenerationJob,
                Task.state["waiting_job_id"].astext,
                GenerationJob.project_id == Run.project_id,
                GenerationJob.created_by == Run.created_by,
                GenerationJob.status.in_(("pending", "submitted", "running")),
                GenerationJob.status == Task.state["job_receipt"]["data"]["status"].astext,
            ),
        )
        progress = Task.state["transcription_receipt"]["data"]
        transcription &= or_(
            Task.state["transcription_fingerprint"].astext.is_(None),
            _changed(
                TranscriptionRun,
                Task.state["waiting_transcription_id"].astext,
                TranscriptionRun.project_id == Run.project_id,
                TranscriptionRun.created_by == Run.created_by,
                TranscriptionRun.status.in_(("queued", "processing")),
                TranscriptionRun.status == progress["status"].astext,
                cast(TranscriptionRun.completed, String) == progress["completed"].astext,
                cast(TranscriptionRun.total, String) == progress["total"].astext,
                cast(TranscriptionRun.revision, String) == progress["revision"].astext,
                cast(TranscriptionRun.cancel_requested, String)
                == progress["cancel_requested"].astext,
            ),
        )
        candidate &= _changed(
            EngineeringChange,
            Task.state["waiting_candidate"]["change_id"].astext,
            EngineeringChange.work_id == Run.work_id,
            EngineeringChange.status.not_in(("accepted", "rejected")),
            EngineeringChange.fingerprint == Task.state["waiting_candidate"]["fingerprint"].astext,
        )
        # Reattach recent lost intents promptly. Older unmatched operations
        # stay visible for slower repair sweeps without blocking new work.
        uncertain &= Task.updated_at >= func.now() - timedelta(seconds=5)
        uncertain &= Task.error["code"].astext.in_(
            ("LEASE_EXPIRED", "EXECUTION_ERROR", "TOOL_EXECUTION_FAILED", "INVALID_TOOL_OUTPUT")
        )
    actions = [
        waiting,
        transcription,
        candidate,
        uncertain,
        and_(
            Task.status == "running",
            or_(Task.lease_expires_at.is_(None), Task.lease_expires_at <= func.now()),
        ),
    ]
    if allow_dispatch:
        actions.append(_dispatchable())
    actionable = select(Task.id).where(Task.run_id == Run.id, or_(*actions)).exists()
    query = select(Run.id).where(
        Run.status.in_(("queued", "running", "paused", "needs_attention", "needs_plan_approval")),
        actionable,
    )
    if not sweep:
        query = query.where(
            or_(
                Run.status != "paused",
                Run.error["code"].astext.is_distinct_from("PERMISSION_REVOKED"),
            )
        )
    if cursor:
        query = query.where(Run.id > cursor)
    return list(db.scalars(query.order_by(Run.id).limit(PAGE_SIZE)))
