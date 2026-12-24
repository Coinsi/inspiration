"""Read only the fields needed by an open production inspector, in a single snapshot."""

import uuid
from types import SimpleNamespace

from sqlalchemy import and_, case, func, literal, select
from sqlalchemy.dialects.postgresql import JSONB, aggregate_order_by

from app.core.errors import NotFound
from app.core.localization import current_language, msg
from app.models.harness import ProductionRun as Run
from app.models.harness import ProductionTask as Task
from app.modules.harness import (
    resources,
    retry,
    service,
    stage_control,
    validation_feedback,
    video_timing,
)
from app.modules.harness.checkpoint import validation_progress
from app.modules.harness.error_copy import localized_error


def _stamp():
    # A receipt can update a task without changing the run revision. Include all
    # task versions, without fetching state, prompts, results or attempt data.
    versions = (
        select(func.string_agg(
            func.concat_ws("/", Task.id, Task.updated_at, Task.status),
            aggregate_order_by(literal(","), Task.id),
        ))
        .where(Task.run_id == Run.id)
        .correlate(Run)
        .scalar_subquery()
    )
    # This checksum is only a conditional read hint. Access checks run every time.
    return func.md5(func.concat_ws(
        "/", "inspector-v5", current_language(), Run.id, Run.updated_at, Run.status,
        Run.revision, Run.event_sequence, versions,
    )).label("cursor")


def _fields(*keys):
    return func.jsonb_build_object(*(item for key in keys for item in (key, Task.state[key])))


def _steps():
    # CASE avoids decompressing the large checkpoint for ordinary running/done tasks.
    # Keep the full approval payload, even when the model-facing receipt was trimmed.
    state = case(
        (Task.status == "waiting_plan", _fields("pending_plan_estimate")),
        (Task.status == "waiting_candidate", _fields("waiting_candidate")),
        (Task.status == "waiting_input", _fields("question", "guidance_confirmation")),
        (Task.status == "waiting_review", _fields("review_id")),
        (
            and_(
                Task.status == "failed",
                Task.error["code"].astext == "TECHNICAL_VALIDATION_FAILED",
                Task.error["message_key"].astext.is_distinct_from(
                    "worker.TECHNICAL_VALIDATION_FAILED.explained"
                ),
            ),
            # Validation stops at the first failed file. Only read that final
            # receipt for old errors, never the whole state or a query per step.
            func.jsonb_build_object(
                "check", case(
                    (
                        Task.error["job_id"].astext.is_not(None),
                        Task.state[("technical_checks", "-1")],
                    ),
                    else_=Task.state[("finish_technical_checks", "-1")],
                ),
                "required", Task.specification["output_requirements"],
                "tool", Task.specification["tool"],
            ),
        ),
        (
            Task.status == "failed",
            _fields("waiting_job_id", "authorized_receipt_job_id", "retries", "receipt_retries"),
        ),
    )
    review = case((Task.status == "waiting_review", func.coalesce(
        func.nullif(Task.result["review"], literal(None, type_=JSONB)),
        Task.state["review"]["review"],
    )))
    validation = case((
        Task.status.in_(("validating_job", "running")),
        func.jsonb_build_object(
            "validated_files", Task.result["validated_files"],
            "total_files", Task.result["total_files"],
        ),
    ))
    from app.core.jsonb import jsonb_pick

    outline = Task.state["outline"]
    # Do not serialize the large project source ledger into the inspector.
    cursor = case((Task.parent_id.is_(None) & outline.is_not(None), func.jsonb_build_object(
        "outline", jsonb_pick(outline, "tools", "index", "progress", "joining", "joining_images",
                              "delivery", "export"),
        "children", Task.state["children"],
    )))
    step = func.jsonb_build_object(
        "id", Task.id, "parent_id", Task.parent_id, "key", Task.key, "role", Task.role,
        "goal", Task.goal, "status", Task.status, "error", Task.error,
        "state", state, "review", review, "attempts", Task.attempts, "counts", validation,
        "workflow", cursor,
    )
    return (
        select(func.jsonb_agg(aggregate_order_by(step, *service.task_order()), type_=JSONB))
        .where(Task.run_id == Run.id)
        .correlate(Run)
        .scalar_subquery()
    )


