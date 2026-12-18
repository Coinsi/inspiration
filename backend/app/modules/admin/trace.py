"""Read models for the console. Only select bounded, non-creative metadata."""

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import String, Uuid, case, cast, func, literal_column, select

from app.core.config import settings
from app.core.errors import Conflict, Forbidden, NotFound
from app.core.localization import msg
from app.core.platform_permissions import can_view_finance, role
from app.models.billing import CreditReservation as Hold
from app.models.engineering import EngineeringDelivery as Delivery
from app.models.generation import Generation
from app.models.generation import GenerationJob as Job
from app.models.harness import (
    ProductionAttempt as Attempt,
)
from app.models.harness import (
    ProductionEvent as Event,
)
from app.models.harness import (
    ProductionRun as Run,
)
from app.models.harness import (
    ProductionTask as Step,
)
from app.models.harness import (
    ProductionWake as Wake,
)
from app.models.identity import Project
from app.modules.admin import tasks
from app.modules.harness import service, validation_stage

# Match ix_job_harness_run / ix_job_billing_receiver. Do not deserialize input snapshots.
RUN_KEY = Job.input_snapshot.op("#>>", return_type=String)(
    literal_column("'{harness_origin,run_id}'")
)
ROOT_KEY = Job.input_snapshot.op("#>>", return_type=String)(
    literal_column("'{billing,reservation_job_id}'")
)
LABEL = tasks._diagnostic_label


def identifier(value):
    try:
        return uuid.UUID(str(value))
    except (ValueError, TypeError):
        return None


def scoped_jobs(run):
    return (
        RUN_KEY == str(run.id),
        Job.project_id == run.project_id,
        Job.created_by == run.created_by,
    )


def point_fields(row):
    settled = row.settled_units if row.status == "settled" else 0
    reserved = row.units if row.status == "reserved" else 0
    remainder = row.units - reserved - settled if settled is not None else None
    return {
        "job_id": row.job_id,
        "status": row.status,
        "authorized": row.units,
        "reserved": reserved,
        "settled": settled,
        "released": max(0, remainder) if remainder is not None else None,
        "extra": max(0, -remainder) if remainder is not None else None,
        "incomplete": settled is None,
        "updated_at": row.updated_at,
    }


def linked_credits(db, actor, jobs):
    if not can_view_finance(actor):
        return {}
    roots = {j.id: identifier(j.root) if j.root else j.id for j in jobs}
    if not roots:
        return {}
    records = {
        row.job_id: row
        for row in db.execute(
            select(
                Hold.job_id,
                Hold.user_id,
                Hold.units,
                Hold.settled_units,
                Hold.status,
                Hold.updated_at,
                Job.project_id,
            )
            .join(Job, Job.id == Hold.job_id)
            .where(Hold.job_id.in_(set(roots.values())), Job.created_by == Hold.user_id)
        )
    }
    return {
        job.id: point_fields(row)
        for job in jobs
        if (row := records.get(roots[job.id]))
        and row.user_id == job.created_by
        and row.project_id == job.project_id
    }


def routing_history(attempts):
    result = []
    for item in attempts[-40:] if isinstance(attempts, list) else ():
        if not isinstance(item, dict):
            continue
        try:
            at = datetime.fromisoformat(item.get("at", ""))
        except (ValueError, TypeError):
            at = None
        result.append(
            {
                "phase": LABEL(item.get("phase")),
                "at": at,
                "channel": LABEL(item.get("channel_name")),
                "provider": LABEL(item.get("provider_name")),
            }
        )
    return result


