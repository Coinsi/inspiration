"""Operational signals from the existing scheduler, durable receipts and wallet."""

import hashlib
import uuid
from datetime import UTC, date, datetime, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import (
    Date,
    DateTime,
    String,
    case,
    cast,
    func,
    literal,
    literal_column,
    select,
    union_all,
)

from app.core.config import settings
from app.core.database import get_db
from app.core.errors import Conflict, Forbidden
from app.core.localization import msg
from app.core.platform_permissions import (
    can_view_finance,
    financial_reader,
    operations_member,
    platform_admin,
    role,
    super_admin,
)
from app.core.temporal_probe import TEMPORAL_HEARTBEAT_TTL
from app.models.billing import BillingOrder as Order
from app.models.billing import CreditReservation as Hold
from app.models.engineering import EngineeringDelivery as Delivery
from app.models.generation import GenerationJob as Job
from app.models.harness import (
    ProductionRun as Run,
)
from app.models.harness import (
    ProductionWake as Wake,
)
from app.models.harness import (
    ProductionWorker as Worker,
)
from app.models.identity import AuditLog, User
from app.models.operations import AdminCase
from app.models.operations import OperatingExpense as Expense
from app.modules.admin import cases, tasks

router = APIRouter(prefix="/operations")
DB = Depends(get_db, scope="function")
OPS = Depends(operations_member)
ADMIN = Depends(platform_admin)
FINANCE = Depends(financial_reader)
SUPER = Depends(super_admin)
ZONE = timezone(timedelta(hours=8))
ACTIVE_JOBS = ("pending", "submitted", "running")
ACTIVE_RUNS = ("queued", "running")


def period(days):
    until = datetime.now(UTC)
    start = until.astimezone(ZONE).replace(hour=0, minute=0, second=0, microsecond=0)
    return start - timedelta(days=days - 1), until


def day_of(timestamp):
    return cast(func.timezone("Asia/Shanghai", timestamp), Date)


def _count(model, *terms):
    return select(func.count()).select_from(model).where(*terms).scalar_subquery()


@router.get("/pulse")
def pulse(db=DB, actor: User = OPS):
    """One light snapshot, never an upstream probe or a scan of historical event payloads."""
    now = datetime.now(UTC)
    cutoff = now - timedelta(minutes=tasks.STALE_MINUTES)
    due = (Delivery.state.in_(("pending", "awaiting_poll")), Delivery.next_attempt_at <= now)
    fields = [
        _count(AdminCase, *cases.visibility(actor), AdminCase.status != "resolved").label("cases"),
        _count(Job, Job.status.in_(ACTIVE_JOBS)).label("active_jobs"),
        _count(Job, Job.status.in_(ACTIVE_JOBS), Job.updated_at <= cutoff).label("stale_jobs"),
        _count(Run, Run.status.in_(ACTIVE_RUNS)).label("active_runs"),
        _count(Run, Run.status.in_(ACTIVE_RUNS), Run.updated_at <= cutoff).label("stale_runs"),
        _count(Job, tasks.uncertain_job()).label("uncertain_jobs"),
        _count(Run, tasks.uncertain_run()).label("uncertain_runs"),
        _count(Job, Job.status == "failed", Job.created_at >= now - timedelta(days=1)).label(
            "failed_day"
        ),
        _count(Delivery, *due).label("deliveries_due"),
        select(func.min(Delivery.next_attempt_at))
        .where(*due)
        .scalar_subquery()
        .label("oldest_due"),
        _count(Delivery, Delivery.lease_expires_at <= now).label("expired_leases"),
    ]
    temporal = settings.production_orchestrator == "temporal"
    if temporal:
        target = settings.temporal_target
        fields += [
            select(Worker.seen_at)
            .where(Worker.target == target)
            .scalar_subquery()
            .label("heartbeat"),
            _count(Wake, Wake.target == target, Wake.due_at <= now).label("wake_due"),
            _count(Wake, Wake.target == target, Wake.last_error.is_not(None)).label("wake_errors"),
            select(func.min(Wake.due_at))
            .where(Wake.target == target, Wake.due_at <= now)
            .scalar_subquery()
            .label("oldest_wake"),
        ]
    if can_view_finance(actor):
        fields.append(
            select(func.count())
            .select_from(Hold)
            .join(Job, Job.id == Hold.job_id)
            .where(Hold.status == "reserved", Job.status.in_(("failed", "canceled")))
            .scalar_subquery()
            .label("pending_holds")
        )
    out = dict(db.execute(select(*fields)).mappings().one())
    return {
        **out,
        "as_of": now,
        "stale_minutes": tasks.STALE_MINUTES,
        "temporal": temporal,
        "heartbeat_ok": bool(
            out.get("heartbeat") and out["heartbeat"] > now - TEMPORAL_HEARTBEAT_TTL
        )
        if temporal
        else None,
    }


