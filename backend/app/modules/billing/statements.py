"""Cross-check successful movements in a UTC day against an independent merchant statement.

All amounts are integer minor units. Neither importing nor resolving a finding ever
creates a payment, refunds a charge, or changes someone's balance.
"""

import csv
import hashlib
import io
import json
import re
import uuid
from dataclasses import asdict, dataclass
from datetime import UTC, date, datetime, timedelta

from sqlalchemy import and_, case, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.core import audit
from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.models.billing import (
    BillingFinding,
    BillingOrder,
    BillingProvider,
    BillingRefund,
    BillingStatement,
)
from app.modules.billing import orders

COLUMNS = (
    "type",
    "transaction_id",
    "order_id",
    "refund_id",
    "currency",
    "amount_minor",
    "fee_minor",
)
MAX_ROWS = 10000
MAX_BYTES = 3_000_000
ID_PATTERN = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,199}")


@dataclass(frozen=True)
class Movement:
    type: str
    transaction_id: str
    order_id: uuid.UUID | None
    refund_id: uuid.UUID | None
    currency: str
    amount_minor: int
    fee_minor: int | None

    @property
    def key(self):
        return self.type, self.transaction_id


def window(day: date):
    start = datetime.combine(day, datetime.min.time(), tzinfo=UTC)
    return start, start + timedelta(days=1)


def parse_csv(content: str) -> list[Movement]:
    if len(content.encode("utf-8")) > MAX_BYTES:
        raise CapabilityUnsupported(msg("billing.statementSize"))
    reader = csv.reader(io.StringIO(content.removeprefix("\ufeff"), newline=""), strict=True)
    rows = []
    try:
        if next(reader, None) != list(COLUMNS):
            raise CapabilityUnsupported(msg("billing.statementHeader"))
        for fields in reader:
            if not fields:
                continue
            kind, reference, oid, rid, currency, amount, fee = [field.strip() for field in fields]
            if not re.fullmatch(r"[0-9]{1,10}", amount) or (
                fee and not re.fullmatch(r"-?[0-9]{1,10}", fee)
            ):
                raise ValueError
            rows.append(
                Movement(
                    kind,
                    reference,
                    uuid.UUID(oid) if oid else None,
                    uuid.UUID(rid) if rid else None,
                    currency.lower(),
                    int(amount),
                    int(fee) if fee else None,
                )
            )
            if len(rows) > MAX_ROWS:
                raise CapabilityUnsupported(msg("billing.statementRows"))
    except (ValueError, csv.Error):
        raise CapabilityUnsupported(msg("billing.statementFormat", line=reader.line_num)) from None
    return rows


def _validate(rows, currency):
    if len(rows) > MAX_ROWS:
        raise CapabilityUnsupported(msg("billing.statementLimit"))
    seen = set()
    for i, row in enumerate(rows, 2):
        if (
            row.type not in {"payment", "refund"}
            or not ID_PATTERN.fullmatch(row.transaction_id)
            or row.currency != currency
            or not 0 < row.amount_minor <= orders.MAX_AMOUNT_MINOR
            or (row.fee_minor is not None and abs(row.fee_minor) > orders.MAX_AMOUNT_MINOR)
            or (row.type == "payment" and row.refund_id)
        ):
            raise CapabilityUnsupported(msg("billing.statementInvalid", line=i))
        if row.key in seen:
            raise Conflict(msg("billing.statementDuplicate", line=i))
        seen.add(row.key)


def _fingerprint(value) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, default=str).encode()).hexdigest()


def record_findings(db: Session, items: list[dict]):
    """Persist each observation at most once, including after operator resolution."""
    if not items:
        return
    unique = {}
    for item in items:
        # A provider can deliver the same notification repeatedly across UTC days.
        key = _fingerprint(
            {k: v for k, v in item.items() if k != "day"} if item["source"] == "webhook" else item
        )
        unique[key] = dict(
            key=key,
            id=uuid.uuid4(),
            source=item["source"],
            code=item["code"],
            day=item["day"],
            provider_id=item.get("provider_id"),
            user_id=item.get("user_id"),
            order_id=item.get("order_id"),
            reference=item.get("reference"),
            currency=item.get("currency"),
            expected_minor=item.get("expected_minor"),
            actual_minor=item.get("actual_minor"),
        )
    values = list(unique.values())
    for start in range(0, len(values), 500):
        db.execute(
            insert(BillingFinding)
            .values(values[start : start + 500])
            .on_conflict_do_nothing(index_elements=[BillingFinding.key])
        )


