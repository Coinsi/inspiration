"""PostgreSQL outbox for Temporal signals, coalesced by application run.

The row survives successful delivery as a low-frequency safety net. A signal
racing an in-flight RPC replaces the token and cannot be lost to an old ack.
No Temporal call is made inside an application transaction.
"""

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, func, literal, literal_column, select, true, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import object_session

from app.core.config import settings
from app.models.harness import ProductionWake as Wake
from app.models.harness import ProductionWorker

BATCH = 32
CHANNEL_PREFIX = "inspiration_wake_"
CHANNEL_LENGTH = 40
REDRIVE = timedelta(hours=2)


def _reset():
    return dict(token=uuid.uuid4(), due_at=datetime.now(UTC), attempts=0, last_error=None)


def _send(db, statement):
    # Transactional, empty notice, one per destination even when a change
    # wakes many runs. The outbox row and its token remain authoritative.
    if settings.temporal_wake_listen:
        channel = literal(CHANNEL_PREFIX).concat(func.substr(Wake.target, 1, CHANNEL_LENGTH))
        statement = statement.returning(func.pg_notify(channel, ""))
    db.execute(statement)


def enqueue(db, run):
    """Called with the run locked, including at creation and manual retry."""
    enqueue_many(db, [run])


def enqueue_many(db, runs):
    """One token per locked run. Stale acknowledgements cannot retire newer intents."""
    rows = [
        dict(run_id=run.id, target=run.temporal_target, **_reset())
        for run in runs
    ]
    if not rows:
        return
    statement = pg_insert(Wake).values(rows)
    _send(
        db, statement.on_conflict_do_update(
            index_elements=[Wake.run_id],
            set_={key: statement.excluded[key] for key in rows[0] if key != "run_id"},
        )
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
    _send(db, update(Wake).where(Wake.run_id == run_id).values(**_reset()))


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
    _send(
        db, update(Wake).where(Wake.run_id.in_(waiting)).values(**_reset())
        .execution_options(synchronize_session=False)
    )


def import_finished(db, version_id):
    """Wake exact waiters in the same transaction as the final library state."""
    from app.models.harness import ProductionTask as Task

    pointer = Task.state.op("#>>")(literal_column("'{waiting_import_id}'"))
    waiting = select(Task.run_id).where(
        Task.status == literal_column("'waiting_import'"), pointer == str(version_id),
    )
    _send(
        db, update(Wake).where(Wake.run_id.in_(waiting)).values(**_reset())
        .execution_options(synchronize_session=False)
    )


def transcription_finished(db, transcription_id):
    """Don’t poll the full draft on every chunk. Wake on final state only."""
    from app.models.harness import ProductionTask as Task

    pointer = Task.state.op("#>>")(literal_column("'{waiting_transcription_id}'"))
    waiting = select(Task.run_id).where(
        Task.status == literal_column("'waiting_transcription'"),
        pointer == str(transcription_id),
    )
    _send(
        db, update(Wake).where(Wake.run_id.in_(waiting)).values(**_reset())
        .execution_options(synchronize_session=False)
    )


def retire(db, run_id):
    """Called only with the terminal run locked. A later retry upserts a fresh row."""
    db.execute(delete(Wake).where(Wake.run_id == run_id))


def take(sessions, *, limit=BATCH, now=None):
    rows, _ = take_batch(sessions, limit=limit, now=now)
    return rows


def take_batch(sessions, *, limit=BATCH, now=None):
    """Claim a batch and get the next timer in the same database round trip."""
    now = now or datetime.now(UTC)
    due = (
        select(Wake.run_id)
        .where(Wake.target == settings.temporal_target, Wake.due_at <= now)
        .order_by(Wake.due_at, Wake.run_id)
        .limit(limit)
        .with_for_update(skip_locked=True)
    )
    claimed = (
        update(Wake)
        .where(Wake.run_id.in_(due))
        # Generate in PostgreSQL so each row has a distinct claim, even
        # when a whole batch is redelivered after a worker disappears.
        .values(
            due_at=now + timedelta(seconds=60),
            attempts=Wake.attempts + 1,
            token=func.gen_random_uuid(),
        )
        .returning(Wake.run_id, Wake.token, Wake.attempts)
        .cte("claimed")
    )
    # ix_production_wake_target_due covers the next future retry. Skip due
    # rows being claimed by peers. Preserve the timer even on an empty batch.
    timer = (
        select(func.min(Wake.due_at).label("next_due"))
        .where(Wake.target == settings.temporal_target, Wake.due_at > now)
        .subquery()
    )
    with sessions() as db:
        rows = db.execute(
            select(claimed, timer.c.next_due).select_from(timer.outerjoin(claimed, true()))
        ).all()
        db.commit()
        return (rows if rows[0].run_id else []), rows[0].next_due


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
    return min(row["due_at"] for row in rows)


def mark_healthy(sessions, *, seen_at=None):
    now = seen_at or datetime.now(UTC)
    with sessions() as db:
        db.execute(
            pg_insert(ProductionWorker)
            .values(target=settings.temporal_target, seen_at=now)
            .on_conflict_do_update(
                index_elements=["target"], set_={"seen_at": now},
                where=ProductionWorker.seen_at < now,
            )
        )
        db.commit()
