"""Checkout, payment confirmation, and fulfillment of purchases."""

import base64
import io
import json
import logging
import uuid
from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal
from functools import lru_cache
from urllib.parse import urlsplit

from cryptography.fernet import Fernet, InvalidToken
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core import audit
from app.core.config import settings
from app.core.errors import CapabilityUnsupported, Conflict, NotFound, ProviderError
from app.core.localization import msg
from app.models.billing import (
    BillingOrder,
    BillingPack,
    BillingProvider,
    BillingRefund,
    BillingSettings,
    MembershipPlan,
    MembershipTerm,
)
from app.models.identity import User
from app.modules.billing import memberships, wallet
from app.modules.billing.providers import (
    MAX_CHECKOUT_QR_BYTES,
    CheckoutRequest,
    PaymentEvidence,
    get_provider,
)

logger = logging.getLogger(__name__)
MAX_ACTIVE_ORDERS = 5
MAX_AMOUNT_MINOR = 10**9
MAX_CONVERSION_RATE = Decimal("999999.999999")
# Local cancellation cannot invalidate an EasyPay link. Keep a finite window
# for late payment recovery, plus one final scan after downtime if necessary.
PAYMENT_GRACE = timedelta(minutes=30)
CHECKOUT_LEASE = timedelta(minutes=2)


class PaymentQuoteChanged(Conflict):
    code = "PAYMENT_QUOTE_CHANGED"


@dataclass(frozen=True)
class SettlementQuote:
    currency: str
    amount_minor: int
    original_amount_minor: int | None = None
    conversion_rate: Decimal | None = None


def rate_text(rate: Decimal | None) -> str | None:
    """Keep a configured rate exact in JSON; zero means disabled."""
    return format(rate.normalize(), "f") if rate is not None and rate > 0 else None


def settlement_quote(
    product: BillingPack | MembershipPlan, currency: str, rate: Decimal | None
) -> SettlementQuote | None:
    """One price rule for catalog, opening purchases, and checkout.

    USD and CNY both use hundredths. Converted amounts stay within the same
    supported money range as configured prices, including one payable cent.
    This never applies a membership exchange rate to permanent points packs.
    """
    if not 1 <= product.amount_minor <= MAX_AMOUNT_MINOR:
        return None
    if product.currency == currency:
        return SettlementQuote(currency, product.amount_minor)
    if (
        not isinstance(product, MembershipPlan)
        or product.currency != "usd"
        or currency != "cny"
        or rate is None
        or not rate.is_finite()
        or not 0 < rate <= MAX_CONVERSION_RATE
    ):
        return None
    amount = int(
        (Decimal(product.amount_minor) * rate).quantize(Decimal("1"), rounding=ROUND_HALF_UP)
    )
    if not 1 <= amount <= MAX_AMOUNT_MINOR:
        return None
    return SettlementQuote(currency, amount, product.amount_minor, rate)


def now() -> datetime:
    return datetime.now(UTC)


def config(db: Session) -> BillingSettings:
    return db.get(BillingSettings, 1) or BillingSettings(
        id=1, enabled=False, payment_required=False, public_origin="", checkout_minutes=60
    )


def public_checkout_origin(value: str) -> str:
    value = value.strip().rstrip("/")
    try:
        parsed = urlsplit(value)
        is_local = parsed.hostname in {"localhost", "127.0.0.1", "::1"}
        _ = parsed.port
    except ValueError as exc:
        raise CapabilityUnsupported(msg('billing.pleaseEnterAValidPaymentSiteAddress')) from exc
    if (
        not parsed.hostname
        or (
            parsed.scheme != "https"
            and not (
                parsed.scheme == "http"
                and is_local
                and settings.app_env.lower() not in {"prod", "production"}
            )
        )
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path
        or parsed.query
        or parsed.fragment
        or any(c.isspace() or c in "\\%" for c in value)
    ):
        raise CapabilityUnsupported(
            msg("billing.thePaymentSiteMustIncludeACompleteHttpsDomainName")
        )
    return value


def _fernet() -> Fernet:
    key = settings.credentials_fernet_key
    if not key:
        raise CapabilityUnsupported(
            msg("billing.pleaseConfigureTheEncryptedKeyForTheServerCredentials")
        )
    try:
        return Fernet(key.encode())
    except ValueError as exc:
        raise CapabilityUnsupported(
            msg("billing.theServerSCredentialEncryptionKeyIsInvalid")
        ) from exc


