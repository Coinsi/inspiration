"""Durable payment recovery. Run standalone in production or embedded for local installs."""

import logging
import signal
import sys
import uuid
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import timedelta
from itertools import zip_longest
from threading import Event, Thread

from sqlalchemy import and_, or_, select, update
from sqlalchemy.dialects.postgresql import insert

from app.core.database import SessionLocal
from app.models.billing import BillingOrder, BillingProvider, BillingRecovery, BillingRefund
from app.modules.billing import orders, refunds

logger = logging.getLogger(__name__)
BATCH_LIMIT = 32
PARALLELISM = 4
LEASE = timedelta(seconds=90)
STALE = timedelta(minutes=3)


def _due(db, timestamp):
    # Separate lanes prevent a failed gateway or a backlog of expired checkouts
    # starving fulfillment, other orders or refund recovery.
    paid = list(
        db.scalars(
            select(BillingOrder.id)
            .where(BillingOrder.status == "paid", BillingOrder.next_check_at <= timestamp)
            .order_by(BillingOrder.next_check_at, BillingOrder.id)
            .limit(BATCH_LIMIT)
        )
    )
    payments = list(
        db.scalars(
            select(BillingOrder.id)
            .where(
                # Indexed, bounded final scans. Paid, closed, and old expired orders
                # never have to be walked to discover the next pending payment.
                or_(
                    BillingOrder.status == "pending",
                    and_(
                        BillingOrder.closing_check_until.is_not(None),
                        BillingOrder.next_check_at <= BillingOrder.closing_check_until,
                    ),
                ),
                BillingOrder.next_check_at <= timestamp,
                or_(
                    BillingOrder.checkout_lease_until.is_(None),
                    BillingOrder.checkout_lease_until <= timestamp,
                ),
            )
            .order_by(BillingOrder.next_check_at, BillingOrder.id)
            .limit(BATCH_LIMIT)
        )
    )
    pending = list(
        db.scalars(
            select(BillingRefund.id)
            .join(BillingOrder, BillingOrder.id == BillingRefund.order_id)
            .join(BillingProvider, BillingProvider.id == BillingOrder.provider_id)
            .where(
                BillingRefund.status == "pending",
                BillingRefund.next_check_at <= timestamp,
                or_(BillingProvider.kind != "easypay", BillingRefund.attempted_at.is_(None)),
            )
            .order_by(BillingRefund.next_check_at, BillingRefund.id)
            .limit(BATCH_LIMIT)
        )
    )
    return [
        (lane, ident)
        for row in zip_longest(paid, pending, payments)
        for lane, ident in zip(("paid", "refund", "payment"), row, strict=True)
        if ident is not None
    ]


def _check(lane, ident, stop):
    if stop.is_set():
        return 0
    with SessionLocal() as db:
        try:
            check = refunds.check_refund if lane == "refund" else orders.check_order
            result = check(db, ident, worker=True)
            failed = bool(result.check_issue)
            db.commit()
            return int(failed)
        except Exception as exc:
            db.rollback()
            logger.warning("Billing %s failed id=%s error=%s", lane, ident, type(exc).__name__)
            # A failed credit/approval may roll back before the normal cooldown.
            # A conditional write leaves a concurrent successful callback untouched.
            model = BillingRefund if lane == "refund" else BillingOrder
            moment = orders.now()
            db.execute(
                update(model)
                .where(
                    model.id == ident,
                    model.next_check_at <= moment,
                    model.status == ("paid" if lane == "paid" else "pending"),
                )
                .values(next_check_at=moment + timedelta(minutes=2), check_issue="recovery_failed")
            )
            db.commit()
            return 1


def _claim(timestamp):
    token = uuid.uuid4()
    with SessionLocal() as db:
        values = dict(token=token, lease_until=timestamp + LEASE, heartbeat_at=timestamp)
        claimed = db.scalar(
            insert(BillingRecovery)
            .values(id=1, **values)
            .on_conflict_do_update(
                index_elements=[BillingRecovery.id],
                set_=values,
                where=or_(
                    BillingRecovery.lease_until.is_(None), BillingRecovery.lease_until <= timestamp
                ),
            )
            .returning(BillingRecovery.token)
        )
        db.commit()
        return claimed


def _beat(token, *, done=False, **stats):
    with SessionLocal() as db:
        moment = orders.now()
        if done:
            stats.update(finished_at=moment, token=None)
        result = db.execute(
            update(BillingRecovery)
            .where(BillingRecovery.id == 1, BillingRecovery.token == token)
            .values(heartbeat_at=moment, lease_until=None if done else moment + LEASE, **stats)
        )
        db.commit()
        return result.rowcount == 1


def reconcile_once(stop: Event | None = None, *, daily: bool = False) -> int:
    timestamp = orders.now()
    token = _claim(timestamp)
    if token is None:
        return 0
    stop = stop or Event()
    with SessionLocal() as db:
        tasks = _due(db, timestamp)
    errors = 0
    if tasks:
        with ThreadPoolExecutor(max_workers=PARALLELISM, thread_name_prefix="billing") as pool:
            pending = {pool.submit(_check, lane, ident, stop) for lane, ident in tasks}
            last = timestamp
            while pending:
                finished, pending = wait(pending, timeout=15, return_when=FIRST_COMPLETED)
                errors += sum(job.result() for job in finished)
                if stop.is_set() or (
                    orders.now() - last >= timedelta(seconds=15) and not _beat(token)
                ):
                    for job in pending:
                        job.cancel()
                    return 0
                if orders.now() - last >= timedelta(seconds=15):
                    last = orders.now()
    if daily and not stop.is_set():
        from app.modules.billing.finance import run_daily

        try:
            run_daily(SessionLocal, timestamp)
        except Exception as exc:
            errors += 1
            logger.warning("Daily billing audit failed error=%s", type(exc).__name__)
    _beat(token, done=True, checked=len(tasks), errors=errors)
    return len(tasks)


def _audit_loop(stop: Event):
    from app.modules.billing.finance import run_daily

    # A full statement may span many paginated provider requests. It must not
    # block payment checks, consume checkout threads or hold their leader lease.
    while not stop.is_set():
        try:
            run_daily(SessionLocal, orders.now())
        except Exception as exc:
            logger.warning("Daily billing audit failed error=%s", type(exc).__name__)
        stop.wait(60)


def run(stop: Event):
    audit_thread = Thread(target=_audit_loop, args=(stop,), daemon=True, name="billing-audit")
    audit_thread.start()
    try:
        while not stop.is_set():
            try:
                checked = reconcile_once(stop)
            except Exception as exc:
                checked = 0
                logger.warning("Billing polling failed error=%s", type(exc).__name__)
            stop.wait(1 if checked >= BATCH_LIMIT else 15)
    finally:
        stop.set()
        audit_thread.join(timeout=4)


def start():
    stop = Event()
    thread = Thread(target=run, args=(stop,), daemon=True, name="billing-reconcile")
    thread.start()

    def shutdown():
        stop.set()
        thread.join(timeout=8)

    shutdown.is_alive = thread.is_alive
    return shutdown


def healthy() -> bool:
    with SessionLocal() as db:
        row = db.get(BillingRecovery, 1)
        return bool(row and row.heartbeat_at and row.heartbeat_at > orders.now() - STALE)


if __name__ == "__main__":
    if "--health" in sys.argv:
        sys.exit(0 if healthy() else 1)
    logging.basicConfig(level=logging.INFO)
    shutdown_event = Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: shutdown_event.set())
    run(shutdown_event)
