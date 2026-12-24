"""Merchant operations and account checks. Only verified order evidence may grant value."""

import logging
import uuid
from datetime import timedelta

from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.orm import Session

from app.core import audit
from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.models.billing import (
    BillingFinding,
    BillingOrder,
    BillingProvider,
    BillingRecovery,
    BillingRefund,
    BillingStatement,
    CreditAccount,
    CreditEntry,
    MembershipAllocation,
    MembershipTerm,
)
from app.modules.billing import orders, statements
from app.modules.billing.providers import PaymentEvidence, ReviewNotice

logger = logging.getLogger(__name__)
APPROVAL_SLA = timedelta(days=1)
REFUND_SLA = timedelta(hours=1)
FULFILLMENT_SLA = timedelta(minutes=5)


def payment_alert(db, provider_id, evidence: PaymentEvidence):
    """Only called with authenticated provider evidence after a confirmation failed."""
    try:
        order_id = uuid.UUID(evidence.order_id)
    except (ValueError, TypeError, AttributeError):
        order_id = None
    order = db.get(BillingOrder, order_id) if order_id else None
    if order and order.provider_id != provider_id:
        order = None
    if (
        order
        and order.status in {"paid", "completed"}
        and order.payment_id == evidence.payment_id
        and order.amount_minor == evidence.amount_minor
        and order.currency == evidence.currency
        and evidence.provider_order_id in {None, order.provider_order_id}
    ):
        # The receipt committed. Fulfillment is handled by the recovery lane.
        return
    statements.record_findings(
        db,
        [
            dict(
                source="webhook",
                day=orders.now().date(),
                code="payment_mismatch" if order else "unknown_payment",
                provider_id=provider_id,
                order_id=order.id if order else None,
                reference=str(evidence.payment_id or evidence.order_id)[:200],
                currency=evidence.currency or (order.currency if order else None),
                expected_minor=order.amount_minor
                if order and order.currency == evidence.currency
                else None,
                actual_minor=evidence.amount_minor,
            )
        ],
    )


def process_notice(db, provider_id, notice: ReviewNotice):
    """External refunds and disputes go to review; never trust webhook metadata as a debit."""
    order = db.scalar(
        select(BillingOrder)
        .where(
            BillingOrder.provider_id == provider_id, BillingOrder.payment_id == notice.payment_id
        )
        .with_for_update()
    )
    code = "external_refund" if notice.kind == "refund" else "dispute_" + notice.kind
    if order and notice.kind == "refund":
        try:
            refund_id = uuid.UUID(notice.refund_id) if isinstance(notice.refund_id, str) else None
        except ValueError:
            refund_id = None
        refund = db.scalar(
            select(BillingRefund)
            .where(
                BillingRefund.order_id == order.id,
                or_(
                    BillingRefund.id == refund_id,
                    BillingRefund.provider_refund_id == notice.reference,
                ),
            )
            .with_for_update()
        )
        if (
            refund
            and refund.status in {"pending", "succeeded", "failed"}
            and refund.amount_minor == notice.amount_minor
            and order.currency == notice.currency
            and refund.attempted_at is not None
            and (refund_id is None or refund_id == refund.id)
            and refund.provider_refund_id in {None, notice.reference}
        ):
            if refund.status == "pending":
                refund.next_check_at = orders.now()
                return
            if notice.state not in {"failed", "canceled", "succeeded"} or (
                (notice.state == "succeeded") == (refund.status == "succeeded")
            ):
                return
        if refund:
            code = "refund_mismatch"
    statements.record_findings(
        db,
        [
            dict(
                source="webhook",
                day=orders.now().date(),
                code=code,
                provider_id=provider_id,
                order_id=order.id if order else None,
                reference=notice.reference,
                actual_minor=notice.amount_minor,
                currency=notice.currency,
            )
        ],
    )