def job_evidence(db, actor, task):
    row = db.execute(
        select(
            Job.id,
            Job.created_by,
            Job.project_id,
            ROOT_KEY.label("root"),
            Job.input_snapshot["harness_origin"]["task_id"].astext.label("step_id"),
            Job.routing_state["attempts"].label("history"),
            Delivery.state,
            Delivery.attempts,
            Delivery.next_attempt_at,
            Delivery.poll_not_before,
            Delivery.updated_at.label("delivery_update"),
            Delivery.lease_expires_at,
            select(func.count())
            .select_from(Generation)
            .where(Generation.job_id == Job.id)
            .correlate(Job)
            .scalar_subquery()
            .label("outputs"),
        )
        .outerjoin(Delivery, Delivery.job_id == Job.id)
        .where(Job.id == task["id"])
    ).one_or_none()
    if not row:
        return
    task["output_count"] = row.outputs
    if run_id := identifier(task.pop("run_id", None)):
        # Follow an input snapshot only when the run belongs to this project and owner.
        source = db.execute(
            select(
                Run.id,
                Step.state["job_receipt"]["data"]["job_id"].astext.label("checked_job"),
                Step.error["job_id"].astext.label("failed_job"),
                Step.state["technical_checks"][-1].label("check"),
            )
            .outerjoin(Step, (Step.run_id == Run.id) & (Step.id == identifier(row.step_id)))
            .where(
                Run.id == run_id, Run.project_id == row.project_id, Run.created_by == row.created_by
            )
        ).one_or_none()
        if source:
            task["run_id"] = str(source.id)
            if (
                str(row.id) == (source.checked_job or source.failed_job)
                and isinstance(source.check, dict)
                and source.check.get("status") in {"passed", "failed"}
            ):
                task["validation"] = {"status": source.check["status"]}
                if source.check["status"] == "failed":
                    task["validation"].update(
                        tasks.diagnosis(
                            {"code": "TECHNICAL_VALIDATION_FAILED"}, "failed", source.check
                        )
                    )
    task["route_history"] = routing_history(row.history)
    task["route_history_truncated"] = isinstance(row.history, list) and len(row.history) > 40
    if row.state:
        task["delivery"] = {
            "state": LABEL(row.state),
            "attempts": row.attempts,
            "updated_at": row.delivery_update,
            "next_at": row.next_attempt_at if row.state in ("pending", "awaiting_poll") else None,
            "poll_not_before": row.poll_not_before,
            "lease_expires_at": row.lease_expires_at,
        }
    if can_view_finance(actor):
        task["credits"] = linked_credits(db, actor, [row]).get(row.id)
        task["credit_record_missing"] = bool(row.root and not task["credits"])


def _latest_generations(db, run, step_ids):
    # One bounded query for the visible steps. A retry can create a new job ID.
    origin = Job.input_snapshot["harness_origin"]["task_id"].astext
    recent = (
        select(
            origin.label("step"),
            Job.id,
            Job.provider,
            Job.routing_state["model_name"].astext.label("model"),
            Job.routing_state["channel_name"].astext.label("channel"),
            func.count().over(partition_by=origin).label("total"),
            func.row_number()
            .over(partition_by=origin, order_by=(Job.created_at.desc(), Job.id))
            .label("position"),
        )
        .where(*scoped_jobs(run), origin.in_(step_ids))
        .subquery()
    )
    return {
        row.step: {
            "id": row.id,
            "count": row.total,
            "model": LABEL(row.model) or LABEL(row.provider),
            "channel": LABEL(row.channel),
        }
        for row in db.execute(select(recent).where(recent.c.position == 1))
    }


def _steps(db, run, status, offset, limit, *, with_jobs):
    latest = (
        select(Attempt.id)
        .where(Attempt.task_id == Step.id)
        .order_by(Attempt.number.desc())
        .limit(1)
        .correlate(Step)
        .scalar_subquery()
    )
    query = (
        select(
            Step.id,
            Step.parent_id,
            Step.plan_position,
            Step.status,
            Step.kind,
            Step.revision,
            Step.attempts,
            Step.created_at,
            Step.updated_at,
            Step.lease_expires_at,
            Attempt.operation["tool"].astext.label("tool"),
            Attempt.operation["phase"].astext.label("phase"),
            Step.error["code"].astext.label("code"),
            func.coalesce(
                Step.state["technical_checks"][-1]["status"].astext,
                Step.state["finish_technical_checks"][-1]["status"].astext,
            ).label("validation"),
        )
        .outerjoin(Attempt, Attempt.id == latest)
        .where(Step.run_id == run.id)
    )
    if status:
        query = query.where(Step.status == status)
    rows = db.execute(query.order_by(*service.task_order()).offset(offset).limit(limit + 1)).all()
    job_map = (
        _latest_generations(db, run, [str(r.id) for r in rows[:limit]])
        if with_jobs and rows
        else {}
    )
    return [
        {
            **r._mapping,
            "code": LABEL(r.code),
            "tool": LABEL(r.tool),
            "phase": LABEL(r.phase),
            "validation": LABEL(r.validation),
            "kind": LABEL(r.kind),
            "generation": job_map.get(str(r.id)),
        }
        for r in rows
    ]