def local_rows(db, provider_id, day, *, related=()):
    """Fetch both sides in bulk, including received references crossing the day boundary."""
    start, end = window(day)
    order_ids = {item.order_id for item in related if item.order_id}
    refund_ids = {item.refund_id for item in related if item.refund_id}
    payments = {item.transaction_id for item in related if item.type == "payment"}
    refunds = {item.transaction_id for item in related if item.type == "refund"}
    order_filter = and_(BillingOrder.paid_at >= start, BillingOrder.paid_at < end)
    refund_filter = and_(
        BillingRefund.status == "succeeded",
        BillingRefund.resolved_at >= start,
        BillingRefund.resolved_at < end,
    )
    if related:
        order_filter = or_(
            order_filter, BillingOrder.id.in_(order_ids), BillingOrder.payment_id.in_(payments)
        )
        refund_filter = or_(
            refund_filter,
            BillingRefund.id.in_(refund_ids),
            BillingRefund.provider_refund_id.in_(refunds),
        )
    local = []
    for order in db.execute(
        select(
            BillingOrder.id,
            BillingOrder.paid_at,
            BillingOrder.status,
            BillingOrder.payment_id,
            BillingOrder.amount_minor,
            BillingOrder.currency,
        )
        .where(BillingOrder.provider_id == provider_id, order_filter)
        .limit(2 * MAX_ROWS + 1)
    ):
        paid = order.paid_at if order.status in {"paid", "completed"} else None
        local.append(
            (
                Movement(
                    "payment",
                    order.payment_id or "",
                    order.id,
                    None,
                    order.currency,
                    order.amount_minor,
                    None,
                ),
                paid,
            )
        )
    for refund in db.execute(
        select(
            BillingRefund.id,
            BillingRefund.order_id,
            BillingRefund.resolved_at,
            BillingRefund.provider_refund_id,
            BillingRefund.status,
            BillingRefund.amount_minor,
            BillingOrder.currency,
        )
        .join(BillingOrder, BillingOrder.id == BillingRefund.order_id)
        .where(BillingOrder.provider_id == provider_id, refund_filter)
        .limit(2 * MAX_ROWS + 1)
    ):
        resolved = refund.resolved_at if refund.status == "succeeded" else None
        local.append(
            (
                Movement(
                    "refund",
                    refund.provider_refund_id or "",
                    refund.order_id,
                    refund.id,
                    refund.currency,
                    refund.amount_minor,
                    None,
                ),
                resolved,
            )
        )
    if (
        len(local) > 2 * MAX_ROWS
        or sum(1 for _, when in local if when and start <= when < end) > MAX_ROWS
    ):
        raise CapabilityUnsupported(msg("billing.ledgerLimit"))
    return local


def compare(db, provider_id, day, rows):
    local = local_rows(db, provider_id, day, related=rows)
    by_id = {item.refund_id or item.order_id: (item, when) for item, when in local}
    by_reference = {}
    for item, when in local:
        if item.transaction_id:
            if item.key in by_reference:
                raise Conflict(msg("billing.duplicateMovement"))
            by_reference[item.key] = (item, when)
    matched = set()
    issues = []

    def issue(code, item, stored=None):
        issues.append(
            dict(
                source="statement",
                code=code,
                day=day,
                provider_id=provider_id,
                reference=item.transaction_id
                if item
                else stored.transaction_id or str(stored.refund_id or stored.order_id),
                order_id=stored.order_id if stored else None,
                currency=(item or stored).currency,
                expected_minor=stored.amount_minor if stored else None,
                actual_minor=item.amount_minor if item else None,
            )
        )

    for item in rows:
        local_id = item.order_id if item.type == "payment" else item.refund_id
        pair = by_reference.get(item.key) or by_id.get(local_id)
        if pair is None or pair[0].type != item.type:
            issue("unknown_" + item.type, item)
            continue
        stored, when = pair
        ident = stored.refund_id or stored.order_id
        if ident in matched:
            raise Conflict(msg("billing.movementConflict"))
        matched.add(ident)
        if (
            (item.order_id and item.order_id != stored.order_id)
            or (item.refund_id and item.refund_id != stored.refund_id)
            or (stored.transaction_id and stored.transaction_id != item.transaction_id)
        ):
            issue("reference_mismatch", item, stored)
        elif stored.amount_minor != item.amount_minor or stored.currency != item.currency:
            issue("amount_mismatch", item, stored)
        elif when is None:
            issue("unconfirmed_" + item.type, item, stored)
        elif when.astimezone(UTC).date() != day:
            issue("date_mismatch", item, stored)
    for item, when in local:
        if (
            (item.refund_id or item.order_id) not in matched
            and when
            and when.astimezone(UTC).date() == day
        ):
            issue("missing_" + item.type, None, item)
    return sorted(issues, key=lambda row: (row["code"], row["reference"]))


def statement_view(item):
    return {
        key: getattr(item, key)
        for key in (
            "provider_id",
            "day",
            "currency",
            "source",
            "row_count",
            "paid_minor",
            "refunded_minor",
            "fee_minor",
            "updated_at",
        )
    }


def _sync_complete(db: Session, provider: BillingProvider, day: date):
    """The provider row is locked. A confirmed upload also supersedes a failing pull."""
    if provider.kind != "stripe":
        return
    if provider.statement_from == day:
        provider.statement_from = day + timedelta(days=1)
        provider.statement_retry_at = None
    db.execute(
        update(BillingFinding)
        .where(
            BillingFinding.source == "sync",
            BillingFinding.provider_id == provider.id,
            BillingFinding.day == day,
            BillingFinding.code == "statement_unavailable",
            BillingFinding.resolved_at.is_(None),
        )
        .values(resolved_at=orders.now(), resolution="statement_available")
    )