def check_ledger(db: Session, day, *, full: bool = False):
    """One read per invariant. Only discrepant rows leave Postgres."""
    start, end = statements.window(day)
    findings = []
    # Audit all balances at bootstrap and monthly. Normal runs use just the accounts
    # changed on either side that day, still comparing their entire lifetime ledger.
    entry = CreditEntry
    account = CreditAccount
    candidates = (
        select(account.user_id)
        .where(account.updated_at >= start, account.updated_at < end)
        .union(select(entry.user_id).where(entry.created_at >= start, entry.created_at < end))
        .cte("changed_accounts")
    )
    balances = (
        select(
            entry.user_id,
            func.sum(entry.available_delta).label("available"),
            func.sum(entry.reserved_delta).label("reserved"),
            func.sum(entry.grant_available_delta).label("grants"),
            func.sum(entry.grant_reserved_delta).label("held_grants"),
        )
        .where(True if full else entry.user_id.in_(select(candidates.c.user_id)))
        .group_by(entry.user_id)
        .subquery()
    )
    for user_id in db.scalars(
        select(account.user_id)
        .outerjoin(balances, account.user_id == balances.c.user_id)
        .where(
            True if full else account.user_id.in_(select(candidates.c.user_id)),
            or_(
                account.available != func.coalesce(balances.c.available, 0),
                account.reserved != func.coalesce(balances.c.reserved, 0),
                account.grant_available != func.coalesce(balances.c.grants, 0),
                account.grant_reserved != func.coalesce(balances.c.held_grants, 0),
            ),
        )
    ):
        findings.append(dict(source="ledger", day=day, code="wallet_mismatch", user_id=user_id))
    order = BillingOrder
    term = MembershipTerm
    touched = or_(
        and_(order.paid_at >= start, order.paid_at < end),
        and_(order.completed_at >= start, order.completed_at < end),
    )
    for row in db.execute(
        select(order.id, order.user_id, order.provider_id)
        .outerjoin(entry, and_(entry.kind == "purchase", entry.reference_id == order.id))
        .outerjoin(term, term.order_id == order.id)
        .where(
            True if full else touched,
            order.status == "completed",
            or_(
                and_(
                    order.pack_id.is_not(None),
                    or_(
                        entry.id.is_(None),
                        entry.user_id != order.user_id,
                        entry.available_delta != order.credits,
                        entry.reserved_delta != 0,
                        term.order_id.is_not(None),
                    ),
                ),
                and_(
                    order.plan_id.is_not(None),
                    or_(
                        term.order_id.is_(None),
                        term.user_id != order.user_id,
                        term.plan_id != order.plan_id,
                        term.credits != order.credits,
                        entry.id.is_not(None),
                    ),
                ),
            ),
        )
    ):
        findings.append(
            dict(
                source="ledger",
                day=day,
                code="fulfillment_mismatch",
                order_id=row.id,
                user_id=row.user_id,
                provider_id=row.provider_id,
            )
        )
    # Membership-only generation never hits the permanent wallet. Reconstruct the
    # term from the original grant, in-flight allocations, and settled usage.
    part = MembershipAllocation
    changed_terms = (
        select(term.order_id)
        .where(term.updated_at >= start, term.updated_at < end)
        .union(select(part.order_id).where(part.updated_at >= start, part.updated_at < end))
        .cte("changed_terms")
    )
    usage = (
        select(
            part.order_id,
            func.sum(part.units).filter(part.settled_units.is_(None)).label("held"),
            func.sum(part.settled_units).label("spent"),
        )
        .where(True if full else part.order_id.in_(select(changed_terms.c.order_id)))
        .group_by(part.order_id)
        .subquery()
    )
    for row in db.execute(
        select(term.order_id, term.user_id, order.provider_id)
        .join(order, order.id == term.order_id)
        .outerjoin(usage, usage.c.order_id == term.order_id)
        .where(
            True if full else term.order_id.in_(select(changed_terms.c.order_id)),
            or_(
                term.reserved != func.coalesce(usage.c.held, 0),
                term.available + term.reserved + func.coalesce(usage.c.spent, 0)
                != case((term.status == "refunded", 0), else_=term.credits),
                (term.status == "refunded") != (order.refunded_minor == order.amount_minor),
                and_(term.status == "refund_pending", term.available != term.credits),
            ),
        )
    ):
        findings.append(
            dict(
                source="ledger",
                day=day,
                code="member_balance_mismatch",
                order_id=row.order_id,
                user_id=row.user_id,
                provider_id=row.provider_id,
            )
        )
    refund = BillingRefund
    touched_orders = (
        select(order.id)
        .where(touched)
        .union(select(refund.order_id).where(refund.resolved_at >= start, refund.resolved_at < end))
        .cte("touched_orders")
    )
    refunded = (
        select(
            refund.order_id,
            func.sum(refund.amount_minor).label("money"),
            func.sum(refund.credits).label("credits"),
        )
        .where(
            refund.status == "succeeded",
            True if full else refund.order_id.in_(select(touched_orders.c.id)),
        )
        .group_by(refund.order_id)
        .subquery()
    )
    for row in db.execute(
        select(order.id, order.user_id, order.provider_id)
        .outerjoin(refunded, refunded.c.order_id == order.id)
        .where(
            True if full else order.id.in_(select(touched_orders.c.id)),
            or_(
                order.refunded_minor != func.coalesce(refunded.c.money, 0),
                order.refunded_credits != func.coalesce(refunded.c.credits, 0),
            ),
        )
    ):
        findings.append(
            dict(
                source="ledger",
                day=day,
                code="refund_mismatch",
                order_id=row.id,
                user_id=row.user_id,
                provider_id=row.provider_id,
            )
        )
    statements.record_findings(db, findings)
    return len(findings)


