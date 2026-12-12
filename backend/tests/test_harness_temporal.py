"""Scheduler ownership, at-least-once signals and durable workflow behavior."""

import asyncio
import os
import uuid
from datetime import timedelta

import pytest
from sqlalchemy import func, select

from app.core.config import settings
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask, ProductionWake
from app.modules.harness import runtime, scheduler, schemas, service, wake
from app.modules.harness.temporal_activities import dispatch_run, inspect_run
from tests.test_harness_context import context
from tests.test_harness_runtime import command
from tests.test_media_workflow import studio  # noqa: F401


def create_temporal(fixture, monkeypatch):
    _, sessions, ids = fixture
    monkeypatch.setattr(settings, "production_orchestrator", "temporal")
    data = schemas.Create(goal="私密的项目说明", request_key=uuid.uuid4(), engine="mock")
    with sessions() as db:
        run_id = service.create(db, context(db, ids), data)["id"]
        db.commit()
    monkeypatch.setattr(settings, "production_orchestrator", "local")
    with sessions() as db:
        assert service.create(db, context(db, ids), data)["orchestrator"] == "temporal"
    return sessions, ids, run_id


def test_wakes_coalesce_and_stale_ack_cannot_consume_new_intent(studio, monkeypatch):  # noqa: F811
    sessions, ids, rid = create_temporal(studio, monkeypatch)
    (first,) = wake.take(sessions)
    assert not wake.take(sessions)
    with sessions() as db:
        assert rid not in scheduler.candidates(db)
        assert service.claim(db, rid) is None
        command(db, ids, rid, "pause")
        db.rollback()
    assert not wake.take(sessions)
    with sessions() as db:
        command(db, ids, rid, "pause")
        db.commit()
    wake.settle(sessions, [(first, None)])
    (second,) = wake.take(sessions)
    assert second.token != first.token
    wake.settle(sessions, [(second, "Unavailable")])
    assert not wake.take(sessions)
    later = service.now() + timedelta(seconds=10)
    (again,) = wake.take(sessions, now=later)
    assert again.attempts == 2 and again.token != second.token
    wake.settle(sessions, [(again, None)], now=later)
    # A delayed failure from an expired RPC cannot overwrite a successful retry.
    wake.settle(sessions, [(second, "Unavailable")], now=later)
    assert not wake.take(sessions, now=later + timedelta(minutes=1))
    assert wake.take(sessions, now=later + wake.REDRIVE)
    assert not inspect_run(sessions, rid)["ready"]
    assert not dispatch_run(sessions, rid)
    with sessions() as db:
        command(db, ids, rid, "cancel")
        db.commit()
    assert inspect_run(sessions, rid) == {"status": "canceled", "terminal": True}
    with sessions() as db:
        assert not db.get(ProductionWake, rid)


@pytest.mark.parametrize(
    ("option", "other"),
    [("temporal_namespace", "another"), ("temporal_task_queue", "another"),
     ("temporal_address", "another:7233")],
)
def test_temporal_destinations_are_isolated(studio, monkeypatch, option, other):  # noqa: F811
    from app.core import database, health
    from app.models.harness import ProductionWorker

    monkeypatch.setattr(settings, "temporal_cluster_id", "")
    sessions, ids, rid = create_temporal(studio, monkeypatch)
    monkeypatch.setattr(database, "SessionLocal", sessions)
    key = settings.temporal_target
    wake.mark_healthy(sessions)
    assert health.temporal_ready()
    with monkeypatch.context() as changed:
        changed.setattr(settings, option, other)
        assert settings.temporal_target != key
        assert not health.temporal_ready()
        assert not wake.take(sessions)
        assert inspect_run(sessions, rid)["status"] == "absent"
        assert not dispatch_run(sessions, rid)
        # User still controls an old run through the updated API.
        with sessions() as db:
            command(db, ids, rid, "pause")
            db.commit()
        assert not wake.take(sessions)
        wake.mark_healthy(sessions)
        with sessions() as db:
            assert db.scalar(select(func.count()).select_from(ProductionWorker)) == 2
            assert db.get(ProductionWake, rid).target == key
            assert db.get(ProductionRun, rid).temporal_target == key
            assert db.scalar(select(func.count()).select_from(ProductionAttempt)) == 0
    (delivery,) = wake.take(sessions)
    assert delivery.run_id == rid and inspect_run(sessions, rid)["status"] == "paused"


