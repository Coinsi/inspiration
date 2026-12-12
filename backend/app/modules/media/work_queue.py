"""Short SQL claims with renewable, per-item ownership for local media workers.

The model owns its processing status and checkpoints. A worker can only commit
while it holds the current token. PostgreSQL time determines expiry. A worker
that disappears leaves no global queue lock or database connection to reclaim.
"""

import logging
import threading
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import timedelta

from sqlalchemy import func, literal_column, or_, select, update
from sqlalchemy.orm import defer

from app.models.library import MediaVersion
from app.models.transcription import TranscriptionRun

LEASE = timedelta(minutes=3)
RENEW_SECONDS = 45
log = logging.getLogger(__name__)


class Reassigned(Exception):
    """An expired worker may not publish or mark another worker's item failed."""


@dataclass(frozen=True)
class Lease:
    model: type[MediaVersion] | type[TranscriptionRun]
    id: uuid.UUID
    token: uuid.UUID
    lost: threading.Event = field(default_factory=threading.Event)

    def owns(self):
        table = self.model
        return (
            table.id == self.id,
            table.status == "processing",
            table.work_token == self.token,
            table.work_expires_at > func.clock_timestamp(),
        )

    def lock(self, db):
        """Fence publication. Run inside the same transaction as the write."""
        table = self.model
        cancel = table.cancel_requested if table is TranscriptionRun else literal_column("false")
        result = db.scalar(
            select(cancel).select_from(table).where(*self.owns()).with_for_update()
            .execution_options(autoflush=False)
        )
        if result is None:
            raise Reassigned
        return result

    def renew(self, sessions):
        with sessions.begin() as db:
            return db.scalar(
                update(self.model).where(*self.owns())
                .values(work_expires_at=func.clock_timestamp() + LEASE,
                        updated_at=self.model.updated_at)
                .returning(self.model.id)
                .execution_options(synchronize_session=False)
            ) is not None

    @contextmanager
    def heartbeat(self, sessions):
        # Network reads, decoding and local inference do not own a connection.
        # The final guard remains mandatory even if the renewal thread is late.
        done = threading.Event()

        def renew():
            while not done.wait(RENEW_SECONDS):
                try:
                    if not self.renew(sessions):
                        self.lost.set()
                        return
                except Exception as exc:
                    log.warning("Media lease renewal for %s: %s", self.id, type(exc).__name__)

        thread = threading.Thread(target=renew, name="media-lease", daemon=True)
        thread.start()
        try:
            yield
        finally:
            done.set()
            thread.join(timeout=1)


def take(db, model, queue_key, ident=None):
    """One UPDATE RETURNING, skipping other replicas, including at restart."""
    # The local worker session never shares an identity map with a request.
    # Rechecks use current scalar projections instead of reloading full cues.
    db.expire_on_commit = False
    token = uuid.uuid4()
    eligible = select(model.id).where(
        model.status.in_((literal_column("'queued'"), literal_column("'processing'"))),
        or_(model.work_expires_at.is_(None), model.work_expires_at <= func.now()),
        # Respect maintenance and a pre-upgrade consumer holding the old lock.
        # This shared lock lasts only until the end of this claim transaction.
        select(func.pg_try_advisory_xact_lock_shared(queue_key)).scalar_subquery(),
    )
    if ident is not None:
        eligible = eligible.where(model.id == ident)
    eligible = eligible.order_by(model.created_at, model.id).limit(1).with_for_update(
        skip_locked=True
    )
    statement = (
        update(model)
        .where(model.id == eligible.scalar_subquery())
        .values(
            work_token=token, work_expires_at=func.now() + LEASE, status="processing", error=None
        )
        .returning(model)
        .execution_options(synchronize_session=False, populate_existing=True)
    )
    if model is MediaVersion:
        statement = statement.options(defer(MediaVersion.chunk_hashes))
    else:
        statement = statement.options(
            defer(TranscriptionRun.cues), defer(TranscriptionRun.raw_cues)
        )
    row = db.scalar(statement)
    db.commit()
    if row:
        return row, Lease(model, row.id, token)
    return None


def release(row, status, error=None):
    row.status, row.error = status, error
    row.work_token = row.work_expires_at = None


def start(name, concurrency, run_once, *, idle=None):
    """A single idle scanner per process. Successful claims wake peer workers."""
    stop = threading.Event()
    signals = [threading.Event() for _ in range(concurrency)]

    def loop(index):
        ready = signals[index]
        wake_next = signals[(index + 1) % concurrency].set
        while not stop.is_set():
            if index:
                ready.wait()
                ready.clear()
                if stop.is_set():
                    break
            try:
                if run_once(stop.is_set, claimed=wake_next):
                    ready.set()
                    continue
                if not index and idle and not stop.is_set() and idle(stop.is_set):
                    continue
            except Exception as exc:
                log.warning("%s queue unavailable: %s", name, type(exc).__name__)
            if not index:
                stop.wait(2)

    threads = [
        threading.Thread(target=loop, args=(i,), name=f"{name}-queue-{i}", daemon=True)
        for i in range(concurrency)
    ]
    for thread in threads:
        thread.start()

    def shutdown():
        stop.set()
        for signal in signals:
            signal.set()
        deadline = time.monotonic() + 5
        for thread in threads:
            thread.join(timeout=max(0, deadline - time.monotonic()))

    shutdown.is_alive = lambda: all(t.is_alive() for t in threads)
    return shutdown