def configure_sync(db, provider_id, enabled, actor):
    provider = db.scalar(
        select(BillingProvider).where(BillingProvider.id == provider_id).with_for_update()
    )
    if provider is None:
        raise NotFound(msg("billing.paymentChannelDoesNotExist"))
    if provider.kind != "stripe":
        raise CapabilityUnsupported(msg("billing.statementByFile"))
    if bool(provider.statement_from) != enabled:
        provider.statement_from = orders.now().date() - timedelta(days=1) if enabled else None
        provider.statement_retry_at = None
        audit.record(
            db,
            action="billing.statement_sync",
            user_id=actor,
            target_type="billing_provider",
            target_id=provider.id,
            detail={"enabled": enabled},
        )
    return {"enabled": enabled}


def _sync_next(sessions, moment):
    # Process one day for one opted-in account per cycle. Requests never hold a connection.
    with sessions() as db:
        provider = db.scalar(
            select(BillingProvider)
            .where(
                BillingProvider.kind == "stripe",
                BillingProvider.statement_from < moment.date(),
                or_(
                    BillingProvider.statement_retry_at.is_(None),
                    BillingProvider.statement_retry_at <= moment,
                ),
            )
            .order_by(BillingProvider.statement_from, BillingProvider.id)
            .limit(1)
            .with_for_update(skip_locked=True)
        )
        if not provider:
            return
        provider_id, day, currency = provider.id, provider.statement_from, provider.currency
        if db.scalar(
            select(BillingStatement.id).where(
                BillingStatement.provider_id == provider_id,
                BillingStatement.day == day,
                BillingStatement.source == "upload",
            )
        ):
            statements._sync_complete(db, provider, day)
            db.commit()
            return
        # Recheck the token after the network request, including when the operator disables sync.
        lease = provider.statement_retry_at = moment + timedelta(minutes=30)
        db.flush()
        db.expunge(provider)
        db.commit()
    current = (
        select(BillingProvider.id)
        .where(
            BillingProvider.id == provider_id,
            BillingProvider.statement_from == day,
            BillingProvider.statement_retry_at == lease,
        )
        .with_for_update()
    )
    try:
        rows = orders.provider_for(provider).daily_movements(day, currency)
        with sessions() as db:
            if db.scalar(current):
                statements.reconcile(db, provider_id, day, rows, source="stripe")
                db.commit()
    except Exception:
        with sessions() as db:
            if not db.scalar(current):
                # An operator disabled sync or supplied this day's statement in the meantime.
                return
            statements.record_findings(
                db,
                [
                    dict(
                        source="sync",
                        code="statement_unavailable",
                        provider_id=provider_id,
                        day=day,
                    )
                ],
            )
            db.commit()
        raise


