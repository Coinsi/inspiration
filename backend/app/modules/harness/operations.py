"""Operator diagnostics over bounded control fields, with no external service calls."""

from datetime import UTC, datetime

from sqlalchemy import and_, case, func, literal_column, or_, select, true

from app.core.config import settings
from app.core.health import TEMPORAL_HEARTBEAT_TTL
from app.models.engineering import EngineeringDelivery as Delivery
from app.models.generation import GenerationJob as Job
from app.models.harness import ProductionRun as Run
from app.models.harness import ProductionTask as Task
from app.models.harness import ProductionWake as Wake
from app.models.harness import ProductionWorker as Worker
from app.modules.harness import resources, service, wake


def _age(now, when):
    return max(0, int((now - when).total_seconds())) if when else None


def _worker(target, now, seen):
    return {
        "target": target[:12] if target else None,
        "configured_here": target == settings.temporal_target,
        "worker_age_seconds": _age(now, seen),
        "worker_ready": bool(seen and seen > now - TEMPORAL_HEARTBEAT_TTL),
    }


def overview(db, *, now=None):
    """Only active runs and the signal outbox participate, never task histories."""
    now = now or datetime.now(UTC)
    # Read active rows from ix_production_run_status. A canceled run may still
    # have a closing wake. Look up just those keys, even when the planner has
    # stale outbox statistics and would otherwise join all historical runs.
    fields = Run.id, Run.orchestrator, Run.temporal_target, Run.status
    active = select(*fields).where(Run.status.in_(service.ACTIVE))
    closing = (
        select(*fields)
        .where(Run.id == Wake.run_id, Run.status.not_in(service.ACTIVE))
        .correlate(Wake)
        .limit(1)
        .lateral()
    )
    candidates = active.union_all(
        select(closing).select_from(Wake).join(closing, true())
    ).subquery()
    cols = candidates.c
    temporal = cols.orchestrator == "temporal"
    missing = and_(temporal, Wake.run_id.is_(None))
    misrouted = Wake.target != cols.temporal_target
    query = (
        select(
            cols.orchestrator,
            cols.temporal_target,
            cols.status,
            func.count().label("runs"),
            func.count(Wake.run_id).label("wakes"),
            func.count().filter(missing).label("missing"),
            func.count().filter(misrouted).label("misrouted"),
            func.count().filter(Wake.last_error.is_not(None)).label("retrying"),
            func.count().filter(Wake.due_at <= now).label("due"),
            func.min(Wake.due_at).filter(Wake.due_at <= now).label("oldest"),
        )
        .outerjoin(Wake, Wake.run_id == cols.id)
        .group_by(cols.orchestrator, cols.temporal_target, cols.status)
    )
    rows = db.execute(query).all()
    destinations = {settings.temporal_target} | {
        row.temporal_target for row in rows if row.orchestrator == "temporal"
    }
    seen = dict(
        db.execute(
            select(Worker.target, Worker.seen_at).where(Worker.target.in_(destinations))
        ).all()
    )
    result = {}
    for target in sorted(destinations, key=lambda t: t or ""):
        result[target] = dict(
            **_worker(target, now, seen.get(target)),
            active={},
            closing=0,
            wakes=0,
            missing=0,
            misrouted=0,
            retrying=0,
            due=0,
            oldest_due_seconds=0,
        )
    local = {}
    for row in rows:
        if row.orchestrator == "local":
            local[row.status] = row.runs
            continue
        counts = result[row.temporal_target]
        if row.status in service.TERMINAL:
            counts["closing"] += row.runs
        else:
            counts["active"][row.status] = row.runs
        for key in ("wakes", "missing", "misrouted", "retrying", "due"):
            counts[key] += getattr(row, key)
        counts["oldest_due_seconds"] = max(
            counts["oldest_due_seconds"], _age(now, row.oldest) or 0
        )
    # Bounded list for follow-up inspection. Never load goals, payloads, errors or tokens.
    issue = case(
        (missing, "missing"),
        (misrouted, "misrouted"),
        (Wake.last_error.is_not(None), "retrying"),
        (Wake.due_at <= now - TEMPORAL_HEARTBEAT_TTL, "overdue"),
    )
    samples = db.execute(
        select(cols.id, issue.label("issue"))
        .outerjoin(Wake, Wake.run_id == cols.id)
        .where(temporal, issue.is_not(None))
        .order_by(Wake.due_at.asc().nulls_first(), cols.id)
        .limit(20)
    )
    return {
        "new_run_scheduler": settings.production_orchestrator,
        "local_active": local,
        "temporal": list(result.values()),
        "check_signals": [{"run_id": str(r.id), "issue": r.issue} for r in samples],
    }