def _channel_rows(since, until, request_type, *, validate_timestamp):
    state = Job.routing_state
    # Attribute the outcome to the final route. A repeated poll is not another dispatch.
    first = func.jsonb_path_query_first(
        state,
        literal_column("""'$.attempts[*] ? (@.phase == "dispatching").provider_name'::jsonpath"""),
    ).op("#>>", return_type=String)(literal_column("'{}'"))
    terminal = Job.status.in_(("succeeded", "failed"))
    elapsed = func.greatest(0, func.extract("epoch", Job.updated_at - Job.created_at))
    count = func.count
    failure = Job.status == "failed"
    dimensions = (
        func.coalesce(state["model_name"].astext, Job.provider).label("model"),
        state["channel_name"].astext.label("channel"),
        Job.request_type,
    )
    switched = first != state["provider_name"].astext
    queue = literal(None)
    if validate_timestamp:
        first_at = func.jsonb_path_query_first(
            state, literal_column("""'$.attempts[*] ? (@.phase == "dispatching").at'::jsonpath""")
        ).op("#>>", return_type=String)(literal_column("'{}'"))
        valid = first_at.op("~")("^[0-9]{4}-[0-9]{2}-[0-9]{2}T") & func.pg_input_is_valid(
            first_at, literal_column("'timestamp with time zone'")
        )
        # Ignore old rows with no reliable dispatch time instead of treating them as zero.
        dispatch = case((valid, cast(first_at, DateTime(timezone=True))))
        queue = func.avg(func.extract("epoch", dispatch - Job.created_at)).filter(
            dispatch >= Job.created_at
        )
    query = (
        select(
            *dimensions,
            count().label("total"),
            count().filter(Job.status == "succeeded").label("success"),
            count().filter(failure).label("failed"),
            count().filter(Job.status == "canceled").label("canceled"),
            count().filter(tasks.uncertain_job()).label("uncertain"),
            count().filter(switched).label("switched"),
            count().filter(switched, Job.status == "succeeded").label("switched_success"),
            count().filter(failure, Job.error.op("~*")("timeout|timed out|超时")).label("timeouts"),
            count().filter(failure, Job.error.op("~*")("429|rate limit|限流")).label("limited"),
            queue.label("queue_seconds"),
            func.avg(elapsed).filter(terminal).label("avg_seconds"),
            func.percentile_cont(0.95).within_group(elapsed).filter(terminal).label("p95_seconds"),
            func.sum(Job.actual_cost).label("actual"),
            count().filter(Job.actual_cost.is_(None)).label("unknown"),
        )
        .where(Job.created_at >= since, Job.created_at < until)
        .group_by(*dimensions)
    )
    if request_type:
        query = query.where(Job.request_type == request_type)
    return query