def _job_state():
    # Use the same grouping for counts, filters and badges, including uncertain failures.
    return case((tasks.uncertain_job(), "uncertain"), else_=Job.status)


def _jobs(db, actor, run, status, offset, limit):
    query = select(
        Job.id,
        Job.project_id,
        Job.created_by,
        Job.request_type,
        Job.created_at,
        Job.updated_at,
        Job.status,
        Job.provider,
        ROOT_KEY.label("root"),
        Job.external_job_id.is_not(None).label("receipt"),
        Job.input_snapshot["harness_origin"]["task_id"].astext.label("step_id"),
        Job.routing_state["model_name"].astext.label("model"),
        Job.routing_state["channel_name"].astext.label("channel"),
        Job.routing_state["phase"].astext.label("phase"),
        tasks.uncertain_job().label("uncertain"),
    ).where(*scoped_jobs(run))
    if status:
        query = query.where(_job_state() == status)
    rows = db.execute(
        query.order_by(Job.created_at.desc(), Job.id).offset(offset).limit(limit + 1)
    ).all()
    credits = linked_credits(db, actor, rows[:limit])
    return [
        {
            "id": j.id,
            "step_id": identifier(j.step_id),
            "type": j.request_type,
            "status": j.status,
            "created_at": j.created_at,
            "updated_at": j.updated_at,
            "receipt": j.receipt,
            "model": LABEL(j.model) or LABEL(j.provider),
            "channel": LABEL(j.channel),
            "phase": LABEL(j.phase),
            "uncertain": bool(j.uncertain),
            **({"credits": credits[j.id]} if j.id in credits else {}),
        }
        for j in rows
    ]


_CONTROL_ORIGINS = ("composer_stop", "message_menu", "conversation_control", "run_control")
_STREAM_REASONS = {
    "adapters.streamIdle": "idle",
    "adapters.streamLimit": "limit",
    "adapters.modelResponseTransmissionInterruptedCompleteResultNotReceived": "connection",
    "adapters.waitingForTheModelServiceResponseTimedOutPleaseTry": "timeout",
    "adapters.modelGatewayResponseTimedOutHttp504PleaseTry": "gateway",
    "adapters.modelRequestTimeoutHttp408PleaseTryAgainLater": "request_timeout",
}


def _events(db, run, before, limit):
    query = select(
        Event.sequence,
        Event.kind,
        Event.created_at,
        Event.payload["task_id"].astext.label("step_id"),
        Event.payload["status"].astext.label("status"),
        Event.payload["origin"].astext.label("origin"),
    ).where(Event.run_id == run.id)
    if before is not None:
        query = query.where(Event.sequence < before)
    return [
        {
            "sequence": row.sequence,
            "kind": LABEL(row.kind),
            "created_at": row.created_at,
            "step_id": identifier(row.step_id),
            "status": LABEL(row.status),
            **({"cancel_origin": row.origin} if row.kind == "user.cancel"
               and row.origin in _CONTROL_ORIGINS else {}),
        }
        for row in db.execute(query.order_by(Event.sequence.desc()).limit(limit + 1))
    ]