def test_temporal_dns_and_credential_rotation(monkeypatch):
    monkeypatch.setattr(settings, "temporal_cluster_id", "one-logical-cluster")
    target = settings.temporal_target
    monkeypatch.setattr(settings, "temporal_address", "replacement:7233")
    monkeypatch.setattr(settings, "temporal_api_key", "rotated")
    assert settings.temporal_target == target


def test_lost_scheduler_does_not_replay_decided_actions(studio, monkeypatch):  # noqa: F811
    sessions, _, rid = create_temporal(studio, monkeypatch)
    assert inspect_run(sessions, rid)["ready"] == 1
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(ProductionAttempt)) == 0
        ticket = service.claim(db, rid, orchestrator="temporal")
        db.commit()
        assert runtime.prepare(db, ticket) is not None
        db.commit()
        assert runtime.prepare(db, ticket) is None
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        task.lease_expires_at = service.now() - timedelta(seconds=1)
        db.commit()
    assert inspect_run(sessions, rid)["ready"] == 1
    with sessions() as db:
        assert runtime.prepare(db, ticket) is None
        assert db.get(ProductionAttempt, uuid.UUID(ticket["attempt_id"])).status == "reconciled"
    assert dispatch_run(sessions, rid)
    assert dispatch_run(sessions, rid)
    assert dispatch_run(sessions, rid)
    assert inspect_run(sessions, rid)["status"] == "succeeded"
    assert not dispatch_run(sessions, rid)


@pytest.mark.asyncio
@pytest.mark.skipif(not os.getenv("TEMPORAL_TEST_CLI"), reason="Set TEMPORAL_TEST_CLI for real SDK")
async def test_signal_restart_continue_and_replay(studio, monkeypatch, tmp_path):  # noqa: F811
    from temporalio.testing import WorkflowEnvironment

    from app.modules.harness.replay import ReplayError, replay_run
    from app.modules.harness.temporal_flow import ProductionFlow
    from app.modules.harness.temporal_worker import pump, queue_health, workers, workflow_id

    sessions, ids, rid = create_temporal(studio, monkeypatch)
    with sessions() as db:
        command(db, ids, rid, "pause")
        db.commit()
    async with await WorkflowEnvironment.start_local(
        dev_server_startup_timeout=timedelta(seconds=45),
        dev_server_existing_path=os.environ["TEMPORAL_TEST_CLI"],
        dev_server_database_filename=str(tmp_path / "workflow.db"),
    ) as env:
        client = env.client
        assert not await queue_health(client)
        handle = await client.start_workflow(
            ProductionFlow.run,
            args=[str(rid), 3],
            id=workflow_id(rid),
            task_queue=settings.temporal_task_queue,
        )
        async with workers(client, sessions, enable_relay=False):
            for _ in range(100):
                if (await handle.query(ProductionFlow.progress))["status"] == "paused":
                    break
                await asyncio.sleep(0.1)
            else:
                pytest.fail("Workflow did not park")
            async with asyncio.timeout(20):
                while not await queue_health(client):
                    await asyncio.sleep(0.25)
        # Replaying a parked workflow must neither signal nor dispatch.
        paused = await replay_run(rid, client=client)
        assert paused["replayed"] == 1
        assert paused["retained_histories"][0]["status"] == "RUNNING"
        with sessions() as db:
            assert db.get(ProductionRun, rid).status == "paused"
            assert not db.scalar(select(func.count()).select_from(ProductionAttempt))
        # Commit user input while both workers are down. A duplicated signal
        # must wake the same chain, no second production attempt is authorized.
        with sessions() as db:
            command(db, ids, rid, "resume")
            db.commit()
        assert await pump(client, sessions) == 1
        await handle.signal(ProductionFlow.wake)
        async with workers(client, sessions, enable_relay=False):
            assert await asyncio.wait_for(handle.result(), 60) == "succeeded"
        first = client.get_workflow_handle(handle.id, run_id=handle.first_execution_run_id)
        history = await first.fetch_history()
        assert "私密" not in history.to_json()
        assert "lease_token" not in history.to_json()
        assert (await handle.describe()).run_id != handle.first_execution_run_id
        async with asyncio.timeout(15):
            while len([r async for r in client.list_workflows()]) < 2:
                await asyncio.sleep(0.1)
        report = await replay_run(rid, client=client)
        assert report["replayed"] >= 2
        timing = report["coordinator"]
        assert timing["started"] >= timing["completed"] >= report["replayed"]
        assert min(timing["longest_queue_ms"], timing["longest_execution_ms"]) >= 0
        assert report["events"] > len(history.events)
        assert report["retained_histories"][0]["execution"] == handle.first_execution_run_id
        assert report["retained_histories"][-1]["status"] == "COMPLETED"
        with pytest.raises(ReplayError, match="Too many"):
            await replay_run(rid, client=client, limit=1)
        monkeypatch.setattr(settings, "temporal_task_queue", "other")
        with pytest.raises(ReplayError, match="destination"):
            await replay_run(rid, client=client)
    with sessions() as db:
        assert db.get(ProductionRun, rid).status == "succeeded"
        assert db.scalar(select(func.count()).select_from(ProductionAttempt)) == 3
        assert db.get(ProductionWake, rid) is None