def _snapshot(ctx, run_id, known):
    # Materialize this single, authorized row once. On a cache hit the outer
    # join has no run and PostgreSQL skips the expensive scalar task projection.
    head = (
        select(Run.id, _stamp())
        .where(*service.visible_run(ctx, run_id))
        .cte("visible_run")
        .prefix_with("MATERIALIZED")
    )
    changed = Run.id == head.c.id
    if known:
        changed = and_(changed, head.c.cursor != known)
    awaiting = Run.status == "needs_plan_approval"
    return (
        select(
            head.c.cursor, Run.id, Run.project_id, Run.created_by, Run.work_id, Run.goal,
            Run.engine, Run.orchestrator, Run.model_provider, Run.status, Run.revision,
            Run.event_sequence, Run.policy, Run.error,
            Run.context["direct_request"].label("direct_request"),
            Run.context["stage_pause"].label("stage_pause"),
            Run.context["guidance_pending"].label("guidance_pending"),
            Run.active_elapsed_ms, Run.context["preview_reservations"].label("previews"),
            Run.context["resource_reservations"].label("reservations"),
            case((awaiting, Run.context["pending_plan_task_id"].astext)).label("pending"),
            case((awaiting, Run.plan)).label("plan"),
            case((Run.id.is_not(None), _steps())).label("tasks"),
        )
        .select_from(head)
        .outerjoin(Run, changed)
    )


def read(db, ctx, run_id, known=None):
    row = db.execute(_snapshot(ctx, run_id, known)).mappings().one_or_none()
    if row is None:
        raise NotFound(msg("harness.theProductionTaskDoesNotExist"))
    if row.id is None:
        return None

    value = dict(row)
    run = SimpleNamespace(
        id=row.id, project_id=value.pop("project_id"), created_by=value.pop("created_by"),
        policy=row.policy, status=row.status,
        active_elapsed_ms=value.pop("active_elapsed_ms"),
        context={
            "resource_reservations": value.pop("reservations") or {},
            "preview_reservations": value.pop("previews") or {},
            "stage_pause": value.pop("stage_pause"),
            "guidance_pending": value.pop("guidance_pending"),
        },
    )
    value["error"] = localized_error(row.error)
    value["resources"] = resources.summary(run)
    pending = value.pop("pending")
    direct = value.pop("direct_request")
    steps = value.pop("tasks") or []
    tasks = []
    for step in steps:
        state = step.pop("state") or {}
        step.update(validation_progress(step["status"], step.pop("counts") or {}))
        review = step.pop("review")
        if review:
            step["result"] = {"review": review}
        if step["id"] == pending and step["status"] == "waiting_plan":
            value["plan_estimate"] = state.get("pending_plan_estimate")
        if step["status"] == "failed":
            # Internal fields are needed for the receipt check only.
            state = {k: v for k, v in state.items() if v is not None}
            if check := state.get("check"):
                error = step["error"]
                if (
                    run.status == "failed" and len(steps) == 1 and not step.get("parent_id")
                    and state.get("tool") == "media.generate" and error.get("job_id")
                    and video_timing.casual_clip(
                        direct, step["key"], step["goal"], state.get("required", {})
                    )
                    and validation_feedback.recheckable(check)
                ):
                    error.update(validation_feedback.recheck_offer(check))
                else:
                    error.update(validation_feedback.failure(check))
        elif state and step["status"] != "waiting_plan":
            step["state"] = state
        tasks.append(SimpleNamespace(
            id=uuid.UUID(step["id"]), status=step["status"], error=step["error"],
            state={**state, **{k: v for k, v in (step.pop("workflow") or {}).items() if v}},
            role=step["role"], parent_id=step["parent_id"],
            attempts=step.pop("attempts"), output=step,
        ))

    value["execution"] = resources.execution_summary(run, tasks)
    value["workflow"] = stage_control.progress(run, tasks)
    blocked = retry.retryable_generation_ids(db, run, tasks)
    for task in tasks:
        if task.error.get("code") == "QUOTA_EXCEEDED" and not resources.needs_limit_update(
            task.error, run.policy
        ):
            # Retry eligibility also depends on the generation/creation ledgers.
            value.pop("cursor", None)
        task.output["error"] = retry.error_view(db, run, task, blocked_actions=blocked)
    value["tasks"] = [task.output for task in tasks]
    return value
