"""Personal credit activity. A job is one operation, even when funded from many balances."""

import uuid
from datetime import datetime

from sqlalchemy import and_, case, func, literal, select, tuple_, union_all
from sqlalchemy.orm import Session, aliased, load_only

from app.core.errors import CapabilityUnsupported
from app.core.localization import msg
from app.models.billing import (
    BillingOrder,
    BillingRefund,
    CreditEntry,
    CreditReservation,
    MembershipAllocation,
    MembershipTerm,
)
from app.models.generation import GenerationJob
from app.modules.billing import memberships, orders

# The generation reservation and initial refund hold show the entire lifecycle.
# Raw ledger entries remain available through /wallet for existing consumers.
_INTERNAL = (
    "generation_reserve",
    "generation_settle",
    "generation_release",
    "refund_settle",
    "refund_release",
)


def _cursor(before):
    if not before:
        return None
    try:
        when, ident, source = before.split("~")
        timestamp = datetime.fromisoformat(when)
        if not timestamp.tzinfo or source not in {"entry", "term", "job"}:
            raise ValueError()
        return timestamp, uuid.UUID(ident), source
    except (TypeError, ValueError, OverflowError):
        raise CapabilityUnsupported(msg("billing.activityCursor")) from None


def _slice(model, ident, source, user_id, cursor, limit):
    tag = literal(source)
    query = select(model.created_at.label("at"), ident.label("id"), tag.label("source")).where(
        model.user_id == user_id
    )
    if model == CreditEntry:
        query = query.where(CreditEntry.kind.not_in(_INTERNAL))
    if cursor:
        query = query.where(tuple_(model.created_at, ident, tag) < tuple_(*cursor))
    return query.order_by(model.created_at.desc(), ident.desc()).limit(limit)


def _jobs(db, user_id, ids):
    if not ids:
        return {}
    reservation, allocation = CreditReservation, MembershipAllocation
    sources = (
        select(
            allocation.job_id,
            func.sum(allocation.units).label("member"),
            func.sum(allocation.settled_units).label("spent"),
        )
        .where(allocation.job_id.in_(ids))
        .group_by(allocation.job_id)
        .subquery()
    )
    settlement = aliased(CreditEntry)
    rows = db.execute(
        select(
            reservation,
            GenerationJob.request_type,
            sources.c.member,
            sources.c.spent,
            settlement.grant_available_delta,
        )
        .join(GenerationJob, GenerationJob.id == reservation.job_id)
        .outerjoin(sources, sources.c.job_id == reservation.job_id)
        .outerjoin(
            settlement,
            and_(
                settlement.user_id == user_id,
                settlement.kind == "generation_settle",
                settlement.reference_id == reservation.job_id,
            ),
        )
        .where(reservation.user_id == user_id, reservation.job_id.in_(ids))
    )
    result = {}
    for item, media, held, spent, grant_delta in rows:
        settled = item.status == "settled"
        total = item.settled_units if settled else item.units
        member = int((spent if settled else held) or 0)
        gift = item.grant_units - ((grant_delta or 0) if settled else 0)
        # A released reservation shows its original breakdown but no spend.
        charged = (item.settled_units or 0) if settled else 0
        result[item.job_id] = dict(
            kind="generation",
            media=media,
            status=item.status,
            reserved=item.units,
            charged=charged,
            member=member,
            gift=gift,
            permanent=total - member - gift if total is not None else None,
        )
    return result


def _entries(db, user_id, ids):
    if not ids:
        return {}
    entry, refund, order = CreditEntry, BillingRefund, BillingOrder
    rows = db.execute(
        select(entry, order.id, order.pack_name, refund.status)
        .outerjoin(refund, and_(entry.kind == "refund_reserve", entry.reference_id == refund.id))
        .outerjoin(
            order,
            and_(
                order.user_id == user_id,
                order.id
                == case((entry.kind == "purchase", entry.reference_id), else_=refund.order_id),
            ),
        )
        .where(entry.user_id == user_id, entry.id.in_(ids))
    )
    return {
        item.id: dict(
            kind=item.kind,
            order_id=order_id,
            name=name,
            status=status if order_id else None,
            available_delta=item.available_delta,
            reserved_delta=item.reserved_delta,
        )
        for item, order_id, name, status in rows
    }


def _terms(db, user_id, ids):
    if not ids:
        return {}
    moment = orders.now()
    return {
        term.order_id: dict(kind="membership", **memberships.term_view(term, order, moment))
        for term, order in db.execute(
            select(MembershipTerm, BillingOrder)
            .options(load_only(BillingOrder.id, BillingOrder.pack_name))
            .join(BillingOrder, BillingOrder.id == MembershipTerm.order_id)
            .where(
                MembershipTerm.user_id == user_id,
                BillingOrder.user_id == user_id,
                MembershipTerm.order_id.in_(ids),
            )
        )
    }


def page(db: Session, user_id: uuid.UUID, *, limit: int, before: str | None):
    cursor = _cursor(before)
    # Each indexed stream contributes at most one page. Hydrate only the winning IDs.
    streams = union_all(
        _slice(CreditEntry, CreditEntry.id, "entry", user_id, cursor, limit + 1),
        _slice(CreditReservation, CreditReservation.job_id, "job", user_id, cursor, limit + 1),
        _slice(MembershipTerm, MembershipTerm.order_id, "term", user_id, cursor, limit + 1),
    ).subquery()
    keys = db.execute(
        select(streams)
        .order_by(
            streams.c.at.desc(),
            streams.c.id.desc(),
            streams.c.source.desc(),
        )
        .limit(limit + 1)
    ).all()
    visible = keys[:limit]
    data = {
        source: read(db, user_id, [row.id for row in visible if row.source == source])
        for source, read in (("entry", _entries), ("term", _terms), ("job", _jobs))
    }
    next_cursor = None
    if len(keys) > limit:
        last = visible[-1]
        next_cursor = f"{last.at.isoformat()}~{last.id}~{last.source}"
    return {
        "items": [
            dict(
                id=f"{row.source}:{row.id}",
                source=row.source,
                created_at=row.at,
                **data[row.source][row.id],
            )
            for row in visible
            if row.id in data[row.source]
        ],
        "next": next_cursor,
    }