def encrypt_config(values: dict[str, str]) -> bytes:
    return _fernet().encrypt(json.dumps(values, ensure_ascii=False).encode())


def provider_for(provider: BillingProvider):
    try:
        credentials = json.loads(_fernet().decrypt(provider.config_enc))
    except (ValueError, InvalidToken) as exc:
        raise ProviderError(msg('billing.paymentChannelVoucherIsNotAvailable')) from exc
    return get_provider(provider.kind, credentials)


def find_order(
    db: Session, order_id: uuid.UUID, *, user_id: uuid.UUID | None = None, lock: bool = False
) -> BillingOrder:
    query = select(BillingOrder).where(BillingOrder.id == order_id)
    if user_id is not None:
        query = query.where(BillingOrder.user_id == user_id)
    if lock:
        query = query.with_for_update().execution_options(populate_existing=True)
    result = db.scalar(query)
    if result is None:
        raise NotFound(msg('billing.thePaymentOrderDoesNotExist'))
    return result


def checkout_request(order: BillingOrder) -> CheckoutRequest:
    redirect = f"{order.public_origin}/billing?order={order.id}"
    return CheckoutRequest(
        order_id=str(order.id),
        amount_minor=order.amount_minor,
        currency=order.currency,
        title=order.pack_name,
        success_url=redirect,
        cancel_url=redirect,
        webhook_url=f"{order.public_origin}/api/v1/billing/webhook/{order.provider_id}",
        expires_at=order.expires_at,
        client_ip=order.checkout_ip,
        is_mobile=bool(order.checkout_mobile),
    )


def create_order(
    db: Session,
    user_id: uuid.UUID,
    pack_id: uuid.UUID | None,
    provider_id: uuid.UUID,
    idempotency_key: uuid.UUID,
    *,
    plan_id: uuid.UUID | None = None,
    client_ip: str | None = None,
    is_mobile: bool = False,
    expected_amount_minor: int | None = None,
    expected_currency: str | None = None,
    expected_credits: int | None = None,
    expected_membership_days: int | None = None,
) -> BillingOrder:
    if (pack_id is None) == (plan_id is None):
        raise CapabilityUnsupported(msg('billing.selectACreditPackOrMembershipPlan'))
    # Serialize order creation and the pending-order limit per account.
    db.scalar(select(User.id).where(User.id == user_id).with_for_update())
    existing = db.scalar(
        select(BillingOrder).where(
            BillingOrder.user_id == user_id, BillingOrder.idempotency_key == idempotency_key
        )
    )
    if existing is not None:
        if (existing.pack_id, existing.plan_id, existing.provider_id) != (
            pack_id,
            plan_id,
            provider_id,
        ):
            raise Conflict(
                msg("billing.duplicateRequestsContainInconsistentContentWithTheOriginalOrder")
            )
        if any(expected is not None and expected != stored for expected, stored in (
            (expected_amount_minor, existing.amount_minor),
            (expected_currency, existing.currency),
            (expected_credits, existing.credits),
            (expected_membership_days, existing.membership_days),
        )):
            raise PaymentQuoteChanged(msg("billing.quoteUpdated"))
        existing_id = existing.id
        db.commit()
        return ensure_checkout(db, existing_id)

    preferences = config(db)
    product = (
        db.get(MembershipPlan, plan_id) if plan_id is not None else db.get(BillingPack, pack_id)
    )
    provider = db.get(BillingProvider, provider_id)
    if not preferences.enabled:
        raise CapabilityUnsupported(msg('billing.currentlyNotAvailableForPurchase'))
    if not product or not product.active or not provider or not provider.active:
        if expected_amount_minor is not None:
            raise PaymentQuoteChanged(msg("billing.thisProductOrPaymentChannelHasBeenRemoved"))
        raise CapabilityUnsupported(msg('billing.thisProductOrPaymentChannelHasBeenRemoved'))
    quote = settlement_quote(product, provider.currency, preferences.subscription_usd_to_cny_rate)
    if quote is None:
        if (
            expected_amount_minor is not None
            and isinstance(product, MembershipPlan)
            and product.currency == "usd"
            and provider.currency == "cny"
        ):
            raise PaymentQuoteChanged(msg("billing.cnyQuoteExpired"))
        raise CapabilityUnsupported(msg('billing.thisPaymentChannelDoesNotSupportTheCurrencyOf'))
    duration = (
        memberships.duration_days(product.duration, product.duration_unit)
        if isinstance(product, MembershipPlan) else None
    )
    if (
        (quote.conversion_rate is not None and expected_amount_minor is None)
        or (expected_amount_minor is not None and expected_amount_minor != quote.amount_minor)
        or (expected_currency is not None and expected_currency != quote.currency)
        or (expected_credits is not None and expected_credits != product.credits)
        or (expected_membership_days is not None and expected_membership_days != duration)
    ):
        raise PaymentQuoteChanged(msg("billing.quoteUpdated"))
    provider_for(provider)
    timestamp = now()
    pending = db.scalar(
        select(func.count())
        .select_from(BillingOrder)
        .where(
            BillingOrder.user_id == user_id,
            BillingOrder.status == "pending",
            BillingOrder.expires_at > timestamp,
        )
    )
    if pending >= MAX_ACTIVE_ORDERS:
        raise Conflict(msg('billing.thereAreTooManyOrdersToBePaidPlease'))
    order = BillingOrder(
        user_id=user_id,
        pack_id=pack_id,
        plan_id=plan_id,
        membership_days=duration,
        provider_id=provider.id,
        idempotency_key=idempotency_key,
        pack_name=product.name,
        provider_name=provider.name,
        currency=quote.currency,
        amount_minor=quote.amount_minor,
        original_amount_minor=quote.original_amount_minor,
        conversion_rate=quote.conversion_rate,
        credits=product.credits,
        public_origin=public_checkout_origin(preferences.public_origin),
        expires_at=timestamp + timedelta(minutes=preferences.checkout_minutes),
        next_check_at=timestamp + timedelta(minutes=1),
        checkout_ip=client_ip if provider.kind == "easypay" else None,
        checkout_mobile=is_mobile if provider.kind == "easypay" else None,
    )
    db.add(order)
    db.flush()
    oid = order.id
    easy = provider.kind == "easypay"
    # Persist the server-priced order before making a request upstream.
    db.commit()
    order = ensure_checkout(db, oid)
    if easy and not order.provider_order_id:
        order = find_order(db, oid, lock=True)
        if order.status == "pending" and not order.provider_order_id:
            # The first explicit recovery should not inherit the normal initial
            # 15-second cooldown when the buyer has no way to pay. Subsequent
            # checks still persist their regular throttle before any network I/O.
            order.next_check_at = min(order.next_check_at, now() + timedelta(seconds=45))
            db.flush()
    return order


