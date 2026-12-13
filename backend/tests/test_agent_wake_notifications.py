"""Real PostgreSQL wake hints. Losing every hint must leave the outbox recoverable."""

# ruff: noqa: F811
import asyncio
import uuid
from contextlib import AsyncExitStack
from datetime import timedelta
from types import SimpleNamespace

import pytest
from psycopg import sql
from sqlalchemy import event, text

from app.core.config import settings
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionWake
from app.modules.harness import service, temporal_worker, wake, wake_listener
from tests.test_harness_temporal import create_temporal
from tests.test_media_workflow import studio  # noqa: F401


@pytest.fixture(autouse=True)
def destination(monkeypatch):
    monkeypatch.setattr(settings, "temporal_wake_listen", True)
    monkeypatch.setattr(settings, "temporal_task_queue", "test-" + uuid.uuid4().hex)


def test_hints_follow_commit_empty_payload_and_no_outbox_feedback_loop(studio, monkeypatch):
    sessions, _, rid = create_temporal(studio, monkeypatch)
    channel = wake.CHANNEL_PREFIX + settings.temporal_target[:wake.CHANNEL_LENGTH]
    with wake_listener._connection(sessions) as listener, sessions() as db:
        listener.execute(sql.SQL("LISTEN {}").format(sql.Identifier(channel)))

        def notices(timeout=0.12):
            events = listener.notifies(timeout=timeout, stop_after=1)
            return [(n.channel, n.payload) for n in events]

        run = db.get(ProductionRun, rid)
        wake.enqueue(db, run)
        assert not notices()
        db.rollback()
        assert not notices()
        run = db.get(ProductionRun, rid)
        statements = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: statements.append(a[2]))
        wake.enqueue(db, run)
        wake.enqueue(db, run)
        assert len(statements) == 2 and all("pg_notify" in s for s in statements)
        db.commit()
        assert notices(3) == [(channel, "")]
        assert not notices()
        signal, = wake.take(sessions)
        wake.settle(sessions, [(signal, None)])
        assert not notices()

        job = GenerationJob(
            project_id=run.project_id, created_by=run.created_by, target_id=uuid.uuid4(),
            provider="mock", status="succeeded",
            input_snapshot={"harness_origin": {"run_id": str(rid)}},
        )
        db.add(job)
        db.flush()
        wake.job_finished(job)
        db.commit()
        assert notices(3) == [(channel, "")]
        wake.enqueue(db, SimpleNamespace(id=rid, temporal_target="f" * 64))
        db.commit()
        assert not notices()
        assert not wake.take(sessions)


def test_poll_only_mode_uses_one_claim_and_next_timer_query(studio, monkeypatch):
    monkeypatch.setattr(settings, "temporal_wake_listen", False)
    sessions, _, rid = create_temporal(studio, monkeypatch)
    queries = []

    @event.listens_for(sessions.kw["bind"], "before_cursor_execute")
    def query(_conn, _cursor, statement, *_):
        queries.append(statement)

    with sessions() as db:
        wake.enqueue(db, db.get(ProductionRun, rid))
        db.commit()
    assert not any("pg_notify" in s for s in queries)
    now = service.now()
    queries.clear()
    (signal,), due = wake.take_batch(sessions, now=now)
    assert due is None and len(queries) == 1
    retry = wake.settle(sessions, [(signal, "Unavailable")], now=now)
    assert retry == now + timedelta(seconds=2)
    queries.clear()
    assert wake.take_batch(sessions, now=now) == ([], retry)
    assert len(queries) == 1
    (again,), _ = wake.take_batch(sessions, now=retry)
    assert again.token != signal.token


async def until(check, timeout=6):
    async with asyncio.timeout(timeout):
        while not check():
            await asyncio.sleep(0.025)


