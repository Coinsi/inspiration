"""Low-latency hints for the durable Temporal outbox.

Only one connection per destination listens. All other relays keep sweeping and
can deliver concurrently. The session lock elects a listener, never a task owner.
"""

import asyncio
import logging
import threading
from contextlib import asynccontextmanager
from datetime import UTC, datetime

import psycopg
from psycopg import sql

from app.core.config import settings
from app.modules.harness import wake

log = logging.getLogger(__name__)

POLL_SECONDS = 0.75
SWEEP_SECONDS = 15
RECONNECT_SECONDS = 10


def _connection(sessions):
    # A dedicated direct connection. Never return a LISTEN or a session-level
    # lock to the SQLAlchemy pool. Avoid building or logging a DSN string.
    engine = sessions.kw["bind"]
    args, kwargs = engine.dialect.create_connect_args(engine.url)
    kwargs.update(autocommit=True, connect_timeout=5, application_name="inspiration-wake")
    return psycopg.connect(*args, **kwargs)


def _subscribe(conn, channel, stop, publish):
    standby = False
    with conn.cursor() as cursor:
        while not stop.is_set():
            cursor.execute("SELECT pg_try_advisory_lock(91359, hashtext(%s))", (channel,))
            if cursor.fetchone()[0]:
                break
            if not standby:
                publish("standby")
                standby = True
            if stop.wait(SWEEP_SECONDS):
                return
        if stop.is_set():
            return
        cursor.execute(sql.SQL("LISTEN {}").format(sql.Identifier(channel)))
    # LISTEN is now committed. Always sweep after subscribing to cover the gap.
    publish("listening")
    while not stop.is_set():
        # A bounded client-side socket wait. No queries or open transactions.
        notices = list(conn.notifies(timeout=0.5, stop_after=1))
        if notices:
            publish("listening")


def _watch(sessions, channel, stop, publish):
    while not stop.is_set():
        try:
            with _connection(sessions) as conn:
                _subscribe(conn, channel, stop, publish)
        except Exception as exc:
            if stop.is_set():
                return
            publish("polling")
            log.warning("Temporal wake listener disconnected (%s)", type(exc).__name__)
            if stop.wait(RECONNECT_SECONDS):
                return


class Hints:
    def __init__(self):
        self.changed = asyncio.Event()
        self.mode = "polling"

    def publish(self, mode):
        self.mode = mode
        self.changed.set()

    async def wait(self, next_due):
        delay = POLL_SECONDS if self.mode == "polling" else SWEEP_SECONDS
        if next_due is not None:
            delay = min(delay, (next_due - datetime.now(UTC)).total_seconds())
        if delay > 0 and not self.changed.is_set():
            try:
                async with asyncio.timeout(delay):
                    await self.changed.wait()
            except TimeoutError:
                pass


@asynccontextmanager
async def watch(sessions):
    hints = Hints()
    if not settings.temporal_wake_listen:
        yield hints
        return
    # Sync psycopg in a dedicated thread also works with Windows' Proactor loop.
    loop = asyncio.get_running_loop()
    stop = threading.Event()
    channel = wake.CHANNEL_PREFIX + settings.temporal_target[:wake.CHANNEL_LENGTH]

    def signal(mode):
        if not stop.is_set():
            loop.call_soon_threadsafe(hints.publish, mode)

    thread = threading.Thread(
        target=_watch, args=(sessions, channel, stop, signal), name="temporal-listener", daemon=True
    )
    thread.start()
    try:
        yield hints
    finally:
        stop.set()
        await asyncio.to_thread(thread.join, 2)