@pytest.mark.asyncio
@pytest.mark.skipif(
    not os.getenv("TEMPORAL_TEST_SERVER"), reason="Set TEMPORAL_TEST_SERVER to time-skipping binary"
)
async def test_week_of_timers_keeps_one_identity_across_histories():
    """Actual Temporal timers with synthetic activity responses, no system clock changes."""
    from temporalio import activity
    from temporalio.testing import WorkflowEnvironment
    from temporalio.worker import Worker

    from app.modules.harness.temporal_flow import ProductionFlow

    rid = str(uuid.uuid4())
    checks = 0

    @activity.defn(name="production.inspect.v1")
    async def parked(run_id: str) -> dict:
        nonlocal checks
        assert run_id == rid
        checks += 1
        if checks > 7 * 24:
            return {"status": "succeeded", "terminal": True}
        return {
            "status": "needs_attention",
            "terminal": False,
            "parallel": 2,
            "ready": 0,
            "delay": 3600,
        }

    async with await WorkflowEnvironment.start_time_skipping(
        test_server_startup_timeout=timedelta(seconds=45),
        test_server_existing_path=os.environ["TEMPORAL_TEST_SERVER"],
    ) as env:
        async with Worker(
            env.client, task_queue="test-clock", workflows=[ProductionFlow], activities=[parked]
        ):
            start = await env.get_current_time()
            handle = await env.client.start_workflow(
                ProductionFlow.run, args=[rid, 32], id=rid, task_queue="test-clock"
            )
            assert await asyncio.wait_for(handle.result(), 120) == "succeeded"
            elapsed = await env.get_current_time() - start
            assert elapsed >= timedelta(days=7)
            assert (await handle.describe()).run_id != handle.first_execution_run_id
            assert checks == 169


@pytest.mark.asyncio
async def test_relay_delivers_while_health_service_is_blocked(studio, monkeypatch):  # noqa: F811
    from temporalio.service import RPCError, RPCStatusCode

    from app.modules.harness import temporal_worker

    sessions, _, rid = create_temporal(studio, monkeypatch)
    checking, sent, closed = asyncio.Event(), asyncio.Event(), asyncio.Event()

    class Transport:
        namespace = "default"

        @property
        def workflow_service(self):
            return self

        async def describe_task_queue(self, request, *, timeout, retry):
            assert request.namespace == self.namespace
            assert request.task_queue.name.startswith(settings.temporal_task_queue)
            checking.set()
            assert timeout.total_seconds() > 0 and retry
            try:
                await asyncio.Event().wait()
            finally:
                closed.set()

        async def start_workflow(self, fn, *, args, **kwargs):
            assert kwargs["start_signal"] == "wake" and args == [str(rid), 128]
            assert kwargs["task_timeout"].total_seconds() == 30
            await checking.wait()
            sent.set()
            raise RPCError("private details", RPCStatusCode.UNAVAILABLE, b"")

    task = asyncio.create_task(temporal_worker.relay(Transport(), sessions))
    try:
        async with asyncio.timeout(5):
            await sent.wait()
            while True:
                with sessions() as db:
                    error = db.get(ProductionWake, rid).last_error
                if error:
                    break
                await asyncio.sleep(0.05)
        assert error == "RPCError.UNAVAILABLE"
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert closed.is_set()