def _route_evidence(row):
    """Do not pass arguments, user text or unregistered names to the console."""
    from app.modules.tools import registry

    def registered(values, limit):
        if not isinstance(values, list):
            return []
        return [s for s in values[:limit] if isinstance(s, str) and s in registry.CATALOG]

    item = dict(row._mapping)
    routes = item.pop("skill_route")
    read = item.pop("skill_read")
    loaded = item.pop("loaded")
    results = item.pop("results")
    if row.tool == "capabilities.discover":
        item["loaded"] = registered(loaded, 4)
        if type(results) is int and results >= 0:
            item["results"] = results
    skills = []
    for rec in [*(routes[:8] if isinstance(routes, list) else []), read]:
        if not isinstance(rec, dict) or not identifier(rec.get("id")):
            continue
        if type(rec.get("revision")) is not int or rec.get("origin") not in (
            "selected", "optional",
        ):
            continue
        if rec.get("status") not in (
            "candidate", "missing_tools", "no_reader", "match_limit", "included",
            "excerpt", "read", "file",
        ):
            continue
        skills.append({
            "id": str(identifier(rec["id"])), "revision": rec["revision"],
            **({"position": rec["position"]} if (
                type(rec.get("position")) is int and 1 <= rec["position"] <= 8
            ) else {}),
            "origin": rec["origin"], "status": rec["status"],
            "missing": registered(rec.get("unavailable_tools"), 16),
        })
    if skills:
        item["skill_route"] = skills
    return item


def attempts(db, run_id, task_id, offset, limit):
    # The worker may successfully hand a failing tool receipt back to the
    # model. Show the tool outcome without changing the scheduler's status.
    tool_failed = Attempt.result["status"].astext == "failed"
    rows = db.execute(
        select(
            Attempt.number,
            case(
                ((Attempt.status == "succeeded") & tool_failed, "failed"),
                else_=Attempt.status,
            ).label("status"),
            Attempt.created_at,
            Attempt.updated_at,
            # Expose bounded explanations, never a provider-supplied error body.
            case(_STREAM_REASONS, value=Attempt.error["message_key"].astext).label("stream_reason"),
            Attempt.operation["phase"].astext.label("phase"),
            Attempt.operation["tool"].astext.label("tool"),
            Attempt.operation["skill_route"].label("skill_route"),
            Attempt.operation["skill_read"].label("skill_read"),
            case(
                (Attempt.operation["tool"].astext == "capabilities.discover",
                 Attempt.result["loaded"]),
            ).label("loaded"),
            case(
                (Attempt.operation["tool"].astext == "capabilities.discover",
                 Attempt.result["total"]),
            ).label("results"),
            func.coalesce(
                Attempt.result[("error", "detail", "reason")].astext == "invalid_tool_arguments",
                False,
            ).label("invalid_arguments"),
            func.coalesce(
                Attempt.error["code"].astext,
                case((tool_failed, Attempt.result["error"]["code"].astext)),
            ).label("code"),
        )
        .join(Step, Step.id == Attempt.task_id)
        .where(Attempt.task_id == task_id, Step.run_id == run_id)
        .order_by(Attempt.number.desc())
        .offset(offset)
        .limit(limit + 1)
    ).all()
    return {
        "items": [
            {
                **_route_evidence(row),
                "phase": LABEL(row.phase),
                "tool": LABEL(row.tool),
                "code": LABEL(row.code),
            }
            for row in rows[:limit]
        ],
        "more": len(rows) > limit,
    }