@router.get("/channels")
def channels(
    days: int = Query(7, ge=1, le=31),
    request_type: str = Query("", pattern="^(image|audio|video)?$"),
    offset: int = Query(0, ge=0),
    limit: int = Query(25, ge=1, le=100),
    db=DB,
    actor: User = ADMIN,
):
    since, until = period(days)
    version = db.get_bind().dialect.server_version_info or ()
    stats = _channel_rows(
        since, until, request_type, validate_timestamp=version >= (16,)
    ).subquery()
    rows = (
        db.execute(
            select(stats)
            .order_by(
                stats.c.uncertain.desc(),
                stats.c.failed.desc(),
                stats.c.total.desc(),
                stats.c.model,
                stats.c.channel,
                stats.c.request_type,
            )
            .offset(offset)
            .limit(limit + 1)
        )
        .mappings()
        .all()
    )
    return {
        "since": since,
        "until": until,
        "more": len(rows) > limit,
        "items": [
            {
                **r,
                "model": tasks._diagnostic_label(r["model"]),
                "channel": tasks._diagnostic_label(r["channel"]),
                "unassigned": r["channel"] is None,
            }
            for r in rows[:limit]
        ],
    }


def _cohorts(db, since, until, finance):
    # A day is eligible for retention only once that entire calendar day has closed.
    today = until.astimezone(ZONE).date()
    activity = union_all(
        *(
            select(source.created_by.label("uid"), day_of(source.created_at).label("day")).where(
                source.created_at >= since, source.created_at < until
            )
            for source in (Run, Job)
        )
    ).subquery()
    users = (
        select(User.id, day_of(User.created_at).label("joined"))
        .where(User.created_at >= since, User.created_at < until)
        .subquery()
    )
    history = (
        select(
            users.c.id,
            users.c.joined,
            func.bool_or(activity.c.day == users.c.joined + 1).label("d1"),
            func.bool_or(activity.c.day == users.c.joined + 7).label("d7"),
            func.count(activity.c.day).label("created"),
        )
        .outerjoin(activity, activity.c.uid == users.c.id)
        .group_by(users.c.id, users.c.joined)
        .subquery()
    )
    counts = [
        func.count().label("new_users"),
        func.count().filter(history.c.created > 0).label("creators"),
        func.count().filter(history.c.joined + 1 < today).label("eligible_1"),
        func.count().filter(history.c.joined + 1 < today, history.c.d1).label("retained_1"),
        func.count().filter(history.c.joined + 7 < today).label("eligible_7"),
        func.count().filter(history.c.joined + 7 < today, history.c.d7).label("retained_7"),
    ]
    if finance:
        paid = select(Order.user_id).where(
            Order.paid_at >= since, Order.paid_at < until, Order.status.in_(("paid", "completed"))
        )
        counts.append(func.count().filter(history.c.id.in_(paid)).label("paying_new"))
    return dict(db.execute(select(*counts).select_from(history)).mappings().one())


@router.get("/trends")
def trends(
    days: int = Query(7, ge=1, le=90),
    db=DB,
    actor: User = OPS,
):
    if role(actor) == "support":
        raise Forbidden(msg("admin.scopeDenied"))
    since, until = period(days)
    daily = {}
    for i in range(days):
        day = since.date() + timedelta(days=i)
        daily[day] = {"date": day, "registered": 0, "runs": 0, "jobs": 0, "failed": 0, "success": 0}
    queries = []
    for model, metric in ((User, "registered"), (Run, "runs"), (Job, "jobs")):
        day = day_of(model.created_at)
        failed = func.count().filter(Job.status == "failed") if model is Job else literal(0)
        success = func.count().filter(Job.status == "succeeded") if model is Job else literal(0)
        queries.append(
            select(
                day.label("day"),
                literal(metric).label("metric"),
                func.count().label("value"),
                failed.label("failed"),
                success.label("success"),
            )
            .where(model.created_at >= since, model.created_at < until)
            .group_by(day)
        )
    for row in db.execute(union_all(*queries)):
        daily[row.day][row.metric] = row.value
        if row.metric == "jobs":
            daily[row.day].update(failed=row.failed, success=row.success)
    finance = can_view_finance(actor)
    out = {
        "since": since,
        "until": until,
        "daily": list(daily.values()),
        "cohort": _cohorts(db, since, until, finance),
    }
    if finance:
        paid = (
            select(
                Order.currency,
                func.count().label("orders"),
                func.count(func.distinct(Order.user_id)).label("payers"),
                func.sum(Order.amount_minor).label("gross"),
                func.sum(Order.refunded_minor).label("refunds"),
                func.sum(Order.amount_minor - Order.refunded_minor).label("net"),
            )
            .where(
                Order.paid_at >= since,
                Order.paid_at < until,
                Order.status.in_(("paid", "completed")),
            )
            .group_by(Order.currency)
            .order_by(Order.currency)
        )
        out["payments"] = [dict(r) for r in db.execute(paid).mappings()]
        expenses = (
            select(
                Expense.currency,
                Expense.category,
                func.sum(Expense.amount_minor).label("amount"),
                func.count().label("days"),
            )
            .where(Expense.day.between(since.date(), until.astimezone(ZONE).date()))
            .group_by(Expense.currency, Expense.category)
            .order_by(Expense.currency, Expense.category)
        )
        out["expenses"] = [dict(r) for r in db.execute(expenses).mappings()]
    return out