def ensure_checkout(db: Session, order_id: uuid.UUID) -> BillingOrder:
    order = find_order(db, order_id, lock=True)
    moment = now()
    if (order.status != "pending" or order.provider_order_id or order.expires_at <= moment
            or (order.checkout_lease_until and order.checkout_lease_until > moment)):
        return order
    provider = db.get(BillingProvider, order.provider_id)
    if not provider.active or not config(db).enabled:
        return order
    adapter = provider_for(provider)
    request = checkout_request(order)
    # Claim locally before network I/O as well as reusing the merchant's idempotency key.
    # A dead worker loses its claim; a delayed response must not clear the successor's.
    lease = order.checkout_lease_until = moment + CHECKOUT_LEASE
    db.commit()
    try:
        result = adapter.create_checkout(request)
    except ProviderError:
        logger.warning("Checkout session creation did not confirm order=%s", order_id)
        order = find_order(db, order_id, lock=True)
        if order.checkout_lease_until == lease:
            order.checkout_lease_until = None
            if order.status == "pending" and not order.provider_order_id:
                order.check_issue = "checkout_unconfirmed"
            db.flush()
        return order
    order = find_order(db, order_id, lock=True)
    if order.checkout_lease_until != lease:
        return order
    order.checkout_lease_until = None
    if order.provider_order_id and order.provider_order_id != result.provider_order_id:
        raise Conflict(msg('billing.thePaymentChannelReturnedADifferentOrderNumber'))
    if order.status == "pending":
        order.check_issue = None
        order.provider_order_id = result.provider_order_id
        order.checkout_url = result.checkout_url
        order.qr_payload = result.qr_payload
    db.flush()
    return order