def reconcile(db, provider_id, day, rows, *, actor=None, confirm=None, source="upload"):
    """First present totals/differences, then commit exactly that preview or fail closed."""
    if day >= orders.now().date():
        raise CapabilityUnsupported(msg("billing.statementPast"))
    provider = db.scalar(
        select(BillingProvider).where(BillingProvider.id == provider_id).with_for_update()
    )
    if provider is None:
        raise NotFound(msg("billing.paymentChannelDoesNotExist"))
    _validate(rows, provider.currency)
    previous = db.scalar(
        select(BillingStatement).where(
            BillingStatement.provider_id == provider_id, BillingStatement.day == day
        )
    )
    if previous is not None and source == "stripe" and previous.source == "upload":
        _sync_complete(db, provider, day)
        return statement_view(previous)
    digest = _fingerprint([asdict(row) for row in sorted(rows, key=lambda item: item.key)])
    issues = compare(db, provider_id, day, rows)
    totals = dict(
        provider_id=provider_id,
        day=day,
        currency=provider.currency,
        source=source,
        row_count=len(rows),
        paid_minor=sum(r.amount_minor for r in rows if r.type == "payment"),
        refunded_minor=sum(r.amount_minor for r in rows if r.type == "refund"),
        fee_minor=sum(r.fee_minor for r in rows)
        if all(r.fee_minor is not None for r in rows)
        else None,
    )
    # The identical file can yield new results after a late payment has settled.
    review = _fingerprint([digest, issues])
    unchanged = bool(previous and previous.review_digest == review)
    preview = _fingerprint([totals, review, previous.review_digest if previous else None])
    report = dict(
        **totals,
        issue_count=len(issues),
        issues=issues[:20],
        preview=preview,
        replacement=bool(previous and previous.digest != digest),
    )
    if source == "upload":
        if not confirm:
            return report
        if confirm != preview:
            if unchanged:
                return {**report, "unchanged": True}
            raise Conflict(msg("billing.statementDrift"))
    _sync_complete(db, provider, day)
    if unchanged:
        return {**report, "unchanged": True}
    if previous:
        # Preserve prior findings and the reason for supersession. Current exceptions
        # keep their resolution history; new evidence is a separate finding.
        keys = [_fingerprint(item) for item in issues]
        db.execute(
            update(BillingFinding)
            .where(
                BillingFinding.source == "statement",
                BillingFinding.provider_id == provider_id,
                BillingFinding.day == day,
                ~BillingFinding.key.startswith("archive-"),
                BillingFinding.key.not_in(keys),
            )
            .values(
                # Retain earlier review notes. If a corrected line later regresses,
                # it needs a fresh, open finding even if its original values recur.
                key=func.concat("archive-", BillingFinding.id),
                resolved_at=func.coalesce(BillingFinding.resolved_at, orders.now()),
                resolved_by=case(
                    (BillingFinding.resolved_at.is_(None), actor),
                    else_=BillingFinding.resolved_by,
                ),
                resolution=func.coalesce(BillingFinding.resolution, "statement_replaced"),
            )
        )
    old = previous.digest if previous else None
    statement = previous or BillingStatement()
    for key, value in dict(**totals, digest=digest, review_digest=review, actor_id=actor).items():
        setattr(statement, key, value)
    db.add(statement)
    db.flush()
    record_findings(db, issues)
    audit.record(
        db,
        action="billing.statement_checked",
        user_id=actor,
        target_type="billing_statement",
        target_id=statement.id,
        detail={
            "day": str(day),
            "source": source,
            "rows": len(rows),
            "issues": len(issues),
            "digest": digest,
            "result": review,
            "previous": old,
            "paid_minor": totals["paid_minor"],
            "refunded_minor": totals["refunded_minor"],
            "fee_minor": totals["fee_minor"],
        },
    )
    return report


def export_csv(db, provider_id, day, actor, *, template=False):
    if db.get(BillingProvider, provider_id) is None:
        raise NotFound(msg("billing.paymentChannelDoesNotExist"))
    buffer = io.StringIO(newline="")
    buffer.write("\ufeff")
    writer = csv.writer(buffer)
    writer.writerow(COLUMNS)
    if not template:
        for item, _ in sorted(local_rows(db, provider_id, day), key=lambda pair: pair[0].key):
            reference = item.transaction_id
            # Never pass a provider-controlled spreadsheet formula through to a CSV reader.
            if reference and not ID_PATTERN.fullmatch(reference):
                reference = "'" + reference
            writer.writerow(
                [
                    item.type,
                    reference,
                    item.order_id,
                    item.refund_id,
                    item.currency,
                    item.amount_minor,
                    "",
                ]
            )
        audit.record(
            db,
            action="billing.ledger_exported",
            user_id=actor,
            target_type="billing_provider",
            target_id=provider_id,
            detail={"day": str(day)},
        )
    return buffer.getvalue()