class ExpenseTotal(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    day: date
    currency: Literal["cny", "usd", "eur", "gbp", "hkd", "sgd", "jpy"]
    category: Literal["channels", "hosting", "fees", "other"]
    amount_minor: int = Field(ge=0, le=10**12, strict=True)
    revision: int = Field(ge=0)
    reason: str = Field(min_length=1, max_length=300)
    request_key: uuid.UUID


@router.get("/expenses")
def expense_list(day: date, db=DB, actor: User = FINANCE):
    return [
        dict(row)
        for row in db.execute(
            select(
                Expense.id,
                Expense.day,
                Expense.category,
                Expense.currency,
                Expense.amount_minor,
                Expense.revision,
                Expense.updated_at,
            )
            .where(Expense.day == day)
            .order_by(Expense.currency, Expense.category)
        ).mappings()
    ]


@router.post("/expenses")
def set_expense(data: ExpenseTotal, db=DB, actor: User = SUPER):
    if data.day > datetime.now(ZONE).date():
        raise Conflict(msg("admin.expenseDay"))
    request = uuid.uuid5(actor.id, "expense/" + str(data.request_key))
    fingerprint = hashlib.sha256(data.model_dump_json().encode()).hexdigest()
    db.execute(select(func.pg_advisory_xact_lock(int.from_bytes(request.bytes[:8], signed=True))))
    prior = db.get(AuditLog, request)
    if prior:
        if prior.action != "admin.expense.set" or prior.detail.get("hash") != fingerprint:
            raise Conflict(
                msg("harness.theSameRequestIdentifierCannotBeUsedForDifferentOperations")
            )
        return {"id": prior.target_id, "revision": prior.detail["revision"]}
    ident = uuid.uuid5(uuid.NAMESPACE_URL, f"expense/{data.day}/{data.category}/{data.currency}")
    db.execute(select(func.pg_advisory_xact_lock(int.from_bytes(ident.bytes[:8], signed=True))))
    row = db.get(Expense, ident, with_for_update=True)
    if (row.revision if row else 0) != data.revision:
        raise Conflict(msg("admin.expenseStale"))
    before = row.amount_minor if row else None
    if not row:
        row = Expense(id=ident, day=data.day, currency=data.currency, category=data.category)
        db.add(row)
    row.amount_minor, row.revision = data.amount_minor, data.revision + 1
    db.add(
        AuditLog(
            id=request,
            user_id=actor.id,
            action="admin.expense.set",
            target_type="expense",
            target_id=row.id,
            detail={
                "reason": data.reason,
                "hash": fingerprint,
                "revision": row.revision,
                "before": before,
                "after": row.amount_minor,
                "currency": row.currency,
                "category": row.category,
                "day": str(row.day),
            },
        )
    )
    return {"id": row.id, "revision": row.revision}