def confirm_payment(db: Session, provider_id: uuid.UUID, evidence: PaymentEvidence) -> BillingOrder:
    try:
        order_id = uuid.UUID(evidence.order_id)
    except (ValueError, TypeError) as exc:
        raise CapabilityUnsupported(
            msg("billing.theOrderNumberInThePaymentNotificationIsInvalid")
        ) from exc
    order = find_order(db, order_id, lock=True)
    if order.provider_id != provider_id:
        raise Conflict(msg('billing.thePaymentChannelDoesNotMatchTheOriginalOrder'))
    if order.provider_order_id and evidence.provider_order_id not in (
        None,
        order.provider_order_id,
    ):
        raise Conflict(msg('billing.thePaymentPlatformOrderNumberDoesNotMatchTheOriginal'))
    if evidence.state == "expired" and order.status in {"pending", "expired"}:
        order.status = "expired"
        order.closing_check_until = None
        order.check_issue = None
        order.next_check_at = order.expires_at + PAYMENT_GRACE + timedelta(minutes=1)
        db.flush()
    if evidence.state != "paid":
        return order
    if (
        evidence.amount_minor != order.amount_minor
        or evidence.currency != order.currency
        or not evidence.payment_id
    ):
        raise Conflict(msg('billing.thePaymentAmountCurrencyOrTransactionNumberDoesNotMatch'))
    if order.payment_id and order.payment_id != evidence.payment_id:
        raise Conflict(msg('billing.thePaymentTransactionNumberDoesNotMatchTheOriginalRecord'))
    if order.status != "completed":
        if order.paid_at is None:
            audit.record(
                db,
                action="billing.payment_confirmed",
                user_id=order.user_id,
                target_type="billing_order",
                target_id=order.id,
            )
            order.paid_at = now()
        order.provider_order_id = evidence.provider_order_id or order.provider_order_id
        order.payment_id = evidence.payment_id
        order.check_issue = None
        order.checkout_lease_until = None
        order.closing_check_until = None
        order.status = "paid"
        order.next_check_at = now()
        try:
            db.flush()
        except IntegrityError as exc:
            db.rollback()
            raise Conflict(msg("billing.transactionAlreadyUsed")) from exc
    return order


def fulfill_order(db: Session, order_id: uuid.UUID) -> BillingOrder:
    order = find_order(db, order_id, lock=True)
    if order.status != "paid":
        return order
    moment = now()
    if order.plan_id is None:
        wallet.change(db, order.user_id, "purchase", order.id, available=order.credits)
        action = "billing.points_credited"
    else:
        wallet.lock_account(db, order.user_id)
        memberships.fulfill(db, order, moment)
        action = "billing.membership_granted"
    order.status = "completed"
    order.check_issue = None
    order.completed_at = moment
    audit.record(
        db,
        action=action,
        user_id=order.user_id,
        target_type="billing_order",
        target_id=order.id,
    )
    db.flush()
    return order


def process_confirmation(
    db: Session, provider_id: uuid.UUID, evidence: PaymentEvidence
) -> BillingOrder:
    order = confirm_payment(db, provider_id, evidence)
    if order.status != "paid":
        return order
    order_id = order.id
    # Recovery can find a paid order even if fulfillment fails after receipt.
    db.commit()
    return fulfill_order(db, order_id)


def check_order(db: Session, order_id: uuid.UUID, *, worker: bool = False) -> BillingOrder:
    order = find_order(db, order_id, lock=True)
    moment = now()
    if worker and order.next_check_at > moment:
        return order
    if order.status == "paid":
        return fulfill_order(db, order_id)
    if order.status not in {"pending", "expired", "cancelled", "failed"}:
        return order
    provider = db.get(BillingProvider, order.provider_id)
    local_cancelled = order.status == "cancelled" and provider.kind == "easypay"
    deadline = order.closing_check_until or (order.expires_at + PAYMENT_GRACE)
    expiring = order.status == "pending" and order.expires_at <= moment
    if (
        worker
        and not expiring
        and order.status != "pending"
        and (not order.closing_check_until or order.next_check_at > deadline)
    ):
        return order
    if (
        order.next_check_at == deadline
        and moment < deadline
        and (local_cancelled or order.status == "expired")
    ):
        return order
    if not worker and not expiring:
        if order.last_check_at and order.last_check_at > moment - timedelta(seconds=15):
            return order
        if order.status == "pending" and order.next_check_at > moment + timedelta(seconds=45):
            return order
    if expiring:
        # Expiry ends checkout, never the right to receive a verified late payment.
        order.status = "expired"
        order.closing_check_until = deadline
        order.checkout_lease_until = None
    if order.checkout_lease_until and order.checkout_lease_until > moment:
        return order
    closing = order.status == "expired" or local_cancelled
    order.last_check_at = moment
    # Mark the final scan durably even on network failure or process interruption.
    # Older pending orders may already have next_check_at well beyond this deadline.
    order.next_check_at = (
        min(moment + timedelta(minutes=1), deadline)
        if closing and moment < deadline
        else moment + timedelta(minutes=1)
    )
    if closing and moment >= deadline:
        order.closing_check_until = None
        order.check_issue = "final_check_unconfirmed"
    provider_id, kind = provider.id, provider.kind
    retry_checkout = (
        order.status == "pending" and not order.provider_order_id and order.expires_at > moment
    )
    if retry_checkout:
        db.commit()
        order = ensure_checkout(db, order_id)
        if order.status != "pending":
            return order
        if not order.provider_order_id and kind != "easypay":
            return order
        # EasyPay can authenticate an earlier purchase by merchant UUID alone.
    request = checkout_request(order)
    provider_reference = order.provider_order_id
    try:
        adapter = provider_for(provider)
        db.commit()
        evidence = adapter.query_order(request, provider_reference)
        if evidence.order_id != str(order_id):
            raise Conflict(msg("billing.theQueryReturnedADifferentPaymentOrder"))
        result = process_confirmation(db, provider_id, evidence)
        if result.last_check_at == moment and result.status in {"expired", "cancelled", "pending"}:
            if result.check_issue != "checkout_unconfirmed" or result.status != "pending":
                result.check_issue = None
        return result
    except (ProviderError, Conflict) as exc:
        db.rollback()
        result = find_order(db, order_id, lock=True)
        if result.last_check_at == moment and result.status in {"pending", "expired", "cancelled"}:
            result.check_issue = (
                "payment_mismatch"
                if isinstance(exc, Conflict)
                else "final_check_unconfirmed"
                if closing and moment >= deadline
                else "query_unconfirmed"
            )
            db.commit()
        raise


