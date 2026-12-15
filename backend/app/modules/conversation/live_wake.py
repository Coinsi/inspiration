"""Coalesce preview wakeups across connections. No content or authority on the channel."""

import asyncio
import logging
import threading
from contextlib import contextmanager

import psycopg
from psycopg import sql

CHANNEL = "inspiration_conversation_preview_v1"
log = logging.getLogger(__name__)


class PreviewHints:
    """At most one unpooled LISTEN connection per API process while SSE is in use.

    A sync listener also works on Windows' ProactorEventLoop. A missed hint,
    interrupted connection or unsupported pooler falls back to normal probes.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._targets = {}
        self._thread = None
        self._idle = threading.Event()
        self.listening = threading.Event()

    @contextmanager
    def watch(self, sessions, conversation_id):
        key = str(conversation_id)
        pulse = asyncio.Event()
        with self._lock:
            self._targets.setdefault(key, {})[pulse] = asyncio.get_running_loop()
            self._idle.clear()
            if self._thread is None:
                self._thread = threading.Thread(
                    target=self._run, args=(sessions,), name="conversation-previews", daemon=True
                )
                self._thread.start()
        try:
            yield pulse
        finally:
            with self._lock:
                del self._targets[key][pulse]
                if not self._targets[key]:
                    del self._targets[key]
                if not self._targets:
                    self._idle.set()

    def _run(self, sessions):
        while True:
            with self._lock:
                if not self._targets:
                    self._thread = None
                    return
            try:
                engine = sessions.kw["bind"]
                args, options = engine.dialect.create_connect_args(engine.url)
                options.update(autocommit=True, connect_timeout=4, application_name="chat-previews")
                with psycopg.connect(*args, **options) as conn:
                    conn.execute(sql.SQL("LISTEN {}").format(sql.Identifier(CHANNEL)))
                    self.listening.set()
                    while not self._idle.is_set():
                        for notice in conn.notifies(timeout=0.5, stop_after=1):
                            with self._lock:
                                targets = tuple(self._targets.get(notice.payload, {}).items())
                            for signal, loop in targets:
                                try:
                                    loop.call_soon_threadsafe(signal.set)
                                except RuntimeError:  # client event loop already closed
                                    pass
            except Exception as exc:
                self.listening.clear()
                log.warning("Preview hints unavailable (%s), polling", type(exc).__name__)
                self._idle.wait(10)
            finally:
                self.listening.clear()


hints = PreviewHints()
