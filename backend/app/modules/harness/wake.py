"""PostgreSQL outbox for Temporal signals, coalesced by application run.

The row survives successful delivery as a low-frequency safety net. A signal
racing an in-flight RPC replaces the token and cannot be lost to an old ack.
No Temporal call is made inside an application transaction.
"""

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, literal_column, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import object_session

from app.core.config import settings
from app.models.harness import ProductionWake as Wake
from app.models.harness import ProductionWorker

BATCH = 32
REDRIVE = timedelta(hours=2)


def _reset():
    return dict(token=uuid.uuid4(), due_at=datetime.now(UTC), attempts=0, last_error=None)


def enqueue(db, run):
    """Called with the run locked, including at creation and manual retry."""
    values = dict(target=run.temporal_target, **_reset())
    db.execute(
        pg_insert(Wake)
        .values(run_id=run.id, **values)
        .on_conflict_do_update(index_elements=[Wake.run_id], set_=values)
    )


def job_finished(job):
    # Never load deferred snapshots for unrelated jobs. A durable workflow timer
    # also reconciles receipts from legacy, bulk and out-of-band writers.
    origin = (vars(job).get("input_snapshot") or {}).get("harness_origin") or {}
    if not isinstance(origin, dict) or not origin.get("run_id"):
        return
    db = object_session(job)
    if db is None:
        return
    try:
        run_id = uuid.UUID(str(origin["run_id"]))
    except ValueError:
        return
    # Update only. Inserting a missing FK here would lock the run in reverse
    # order while holding a generation_job lock (e.g. racing cancellation).
    db.execute(update(Wake).where(Wake.run_id == run_id).values(**_reset()))


def candidate_decided(db, work_id, change_id):
    """Signal all current waiters without taking a run lock beneath a work lock."""
    from app.models.harness import ProductionRun as Run
    from app.models.harness import ProductionTask as Task

    pointer = Task.state.op("#>>")(literal_column("'{waiting_candidate,change_id}'"))
    waiting = (
        select(Task.run_id)
        .join(Run, Run.id == Task.run_id)
        .where(
            Task.status == literal_column("'waiting_candidate'"),
            pointer == str(change_id), Run.work_id == work_id, Run.orchestrator == "temporal",
        )
    )
    # Update only, as in job_finished. No replacing an outbox that has been retired.
    db.execute(
        update(Wake).where(Wake.run_id.in_(waiting)).values(**_reset())
        .execution_options(synchronize_session=False)
    )


def retire(db, run_id):
    """Called only with the terminal run locked. A later retry upserts a fresh row."""
    db.execute(delete(Wake).where(Wake.run_id == run_id))


def take(sessions, *, limit=BATCH, now=None):
    now = now or datetime.now(UTC)
    due = (
        select(Wake.run_id)
        .where(Wake.target == settings.temporal_target, Wake.due_at <= now)
        .order_by(Wake.due_at, Wake.run_id)
        .limit(limit)
        .with_for_update(skip_locked=True)
    )
    with sessions() as db:
        rows = db.execute(
            update(Wake)
            .where(Wake.run_id.in_(due))
            # Renew the fence on every claim, including redelivery of the same
            # intent after a worker disappears. The key includes run_id.
            .values(
                due_at=now + timedelta(seconds=60), attempts=Wake.attempts + 1,
                token=uuid.uuid4(),
            )
            .returning(Wake.run_id, Wake.token, Wake.attempts)
            .execution_options(synchronize_session=False)
        ).all()
        db.commit()
        return rows


def settle(sessions, deliveries, *, now=None):
    """One batched, token-guarded write. Only bounded, non-sensitive error codes are recorded."""
    now = now or datetime.now(UTC)
    rows = []
    for delivery, error in deliveries:
        delay = timedelta(seconds=min(300, 2 ** min(delivery.attempts, 9))) if error else REDRIVE
        rows.append(
            dict(
                run_id=delivery.run_id,
                token=delivery.token,
                due_at=now + delay,
                attempts=delivery.attempts if error else 0,
                last_error=error,
            )
        )
    if not rows:
        return
    # UPDATE FROM VALUES won't resurrect retired/cascaded rows.
    from sqlalchemy import column, values

    fields = list(rows[0])
    batch = values(
        *(column(name, Wake.__table__.c[name].type) for name in fields), name="deliveries"
    ).data([tuple(row.values()) for row in rows])
    with sessions() as db:
        db.execute(
            update(Wake)
            .where(Wake.run_id == batch.c.run_id, Wake.token == batch.c.token)
            .values(due_at=batch.c.due_at, attempts=batch.c.attempts, last_error=batch.c.last_error)
            .execution_options(synchronize_session=False)
        )
        db.commit()


def mark_healthy(sessions):
    now = datetime.now(UTC)
    with sessions() as db:
        db.execute(
            pg_insert(ProductionWorker)
            .values(target=settings.temporal_target, seen_at=now)
            .on_conflict_do_update(index_elements=["target"], set_={"seen_at": now})
        )
        db.commit()
