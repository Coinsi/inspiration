"""Find actionable runs without locking or loading idle production graphs."""

from datetime import timedelta

from sqlalchemy import UUID, Numeric, String, and_, case, cast, func, or_, select, true, tuple_
from sqlalchemy.orm import aliased

from app.core.config import settings
from app.models.engineering import EngineeringChange
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun as Run
from app.models.harness import ProductionTask as Task
from app.models.library import MediaVersion
from app.models.transcription import TranscriptionRun
from app.modules.harness.resources import DISPATCH_STOPS

PAGE_SIZE = 30


def _id(value):
    # A malformed legacy pointer must reach domain validation, never fail the page.
    return case((func.pg_input_is_valid(value, "uuid"), cast(value, UUID)))


def _changed(model, pointer, *conditions):
    # Only suppress a known, unchanged, nonterminal operation. Recheck everything
    # under the run lock before changing state or accepting a receipt.
    return (
        ~select(model.id).where(model.id == _id(pointer), *conditions).correlate(Run, Task).exists()
    )


def _has_capacity():
    # This snapshot only avoids futile claims. resources.capacity still performs
    # the authoritative check under the cross-worker admission lock.
    user_cap = settings.production_user_concurrency
    project_cap = settings.production_project_concurrency
    provider_cap = settings.production_project_provider_concurrency
    if not (user_cap or project_cap or provider_cap):
        return true()
    active = (
        select(Run.created_by, Run.project_id, Run.model_provider)
        .select_from(Task)
        .join(Run, Run.id == Task.run_id)
        .where(
            Task.status == "running",
            or_(Task.lease_expires_at.is_(None), Task.lease_expires_at > func.now()),
        )
        .cte("active_slots")
    )
    owner, project, provider = active.c.created_by, active.c.project_id, active.c.model_provider
    checks = []
    if user_cap:
        checks.append(Run.created_by.not_in(
            select(owner).group_by(owner).having(func.count() >= user_cap)
        ))
    if project_cap:
        checks.append(Run.project_id.not_in(
            select(project).group_by(project).having(func.count() >= project_cap)
        ))
    if provider_cap:
        checks.append(or_(
            Run.model_provider.is_(None),
            Run.model_provider == "",
            tuple_(Run.project_id, Run.model_provider).not_in(
                select(project, provider)
                .where(provider.is_not(None))
                .group_by(project, provider)
                .having(func.count() >= provider_cap)
            ),
        ))
    return and_(*checks)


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
    retry = Task.state["retry_after"]
    # CASE guards the numeric cast even when malformed legacy JSON is encountered.
    due = case(
        (
            func.jsonb_typeof(retry) == "number",
            cast(retry.astext, Numeric) <= func.extract("epoch", func.now()),
        ),
        else_=True,
    )
    guidance = Run.context["guidance_pending"].astext
    return and_(
        Task.status.in_(("queued", "validating_job")),
        or_(
            and_(Run.status.in_(("queued", "running")), guidance.is_(None), _has_capacity()),
            and_(
                Run.status.in_(("queued", "running", "paused")),
                Task.role == "impact",
                guidance.is_not(None),
                or_(
                    Run.status != "paused",
                    and_(
                        func.coalesce(Run.error["code"].astext, "").not_in(sorted(DISPATCH_STOPS)),
                        Run.context["awaiting_model_resume"].astext.is_distinct_from("true"),
                    ),
                ),
            ),
        ),
        or_(Task.dependencies == [], ~incomplete),
        due,
    )


def candidates(db, cursor=None, *, allow_dispatch=True, sweep=False):
    from app.modules.harness.service import ACTIVE

    actionable = select(Task.id).where(Task.run_id == Run.id)
    waiting = Task.status == "waiting_job"
    transcription = Task.status == "waiting_transcription"
    importing = Task.status == "waiting_import"
    candidate = Task.status == "waiting_candidate"
    uncertain = Task.status == "uncertain"
    if not sweep:
        # Provider heartbeats can change updated_at every few seconds without
        # changing the public receipt. Compare the observable status, not time.
        # Let PostgreSQL join all live receipts in bulk. An absent row or a
        # changed owner/project must still reach the locked domain checks.
        actionable = actionable.outerjoin(
            GenerationJob,
            and_(
                GenerationJob.id == case((waiting, _id(Task.state["waiting_job_id"].astext))),
                GenerationJob.status.in_(("pending", "submitted", "running")),
                GenerationJob.status == Task.state["job_receipt"]["data"]["status"].astext,
            ),
        )
        waiting &= Task.state["missing_output_since"].astext.is_(None)
        waiting &= or_(
            Task.state["waiting_job_fingerprint"].astext.is_(None),
            GenerationJob.project_id.is_distinct_from(Run.project_id),
            GenerationJob.created_by.is_distinct_from(Run.created_by),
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
        importing &= _changed(
            MediaVersion, Task.state["waiting_import_id"].astext,
            MediaVersion.status.in_(("queued", "processing")),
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
        importing,
        candidate,
        uncertain,
        and_(
            Task.status == "running",
            or_(Task.lease_expires_at.is_(None), Task.lease_expires_at <= func.now()),
        ),
    ]
    if allow_dispatch:
        actions.append(_dispatchable())
    actionable = actionable.where(or_(*actions)).exists()
    query = select(Run.id).where(
        Run.orchestrator == "local",
        Run.status.in_(ACTIVE),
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