def cancel_order(db: Session, order_id: uuid.UUID, user_id: uuid.UUID) -> BillingOrder:
    order = find_order(db, order_id, user_id=user_id, lock=True)
    if order.status != "pending":
        return order
    provider_id = order.provider_id
    provider = db.get(BillingProvider, provider_id)
    if provider.kind == "easypay":
        # EasyPay V1 has no authenticated close operation. Cancel only this
        # site's checkout; callbacks and bounded queries can still confirm a
        # payment made using an already issued link.
        order.status = "cancelled"
        order.closing_check_until = order.expires_at + PAYMENT_GRACE
        order.next_check_at = min(now(), order.closing_check_until)
        audit.record(
            db,
            action="billing.order_cancelled",
            user_id=user_id,
            target_type="billing_order",
            target_id=order.id,
            detail={"mode": "local"},
        )
        db.flush()
        return order
    if not order.provider_order_id:
        raise Conflict(msg('billing.confirmingThePaymentChannelStatusPleaseCheckTheOrderLater'))
    adapter = provider_for(provider)
    request = checkout_request(order)
    reference = order.provider_order_id
    db.commit()
    evidence = adapter.close_order(request, reference)
    if evidence.order_id != str(order_id) or evidence.provider_order_id != reference:
        raise Conflict(msg('billing.thePaymentPlatformReturnedAnOrderThatDoesNot'))
    if evidence.state == "paid":
        return process_confirmation(db, provider_id, evidence)
    order = find_order(db, order_id, user_id=user_id, lock=True)
    if order.status == "pending" and evidence.state == "expired":
        order.status = "cancelled"
        audit.record(
            db,
            action="billing.order_cancelled",
            user_id=user_id,
            target_type="billing_order",
            target_id=order.id,
        )
        db.flush()
    return order


@lru_cache(maxsize=128)
def qr_image(payload: str) -> str | None:
    if not payload or len(payload.encode("utf-8")) > MAX_CHECKOUT_QR_BYTES:
        return None
    import qrcode

    png = io.BytesIO()
    qrcode.make(payload, box_size=6, border=4).save(png, format="PNG")
    return "data:image/png;base64," + base64.b64encode(png.getvalue()).decode("ascii")


def can_resolve_legacy(refund: BillingRefund, moment: datetime) -> bool:
    return bool(
        refund.status == "pending"
        and refund.attempted_at is not None
        and (
            refund.check_issue == "manual_review"
            or refund.attempted_at <= moment - timedelta(minutes=5)
        )
    )


def refund_view(
    refund: BillingRefund, *, manual_resolution_allowed: bool = False, admin: bool = False
) -> dict:
    return {
        "id": refund.id,
        "status": refund.status,
        "amount_minor": refund.amount_minor,
        "credits": refund.credits,
        "reason": refund.reason,
        "created_at": refund.created_at,
        "manual_resolution_allowed": manual_resolution_allowed,
        "resolved_at": refund.resolved_at,
        **(
            {
                "check_issue": refund.check_issue,
                "provider_refund_id": refund.provider_refund_id,
                "submitted_at": refund.submitted_at,
            }
            if admin
            else {}
        ),
    }