def _require(db, run_id, *, lock=False):
    query = select(
        Run.id, Run.status, Run.orchestrator, Run.temporal_target,
        Run.created_by, Run.project_id, Run.model_provider,
        Run.policy["max_parallel"].label("max_parallel"),
    ).where(Run.id == run_id)
    run = db.execute(query.with_for_update() if lock else query).one_or_none()
    if not run:
        raise ValueError("Unknown production run")
    return run


def describe(db, run_id, *, now=None):
    now = now or datetime.now(UTC)
    run = _require(db, run_id)
    result = {"run_id": str(run.id), "status": run.status, "orchestrator": run.orchestrator}
    result["max_parallel"] = run.max_parallel
    result["action_limits_here"] = resources.shared_capacity(db, run)
    if run.orchestrator == "temporal":
        signal = db.execute(
            select(
                Worker.seen_at, Wake.target, Wake.due_at, Wake.attempts,
                Wake.last_error.is_not(None).label("failed"),
            )
            .select_from(Run)
            .outerjoin(Worker, Worker.target == Run.temporal_target)
            .outerjoin(Wake, Wake.run_id == Run.id)
            .where(Run.id == run.id)
        ).one()
        result.update(_worker(run.temporal_target, now, signal.seen_at))
        result["wake"] = (
            {
                "target_matches": signal.target == run.temporal_target,
                "due_at": signal.due_at.isoformat(),
                "attempts": signal.attempts,
                "retrying": signal.failed,
            }
            if signal.due_at else None
        )
    expired = and_(
        Task.status == "running", or_(Task.lease_expires_at.is_(None), Task.lease_expires_at <= now)
    )
    tasks = db.execute(
        select(Task.status, func.count().label("total"), func.count().filter(expired).label("lost"))
        .where(Task.run_id == run.id)
        .group_by(Task.status)
    ).all()
    result["tasks"] = {r.status: r.total for r in tasks}
    result["expired_leases"] = sum(r.lost for r in tasks)
    # Match the existing ix_job_harness_run expression for a single indexed lookup.
    origin = Job.input_snapshot.op("#>>")(literal_column("'{harness_origin,run_id}'"))
    deliveries = db.execute(
        select(
            Job.status,
            Delivery.state,
            func.count().label("total"),
            func.count().filter(Delivery.last_error == "ReceiptPaused").label("manual"),
        )
        .outerjoin(Delivery, Job.id == Delivery.job_id)
        .where(origin == str(run.id))
        .group_by(Job.status, Delivery.state)
        .order_by(Job.status, Delivery.state)
    )
    result["media"] = [dict(r) for r in deliveries.mappings()]
    return result


def require_temporal(db, run_id, *, lock=False):
    run = _require(db, run_id, lock=lock)
    if run.orchestrator != "temporal" or run.temporal_target != settings.temporal_target:
        raise ValueError("Run does not belong to this Temporal destination")
    return run


def redrive(db, run_id, *, apply=False):
    """Restore one inspection signal. Never mutate a run, task, job or payment."""
    return redrive_many(db, [run_id], apply=apply)[0]


def redrive_many(db, run_ids, *, apply=False):
    """Inspect an explicit list only. Validate the whole batch before writing any wake."""
    if not 1 <= len(run_ids) <= 128:
        raise ValueError("Choose 1 to 128 run IDs per batch")
    ids = list(dict.fromkeys(run_ids))
    # Lock in a consistent order even if two operators provide overlapping
    # lists in different orders. Each batch issues one SELECT and one upsert.
    query = (
        select(Run.id, Run.orchestrator, Run.temporal_target, Run.status)
        .where(Run.id.in_(ids))
        .order_by(Run.id)
    )
    rows = db.execute(query.with_for_update() if apply else query).all()
    if len(rows) != len(ids):
        raise ValueError("Unknown production run")
    target = settings.temporal_target
    if any(r.orchestrator != "temporal" or r.temporal_target != target for r in rows):
        raise ValueError("Run does not belong to this Temporal destination")
    if any(r.status not in service.ACTIVE for r in rows):
        raise ValueError("Terminal or inactive run cannot be resumed by an inspection signal")
    if apply:
        wake.enqueue_many(db, rows)
    by_id = {r.id: r.status for r in rows}
    return [
        {"run_id": str(rid), "status": by_id[rid], "signal": "queued" if apply else "dry_run"}
        for rid in ids
    ]