@pytest.mark.asyncio
@pytest.mark.skipif(not os.getenv("TEMPORAL_TEST_SERVER"), reason="Needs Temporal's test clock")
async def test_week_of_real_inspections_and_worker_restart_preserves_question(studio, monkeypatch):  # noqa: F811
    """Only time and model responses are simulated. All run/lease/activity writes are real."""
    from temporalio.testing import WorkflowEnvironment

    from app.modules.harness import kernel
    from app.modules.harness.temporal_flow import ProductionFlow
    from app.modules.harness.temporal_worker import pump, workers, workflow_id

    calls = []

    def decision(_config, packet, _media):
        calls.append(packet.get("answer"))
        if not packet.get("answer"):
            return {"kind": "question", "message": "Which version?"}
        return {"kind": "finish", "message": "Use " + packet["answer"]}

    # The Java test clock does not expire a sticky task after a worker exits.
    # Require full history replay here. The real server test uses sticky workers.
    from functools import partial

    from app.modules.harness import temporal_worker

    monkeypatch.setattr(
        temporal_worker, "Worker", partial(temporal_worker.Worker, max_cached_workflows=0)
    )
    sessions, ids, rid = create_temporal(studio, monkeypatch)
    monkeypatch.setitem(kernel._KERNELS, "mock", decision)
    async with await WorkflowEnvironment.start_time_skipping(
        test_server_startup_timeout=timedelta(seconds=45),
        test_server_existing_path=os.environ["TEMPORAL_TEST_SERVER"]
    ) as env:
        client = env.client
        handle = await client.start_workflow(
            ProductionFlow.run,
            args=[str(rid), 40],
            id=workflow_id(rid),
            task_queue=settings.temporal_task_queue,
        )
        async with workers(client, sessions, enable_relay=False):
            async with asyncio.timeout(60):
                while (await handle.query(ProductionFlow.progress))["status"] != "needs_attention":
                    await asyncio.sleep(0.1)
            start = await env.get_current_time()
            with sessions() as db:
                run = db.get(ProductionRun, rid)
                before = run.active_elapsed_ms
                assert service.tasks(db, run)[0].status == "waiting_input"
            # Inspect the same application run hourly through several history rollovers.
            async with asyncio.timeout(240):
                for _ in range(7):
                    await env.sleep(timedelta(days=1, minutes=1))
                    progress = await handle.query(ProductionFlow.progress)
                    assert progress["status"] == "needs_attention"
            assert (await env.get_current_time()) - start >= timedelta(days=7)
            assert (await handle.describe()).run_id != handle.first_execution_run_id
            assert (await handle.query(ProductionFlow.progress))["in_flight"] == 0
        with sessions() as db:
            run = db.get(ProductionRun, rid)
            assert run.active_elapsed_ms == before
            assert run.status == "needs_attention"
            assert calls == [None]
            command(db, ids, rid, "reply", message="version B")
            db.commit()
        assert await pump(client, sessions) == 1
        await handle.signal(ProductionFlow.wake)
        async with workers(client, sessions, enable_relay=False):
            # Advance only the parked workflow. Drain real DB activities at normal speed.
            with env.auto_time_skipping_disabled():
                run_id = (await handle.describe()).run_id
                current = client.get_workflow_handle(handle.id, run_id=run_id)
                try:
                    async with asyncio.timeout(35):
                        while (await current.describe()).status.name == "RUNNING":
                            await asyncio.sleep(0.1)
                        result = await current.result()
                except (TimeoutError, RuntimeError) as exc:
                    history = await current.fetch_history()
                    from temporalio.api.enums.v1 import EventType
                    events = [EventType.Name(e.event_type) for e in history.events[-12:]]
                    with sessions() as db:
                        run = db.get(ProductionRun, rid)
                        active = [(t.status, t.error.get("code")) for t in service.tasks(db, run)]
                        raise AssertionError((run.status, active, calls, events)) from exc
                assert result == "succeeded"
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        assert service.tasks(db, run)[0].result["message"] == "Use version B"
        assert calls == [None, "version B"]
        assert db.scalar(select(func.count()).select_from(ProductionAttempt)) == 2
        assert db.get(ProductionWake, rid) is None