def order_view(
    db: Session, order: BillingOrder, *, admin: bool = False, include_checkout: bool = True
) -> dict:
    return order_views(db, [order], admin=admin, include_checkout=include_checkout)[0]


def order_views(
    db: Session,
    rows: Iterable[BillingOrder],
    *,
    admin: bool = False,
    include_checkout: bool = False,
) -> list[dict]:
    """Resolve references once per page. Never load provider secrets or build QR codes for lists."""
    page = list(rows)
    if not page:
        return []
    providers = {
        row.id: row
        for row in db.execute(
            select(BillingProvider.id, BillingProvider.kind, BillingProvider.allow_refunds).where(
                BillingProvider.id.in_({item.provider_id for item in page})
            )
        )
    }
    by_order: dict[uuid.UUID, list[BillingRefund]] = defaultdict(list)
    for item in db.scalars(
        select(BillingRefund)
        .where(BillingRefund.order_id.in_([row.id for row in page]))
        .order_by(BillingRefund.created_at.desc(), BillingRefund.id.desc())
    ):
        by_order[item.order_id].append(item)
    plan_orders = [row.id for row in page if row.plan_id is not None]
    terms = (
        {
            term.order_id: term
            for term in db.scalars(
                select(MembershipTerm).where(MembershipTerm.order_id.in_(plan_orders))
            )
        }
        if plan_orders
        else {}
    )
    owners = (
        dict(
            db.execute(
                select(User.id, User.email).where(User.id.in_({item.user_id for item in page}))
            )
            .tuples()
            .all()
        )
        if admin
        else {}
    )
    moment = now()
    return [
        _order_view(
            row,
            providers[row.provider_id],
            by_order[row.id],
            terms.get(row.id),
            owners.get(row.user_id),
            moment,
            admin,
            include_checkout,
        )
        for row in page
    ]


def _order_view(
    order: BillingOrder,
    provider,
    refunds: list[BillingRefund],
    term: MembershipTerm | None,
    email: str | None,
    moment: datetime,
    admin: bool,
    include_checkout: bool,
) -> dict:
    memberships.validate_term(order, term)
    status = "expired" if order.status == "pending" and order.expires_at <= moment else order.status
    can_checkout = not admin and include_checkout and status == "pending"
    result = {
        "id": order.id,
        "status": status,
        "type": "membership" if order.plan_id is not None else "credits",
        "plan_id": order.plan_id,
        "membership_days": order.membership_days,
        "membership": memberships.term_view(term, order, moment) if term else None,
        "pack_name": order.pack_name,
        "provider_name": order.provider_name,
        "currency": order.currency,
        "amount_minor": order.amount_minor,
        "credits": order.credits,
        "checkout_url": order.checkout_url if can_checkout else None,
        "qr_image_url": qr_image(order.qr_payload) if can_checkout and order.qr_payload else None,
        "created_at": order.created_at,
        "expires_at": order.expires_at,
        "paid_at": order.paid_at,
        "refunded_minor": order.refunded_minor,
        "cancel_allowed": (
            not admin
            and status == "pending"
            and (provider.kind == "easypay" or bool(order.provider_order_id))
        ),
        "cancel_mode": "local" if provider.kind == "easypay" else "provider",
        "refunds": [
            refund_view(
                item,
                manual_resolution_allowed=(
                    admin and provider.kind == "easypay" and can_resolve_legacy(item, moment)
                ),
                admin=admin,
            )
            for item in refunds
        ],
        "refund_allowed": bool(
            provider
            and provider.allow_refunds
            and order.status == "completed"
            and order.refunded_minor < order.amount_minor
            and not any(item.status in {"requested", "pending"} for item in refunds)
            and (order.plan_id is None or memberships.refundable_term(order, term))
        ),
    }
    if order.conversion_rate is not None:
        result["conversion"] = {
            "original_amount_minor": order.original_amount_minor,
            "original_currency": "usd",
            "rate": rate_text(order.conversion_rate),
        }
    if admin:
        result.update(
            user_id=order.user_id,
            user_email=email,
            provider_id=order.provider_id,
            provider_order_id=order.provider_order_id,
            payment_id=order.payment_id,
            check_issue=order.check_issue,
            last_check_at=order.last_check_at,
        )
    return result