@pytest.mark.asyncio
async def test_one_listener_per_target_and_takeover_after_session_loss(studio, monkeypatch):
    _, sessions, _ = studio
    monkeypatch.setattr(wake_listener, "SWEEP_SECONDS", 0.25)
    monkeypatch.setattr(wake_listener, "RECONNECT_SECONDS", 10)
    pids = []
    original = wake_listener._connection

    def record(sessions):
        conn = original(sessions)
        pids.append(conn.info.backend_pid)
        return conn

    monkeypatch.setattr(wake_listener, "_connection", record)
    async with AsyncExitStack() as stack:
        leader = await stack.enter_async_context(wake_listener.watch(sessions))
        await until(lambda: leader.mode == "listening")
        other = await stack.enter_async_context(wake_listener.watch(sessions))
        await until(lambda: other.mode == "standby")
        with sessions() as db:
            # Only terminate our own disposable listener in the test database.
            assert db.scalar(text(
                "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid=:pid "
                "AND datname=current_database() AND application_name='inspiration-wake'"
            ), {"pid": pids[0]})
        await until(lambda: leader.mode == "polling" and other.mode == "listening")
        other.changed.clear()
        create_temporal(studio, monkeypatch)
        await until(other.changed.is_set)
    with sessions() as db:
        assert not db.scalar(text(
            "SELECT count(*) FROM pg_stat_activity WHERE pid=ANY(:pids) "
            "AND application_name='inspiration-wake'"
        ), {"pids": pids})


@pytest.mark.asyncio
async def test_idle_relay_wakes_on_commit_during_rpc_and_respects_retry_timer(studio, monkeypatch):
    _, sessions, _ = studio
    notices, calls, checks = [], [], []
    release = asyncio.Event()
    observed = wake_listener.Hints.publish
    take = wake.take_batch

    def announce(hints, mode):
        notices.append(mode)
        observed(hints, mode)

    def count(*args):
        checks.append(1)
        return take(*args)

    async def no_health(*_):
        await asyncio.Event().wait()

    monkeypatch.setattr(wake_listener.Hints, "publish", announce)
    monkeypatch.setattr(wake, "take_batch", count)
    monkeypatch.setattr(temporal_worker, "health_monitor", no_health)

    class Transport:
        async def start_workflow(self, *_, **options):
            calls.append((options["id"], service.now()))
            if len(calls) == 1:
                await release.wait()
            if len(calls) == 2:
                raise ConnectionError("temporary")

    task = asyncio.create_task(temporal_worker.relay(Transport(), sessions))
    try:
        await until(lambda: "listening" in notices and checks)
        await asyncio.sleep(0.15)
        count_before = len(checks)
        await asyncio.sleep(wake_listener.POLL_SECONDS * 2)
        assert len(checks) == count_before
        _, _, rid = create_temporal(studio, monkeypatch)
        await until(lambda: len(calls) == 1)
        with sessions() as db:
            wake.enqueue(db, db.get(ProductionRun, rid))
            db.commit()
        await until(lambda: len(notices) >= 3)
        release.set()
        await until(lambda: len(calls) >= 3, timeout=9)
        assert calls[2][1] - calls[1][1] >= timedelta(seconds=2)
        assert [key for key, _ in calls] == [temporal_worker.workflow_id(rid)] * 3
        with sessions() as db:
            def successful():
                db.expire_all()
                return db.get(ProductionWake, rid).attempts == 0

            await until(successful)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task


@pytest.mark.asyncio
async def test_relay_is_supervised_even_when_startup_raises_or_returns(monkeypatch, caplog):
    calls = []
    running = asyncio.Event()
    stopped = asyncio.Event()

    async def publisher(client, sessions, *, probe=None):
        calls.append((client, sessions))
        if len(calls) == 1:
            raise RuntimeError("private details from a disconnected database")
        if len(calls) == 2:
            return
        running.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    monkeypatch.setattr(temporal_worker, "relay", publisher)
    monkeypatch.setattr(temporal_worker, "RELAY_RESTART_DELAY", 0)
    task = asyncio.create_task(temporal_worker.supervise_relay(1, 2))
    try:
        await asyncio.wait_for(running.wait(), timeout=3)
        assert calls == [(1, 2)] * 3
        assert "RuntimeError" in caplog.text and "private details" not in caplog.text
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert stopped.is_set() and len(calls) == 3