def run_daily(sessions, moment):
    """Independent of checkout polling. Advance the cursor in the audit transaction."""
    with sessions() as db:
        state = db.get(BillingRecovery, 1)
        if not state:
            return
        day = (
            (state.audited_through + timedelta(days=1))
            if state.audited_through
            else moment.date() - timedelta(days=1)
        )
        if day < moment.date() and db.scalar(
            select(
                func.pg_try_advisory_xact_lock(
                    func.hashtext("billing:credits:daily"), func.hashtext(func.current_schema())
                )
            )
        ):
            # A second worker can have finished just before this lock was acquired.
            cursor = db.scalar(
                select(BillingRecovery.audited_through).where(BillingRecovery.id == 1)
            )
            if cursor == state.audited_through:
                check_ledger(db, day, full=cursor is None or day.day == 1)
                state.audited_through = day
                db.commit()
    _sync_next(sessions, moment)


def attention(moment):
    refund = BillingRefund
    return or_(
        and_(refund.status == "requested", refund.created_at <= moment - APPROVAL_SLA),
        and_(
            refund.status == "pending",
            or_(
                refund.submitted_at <= moment - REFUND_SLA,
                refund.check_issue.in_(("manual_review", "refund_mismatch", "recovery_failed")),
            ),
        ),
    )


def order_attention(moment):
    return or_(
        and_(BillingOrder.status == "paid", BillingOrder.paid_at <= moment - FULFILLMENT_SLA),
        BillingOrder.check_issue.in_(
            ("final_check_unconfirmed", "payment_mismatch", "recovery_failed")
        ),
    )


def operations(db, moment=None):
    from app.modules.billing.worker import STALE

    moment = moment or orders.now()
    state = db.get(BillingRecovery, 1)
    counts = (
        db.execute(
            select(
                select(func.count())
                .select_from(BillingFinding)
                .where(BillingFinding.resolved_at.is_(None))
                .scalar_subquery()
                .label("findings"),
                select(func.count())
                .select_from(BillingOrder)
                .where(order_attention(moment))
                .scalar_subquery()
                .label("orders"),
                select(func.count())
                .select_from(BillingRefund)
                .where(attention(moment))
                .scalar_subquery()
                .label("overdue"),
                select(func.count())
                .select_from(BillingRefund)
                .where(BillingRefund.status == "requested")
                .scalar_subquery()
                .label("requests"),
            )
        )
        .mappings()
        .one()
    )
    return {
        "attention": dict(counts),
        "recovery": {
            "healthy": bool(state and state.heartbeat_at and state.heartbeat_at > moment - STALE),
            "heartbeat_at": state.heartbeat_at if state else None,
            "finished_at": state.finished_at if state else None,
            "checked": state.checked if state else 0,
            "errors": state.errors if state else 0,
            "audited_through": state.audited_through if state else None,
        },
    }