def _totals(db, run, actor):
    status = dict(
        db.execute(
            select(Step.status, func.count()).where(Step.run_id == run.id).group_by(Step.status)
        ).all()
    )
    state = _job_state()
    jobs = dict(
        db.execute(select(state, func.count()).where(*scoped_jobs(run)).group_by(state)).all()
    )
    result = {"steps": status, "jobs": jobs}
    if jobs and can_view_finance(actor):
        # Aggregate only original reservation rows. Recovery jobs have no separate hold.
        # A quote can be lower than the final charge. Never offset one job's
        # release with another job's overage or imply a missing settlement was free.
        complete = (Hold.status == "settled") & Hold.settled_units.is_not(None)
        delta = Hold.units - Hold.settled_units
        reserved = func.coalesce(func.sum(Hold.units).filter(Hold.status == "reserved"), 0)
        settled = func.coalesce(func.sum(Hold.settled_units).filter(complete), 0)
        release = case(
            (Hold.status == "released", Hold.units), (complete & (delta > 0), delta), else_=0
        )
        extra = case((complete & (delta < 0), -delta), else_=0)
        # Receivers can belong to a later run. Resolve distinct roots with a
        # guarded cast so even a damaged historical snapshot cannot fail a page.
        is_uuid = ROOT_KEY.op("~*")(r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
        root = case((ROOT_KEY.is_(None), Job.id), (is_uuid, cast(ROOT_KEY, Uuid)))
        roots = select(root.label("id")).where(*scoped_jobs(run)).distinct().subquery()
        amounts = dict(
            db.execute(
                select(
                    func.count().label("count"),
                    reserved.label("reserved"),
                    settled.label("settled"),
                    func.coalesce(func.sum(release), 0).label("released"),
                    func.coalesce(func.sum(extra), 0).label("extra"),
                    func.count()
                    .filter((Hold.status == "settled") & Hold.settled_units.is_(None))
                    .label("incomplete"),
                )
                .select_from(roots)
                .join(Job, Job.id == roots.c.id)
                .join(Hold, Hold.job_id == Job.id)
                .where(
                    Job.project_id == run.project_id,
                    Job.created_by == run.created_by,
                    Hold.user_id == run.created_by,
                )
            )
            .mappings()
            .one()
        )
        if amounts["incomplete"]:
            amounts.update(settled=None, extra=None, released=None)
        result["credits"] = amounts
    return result


def trace(db, actor, run_id, *, view, status, offset, before, limit):
    run = db.execute(
        select(
            Run.id,
            Run.project_id,
            Run.created_by,
            Run.revision,
            Run.event_sequence,
            Run.created_at,
            Run.updated_at,
            Run.active_elapsed_ms,
            Run.orchestrator,
            Run.temporal_target,
            Run.status,
            Run.context["direct_request"].astext.label("direct"),
            Project.deleted_at,
            Wake.due_at,
            Wake.attempts,
            Wake.last_error.is_not(None).label("wake_error"),
        )
        .join(Project, Project.id == Run.project_id)
        .outerjoin(Wake, Wake.run_id == Run.id)
        .where(Run.id == run_id)
    ).one_or_none()
    if not run:
        raise NotFound(msg("admin.taskNotFound"))
    totals = _totals(db, run, actor)
    operations = []
    target_ok = run.orchestrator != "temporal" or (
        run.temporal_target and run.temporal_target == settings.temporal_target
    )
    if role(actor) == "super" and not run.deleted_at and target_ok:
        if run.status == "failed" and run.direct == "true" and totals["steps"] == {"failed": 1}:
            candidate = db.get(Run, run.id)
            rows = list(db.scalars(select(Step).where(Step.run_id == run.id).limit(2)))
            try:
                if candidate:
                    validation_stage.recheck_source(db, candidate, rows)
                    operations.append("recheck_media")
            except Conflict:
                pass
        if (
            run.orchestrator == "temporal"
            and run.status in ("queued", "running")
            and "uncertain" not in totals["steps"]
            and "uncertain" not in totals["jobs"]
            and run.updated_at <= datetime.now(UTC) - timedelta(minutes=tasks.STALE_MINUTES)
        ):
            operations.append("wake")
        if operations:
            try:
                service.execution_context(db, run)
            except Forbidden:
                operations.clear()
    if view == "steps":
        items = _steps(db, run, status, offset, limit, with_jobs=bool(totals["jobs"]))
    elif view == "jobs":
        items = _jobs(db, actor, run, status, offset, limit)
    else:
        items = _events(db, run, before, limit)
    return {
        "revision": run.revision,
        "sequence": run.event_sequence,
        "status": run.status,
        "active_ms": run.active_elapsed_ms,
        "created_at": run.created_at,
        "updated_at": run.updated_at,
        "wake": {"due_at": run.due_at, "attempts": run.attempts, "error": run.wake_error}
        if run.due_at
        else None,
        "scheduler": ("current" if target_ok else "other")
        if run.orchestrator == "temporal" and role(actor) in {"super", "admin"}
        else None,
        "operations": operations,
        "totals": totals,
        "items": items[:limit],
        "more": len(items) > limit,
    }