@pytest.mark.asyncio
async def test_poller_success_cannot_mask_a_stuck_or_broken_outbox(monkeypatch):
    probes, marks = [], []
    progress = temporal_worker.DeliveryProgress()

    async def healthy(client, *, started):
        probes.append(started)
        return True

    def record(sessions, *, seen_at):
        marks.append(seen_at)

    monkeypatch.setattr(temporal_worker, "queue_health", healthy)
    monkeypatch.setattr(wake, "mark_healthy", record)
    monkeypatch.setattr(temporal_worker, "HEALTH_INTERVAL", 0.01)
    task = asyncio.create_task(temporal_worker.health_monitor(None, None, progress))
    try:
        await until(lambda: len(probes) >= 2)
        assert not marks and not any(probes)
        old = service.now() - timedelta(minutes=2)
        progress.last_sweep = old
        await until(lambda: probes[-1])
        before = len(probes)
        await until(lambda: len(probes) > before + 2)
        assert marks == [old]
        progress.last_sweep = service.now()
        await until(lambda: len(marks) == 2)
        assert marks == [old, progress.last_sweep]
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task


def test_delayed_heartbeat_cannot_rewind_a_healthy_peer(studio):
    from app.models.harness import ProductionWorker

    _, sessions, _ = studio
    now = service.now()
    wake.mark_healthy(sessions, seen_at=now)
    wake.mark_healthy(sessions, seen_at=now - timedelta(minutes=2))
    with sessions() as db:
        assert db.get(ProductionWorker, settings.temporal_target).seen_at == now


@pytest.mark.asyncio
async def test_container_waits_for_its_own_successful_sweep_and_write(monkeypatch, tmp_path):
    from app.core.temporal_probe import ContainerHeartbeat

    peer = ContainerHeartbeat(tmp_path / "peer")
    peer.publish(service.now())
    local = ContainerHeartbeat(tmp_path / "local")
    progress = temporal_worker.DeliveryProgress(probe=local)
    progress.last_sweep = service.now()
    probes, failures = [], []
    available = False
    can_write = False

    async def healthy(client, *, started):
        probes.append(started)
        return available

    def record(sessions, *, seen_at):
        if not can_write:
            failures.append(seen_at)
            raise ConnectionError

    monkeypatch.setattr(temporal_worker, "queue_health", healthy)
    monkeypatch.setattr(wake, "mark_healthy", record)
    monkeypatch.setattr(temporal_worker, "HEALTH_INTERVAL", 0.01)
    task = asyncio.create_task(temporal_worker.health_monitor(None, None, progress))
    try:
        await until(lambda: len(probes) > 1)
        assert peer.healthy() and not local.healthy() and not failures
        available = True
        await until(lambda: bool(failures))
        assert not local.healthy()
        can_write = True
        await until(local.healthy)
        # The poller may remain connected while the local outbox gets stuck.
        local.publish(service.now() - timedelta(seconds=46))
        before = len(probes)
        await until(lambda: len(probes) > before + 1)
        assert not local.healthy() and peer.healthy()
        local.path.write_text("corrupt", encoding="ascii")
        assert not local.healthy()
        progress.last_sweep = service.now()
        await until(local.healthy)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task


@pytest.mark.asyncio
async def test_relay_failure_and_shutdown_clear_the_local_mark(monkeypatch, tmp_path):
    from app.core.temporal_probe import ContainerHeartbeat

    local = ContainerHeartbeat(tmp_path / "own")
    restarts = []
    ready = asyncio.Event()

    async def publish(client, sessions, *, probe):
        assert not probe.healthy()
        probe.publish(service.now())
        restarts.append(1)
        if len(restarts) == 1:
            raise ConnectionError
        ready.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(temporal_worker, "relay", publish)
    monkeypatch.setattr(temporal_worker, "RELAY_RESTART_DELAY", 0)
    task = asyncio.create_task(temporal_worker.supervise_relay(1, 2, probe=local))
    try:
        await asyncio.wait_for(ready.wait(), 3)
        assert local.healthy()
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert not local.healthy() and len(restarts) == 2