def dashboard(db, day):
    moment = orders.now()
    if day > moment.date():
        raise CapabilityUnsupported(msg("billing.noFutureStatement"))
    start, end = statements.window(day)
    providers = db.execute(
        select(
            BillingProvider.id,
            BillingProvider.name,
            BillingProvider.kind,
            BillingProvider.currency,
            BillingProvider.statement_from,
            BillingProvider.statement_retry_at,
            BillingProvider.active,
        ).order_by(BillingProvider.active.desc(), BillingProvider.name, BillingProvider.id)
    )
    totals = {
        row.id: dict(
            **row._mapping,
            paid_minor=0,
            refunded_minor=0,
            payment_count=0,
            refund_count=0,
            statement=None,
        )
        for row in providers
    }
    for ident, count, amount in db.execute(
        select(BillingOrder.provider_id, func.count(), func.sum(BillingOrder.amount_minor))
        .where(
            BillingOrder.paid_at >= start,
            BillingOrder.paid_at < end,
            BillingOrder.status.in_(("paid", "completed")),
        )
        .group_by(BillingOrder.provider_id)
    ):
        totals[ident].update(payment_count=count, paid_minor=int(amount))
    for ident, count, amount in db.execute(
        select(BillingOrder.provider_id, func.count(), func.sum(BillingRefund.amount_minor))
        .join(BillingRefund, BillingRefund.order_id == BillingOrder.id)
        .where(
            BillingRefund.resolved_at >= start,
            BillingRefund.resolved_at < end,
            BillingRefund.status == "succeeded",
        )
        .group_by(BillingOrder.provider_id)
    ):
        totals[ident].update(refund_count=count, refunded_minor=int(amount))
    for row in db.scalars(select(BillingStatement).where(BillingStatement.day == day)):
        totals[row.provider_id]["statement"] = statements.statement_view(row)
    credits = (
        db.execute(
            select(
                func.sum(CreditAccount.available - CreditAccount.grant_available).label(
                    "permanent"
                ),
                func.sum(CreditAccount.grant_available).label("gift"),
                (
                    func.coalesce(func.sum(CreditAccount.reserved), 0)
                    + select(
                        func.coalesce(
                            func.sum(
                                MembershipTerm.reserved
                                + case(
                                    (
                                        MembershipTerm.status == "refund_pending",
                                        MembershipTerm.available,
                                    ),
                                    else_=0,
                                )
                            ),
                            0,
                        )
                    ).scalar_subquery()
                ).label("held"),
                select(func.sum(MembershipTerm.available))
                .where(
                    MembershipTerm.status == "granted",
                    MembershipTerm.starts_at <= moment,
                    MembershipTerm.expires_at > moment,
                )
                .scalar_subquery()
                .label("membership"),
            )
        )
        .mappings()
        .one()
    )
    return {
        "day": day,
        "channels": list(totals.values()),
        **operations(db, moment),
        "credits": {key: int(value or 0) for key, value in credits.items()},
    }


def finding_view(item):
    return {
        key: getattr(item, key)
        for key in (
            "id",
            "day",
            "source",
            "code",
            "provider_id",
            "user_id",
            "order_id",
            "reference",
            "currency",
            "expected_minor",
            "actual_minor",
            "created_at",
            "resolved_at",
            "resolution",
            "resolved_by",
        )
    }


def findings(db, *, resolved, offset, limit):
    rows = db.scalars(
        select(BillingFinding)
        .where(
            BillingFinding.resolved_at.is_not(None)
            if resolved
            else BillingFinding.resolved_at.is_(None)
        )
        .order_by(BillingFinding.created_at.desc(), BillingFinding.id.desc())
        .limit(limit)
        .offset(offset)
    )
    return [finding_view(item) for item in rows]


def resolve(db: Session, ident, actor, reason):
    row = db.scalar(select(BillingFinding).where(BillingFinding.id == ident).with_for_update())
    if not row:
        raise NotFound(msg("billing.findingNotFound"))
    if row.resolved_at:
        if row.resolution != reason or row.resolved_by != actor:
            raise Conflict(msg("billing.findingAlreadyResolved"))
        return finding_view(row)
    row.resolution, row.resolved_by, row.resolved_at = reason, actor, orders.now()
    audit.record(
        db,
        action="billing.finding_resolved",
        user_id=actor,
        target_type="billing_finding",
        target_id=row.id,
        detail={"code": row.code, "reason": reason},
    )
    return finding_view(row)
