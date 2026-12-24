"""Refund lifecycle. Money is returned by the original payment provider."""

import logging
import uuid
from datetime import timedelta
from typing import Literal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core import audit
from app.core.errors import CapabilityUnsupported, Conflict, NotFound, ProviderError
from app.core.localization import msg
from app.models.billing import BillingOrder, BillingProvider, BillingRefund
from app.modules.billing import memberships, orders, wallet
from app.modules.billing.providers import RefundEvidence

logger = logging.getLogger(__name__)


def _pair(db: Session, refund_id: uuid.UUID) -> tuple[BillingOrder, BillingRefund]:
    order_id = db.scalar(select(BillingRefund.order_id).where(BillingRefund.id == refund_id))
    if order_id is None:
        raise NotFound(msg('billing.refundRecordDoesNotExist'))
    order = orders.find_order(db, order_id, lock=True)
    refund = db.scalars(
        select(BillingRefund)
        .where(BillingRefund.id == refund_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    ).one()
    return order, refund


def _audit(db: Session, action: str, order: BillingOrder, refund: BillingRefund, actor=None):
    audit.record(
        db,
        action=action,
        user_id=actor or order.user_id,
        target_type="billing_order",
        target_id=order.id,
        detail={"refund_id": str(refund.id), "amount_minor": refund.amount_minor},
    )


def make_request(
    db: Session,
    order_id: uuid.UUID,
    actor: uuid.UUID,
    reason: str,
    *,
    amount_minor: int | None = None,
    idempotency_key: uuid.UUID | None = None,
    admin: bool = False,
) -> BillingRefund:
    order = orders.find_order(db, order_id, user_id=None if admin else actor, lock=True)
    if idempotency_key is not None:
        existing = db.scalar(
            select(BillingRefund).where(
                BillingRefund.order_id == order_id,
                BillingRefund.idempotency_key == idempotency_key,
            )
        )
        if existing:
            if (existing.requested_by != actor or existing.reason != reason
                    or (amount_minor is not None and existing.amount_minor != amount_minor)):
                raise Conflict(msg('billing.duplicateRequestDoesNotMatchTheOriginalRefundContent'))
            return existing
    active = db.scalar(
        select(BillingRefund)
        .where(
            BillingRefund.order_id == order_id,
            BillingRefund.status.in_(("requested", "pending")),
        )
        .limit(1)
    )
    if active is not None:
        if not admin:
            return active
        raise Conflict(msg('billing.thisOrderHasPendingRefunds'))
    provider = db.get(BillingProvider, order.provider_id)
    remaining = order.amount_minor - order.refunded_minor
    if order.status != "completed" or not order.payment_id or remaining <= 0:
        raise CapabilityUnsupported(msg('billing.thisOrderCannotBeRefundedAtThisTime'))
    if not provider.allow_refunds:
        raise CapabilityUnsupported(msg('billing.thisChannelDoesNotAcceptRefunds'))
    requested_amount = remaining if amount_minor is None else amount_minor
    if requested_amount <= 0 or requested_amount > remaining:
        raise CapabilityUnsupported(msg('billing.theRefundAmountExceedsTheRefundableAmountOfThe'))
    if order.plan_id is not None:
        if requested_amount != order.amount_minor:
            raise CapabilityUnsupported(
                msg("billing.memberOrdersSupportFullRefundOfTheOriginalPrice")
            )
        if not memberships.can_refund(db, order):
            raise Conflict(msg('billing.membershipQuotaHasBeenUsedOrThereAreTasks'))
    # Calculate from the cumulative refund to avoid losing or creating
    # credits across multiple partial refunds.
    credits_after = order.credits * (order.refunded_minor + requested_amount) // order.amount_minor
    refund = BillingRefund(
        order_id=order.id,
        requested_by=actor,
        idempotency_key=idempotency_key or uuid.uuid4(),
        amount_minor=requested_amount,
        credits=credits_after - order.refunded_credits,
        reason=reason,
        next_check_at=orders.now(),
    )
    db.add(refund)
    db.flush()
    _audit(db, "billing.refund_requested", order, refund, actor)
    return refund


def reject(db: Session, refund_id: uuid.UUID, actor: uuid.UUID) -> BillingRefund:
    order, refund = _pair(db, refund_id)
    if refund.status == "rejected":
        return refund
    if refund.status != "requested":
        raise Conflict(msg('billing.theCurrentRefundCannotBeDenied'))
    refund.status = "rejected"
    refund.resolved_at = orders.now()
    _audit(db, "billing.refund_rejected", order, refund, actor)
    db.flush()
    return refund


def approve(db: Session, refund_id: uuid.UUID, actor: uuid.UUID) -> BillingRefund:
    order, refund = _pair(db, refund_id)
    if refund.status != "requested":
        return refund
    provider = db.get(BillingProvider, order.provider_id)
    if not provider.allow_refunds or not order.payment_id:
        raise CapabilityUnsupported(msg('billing.thisPaymentChannelIsNotRefundableAtTheMoment'))
    orders.provider_for(provider)
    if order.plan_id is not None:
        wallet.lock_account(db, order.user_id)
        memberships.hold_refund(db, order)
    else:
        wallet.change(
            db,
            order.user_id,
            "refund_reserve",
            refund.id,
            available=-refund.credits,
            reserved=refund.credits,
        )
    refund.status = "pending"
    refund.submitted_at = orders.now()
    refund.next_check_at = refund.submitted_at
    _audit(db, "billing.refund_approved", order, refund, actor)
    # Preserve the frozen points and the provider refund key before issuing
    # an irreversible network request.
    db.commit()
    return check_refund(db, refund_id, start=True)


def _finalize(
    db: Session, order: BillingOrder, refund: BillingRefund, outcome: Literal["succeeded", "failed"]
) -> BillingRefund:
    if order.plan_id is not None:
        wallet.lock_account(db, order.user_id)
        memberships.finalize_refund(db, order, outcome)
    elif outcome == "succeeded":
        wallet.change(db, order.user_id, "refund_settle", refund.id, reserved=-refund.credits)
    else:
        wallet.change(
            db,
            order.user_id,
            "refund_release",
            refund.id,
            available=refund.credits,
            reserved=-refund.credits,
        )
    if outcome == "succeeded":
        order.refunded_minor += refund.amount_minor
        order.refunded_credits += refund.credits
    refund.status = outcome
    refund.resolved_at = orders.now()
    refund.check_issue = None
    db.flush()
    return refund


def apply_result(
    db: Session,
    refund_id: uuid.UUID,
    result: RefundEvidence,
    *,
    confirmed_legacy_response: bool = False,
) -> BillingRefund:
    order, refund = _pair(db, refund_id)
    if refund.status != "pending":
        return refund
    if (
        (result.amount_minor is not None and result.amount_minor != refund.amount_minor)
        or (result.currency is not None and result.currency != order.currency)
        or (
            refund.provider_refund_id
            and result.provider_refund_id
            not in (
                None,
                refund.provider_refund_id,
            )
        )
    ):
        raise Conflict(msg('billing.theRefundAmountCurrencyOrNumberOnThePaymentPlatform'))
    if result.provider_refund_id:
        refund.provider_refund_id = result.provider_refund_id
    refund.check_issue = None
    if result.state == "pending":
        db.flush()
        return refund
    if result.state == "succeeded":
        if (
            result.amount_minor is None
            or result.currency is None
            or not (refund.provider_refund_id or confirmed_legacy_response)
        ):
            raise Conflict(msg('billing.paymentPlatformRefundVoucherIsIncomplete'))
    elif result.state != "failed":
        raise ProviderError(msg('billing.thePaymentPlatformReturnedARefundStatusThatIsUnknown'))
    _finalize(db, order, refund, result.state)
    _audit(db, f"billing.refund_{result.state}", order, refund)
    return refund


def resolve_easypay_refund(
    db: Session,
    refund_id: uuid.UUID,
    outcome: Literal["succeeded", "failed"],
    actor: uuid.UUID,
    reason: str,
) -> BillingRefund:
    order, refund = _pair(db, refund_id)
    provider = db.get(BillingProvider, order.provider_id)
    if provider.kind != "easypay":
        raise CapabilityUnsupported(
            msg("billing.pleaseCheckTheRefundStatusThroughTheOriginalPaymentChannel")
        )
    if refund.status == outcome:
        return refund
    if refund.status != "pending":
        raise Conflict(msg('billing.theEasypayRefundThatIsAwaitingVerificationCanConfirm'))
    if not orders.can_resolve_legacy(refund, orders.now()):
        raise Conflict(msg("billing.refundInProgress"))
    _finalize(db, order, refund, outcome)
    audit.record(
        db,
        action="billing.easypay_refund_resolved",
        user_id=actor,
        target_type="billing_order",
        target_id=order.id,
        detail={
            "refund_id": str(refund.id),
            "outcome": outcome,
            "reason": reason,
            "amount_minor": refund.amount_minor,
        },
    )
    return refund


def check_refund(
    db: Session, refund_id: uuid.UUID, *, start: bool = False, worker: bool = False
) -> BillingRefund:
    order, refund = _pair(db, refund_id)
    if refund.status != "pending":
        return refund
    provider = db.get(BillingProvider, order.provider_id)
    moment = orders.now()
    legacy = provider.kind == "easypay"
    if refund.attempted_at is not None and (legacy or start):
        return refund
    if not start and (
        (worker and refund.next_check_at > moment)
        or (
            not worker and refund.next_check_at > moment
            and refund.last_check_at and refund.last_check_at > moment - timedelta(seconds=15)
        )
    ):
        return refund
    adapter = orders.provider_for(provider)
    request = orders.checkout_request(order)
    payment_id = order.payment_id
    provider_refund_id = refund.provider_refund_id
    amount_minor = refund.amount_minor
    # Persist a single dispatch claim *before* contacting the gateway. An approved
    # but never claimed refund is recoverable. A lost response is query-only.
    dispatch = refund.attempted_at is None and not provider_refund_id
    if dispatch:
        refund.attempted_at = moment
        refund.check_issue = "dispatch_unconfirmed"
    refund.last_check_at = moment
    refund.next_check_at = moment + (
        timedelta(minutes=15)
        if refund.submitted_at and moment - refund.submitted_at > timedelta(hours=1)
        else timedelta(minutes=1)
    )
    db.commit()
    try:
        if dispatch:
            evidence = adapter.create_refund(request, payment_id, str(refund_id), amount_minor)
        else:
            evidence = adapter.query_refund(
                request, payment_id, str(refund_id), provider_refund_id
            )
        result = apply_result(db, refund_id, evidence, confirmed_legacy_response=legacy)
        if legacy and result.status == "pending":
            result.check_issue = "manual_review"
        return result
    except (ProviderError, Conflict) as exc:
        # A query failure is not evidence of absence, nor permission to issue money again.
        db.rollback()
        _, current = _pair(db, refund_id)
        if current.status == "pending" and current.last_check_at == moment:
            current.check_issue = (
                "manual_review" if legacy else
                "refund_mismatch" if isinstance(exc, Conflict) else "query_unconfirmed"
            )
            db.commit()
        if isinstance(exc, Conflict):
            raise
        logger.warning("Upstream refund could not be confirmed refund=%s", refund_id)
        return current
