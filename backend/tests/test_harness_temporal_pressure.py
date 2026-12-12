"""Temporal queue pressure and worker isolation, using disposable test servers."""

# ruff: noqa: F811
import asyncio
import os
import threading
from datetime import timedelta

import pytest
from sqlalchemy import func, select

from app.core.config import settings
from app.models.harness import ProductionAttempt, ProductionRun
from app.modules.harness import kernel, service
from app.modules.harness.temporal_activities import Activities, dispatch_run, inspect_run
from app.modules.harness.temporal_flow import ProductionFlow
from app.modules.harness.temporal_worker import pump, workers, workflow_id
from tests.test_harness_runtime import command, plan, seeded
from tests.test_harness_temporal import create_temporal
from tests.test_media_workflow import studio  # noqa: F401


def test_readiness_respects_other_runs_and_admission_rechecks_after_queueing(studio):
    specs = plan(*[(f"shot{i}", {}) for i in range(6)])
    sessions, ids, rid = seeded(studio, specs, max_parallel=6)
    _, _, competing = seeded(studio, specs)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        run.orchestrator = "temporal"
        run.temporal_target = settings.temporal_target
        db.commit()
    assert inspect_run(sessions, rid)["ready"] == settings.production_user_concurrency
    with sessions() as db:
        for _ in range(settings.production_user_concurrency - 1):
            assert service.claim(db, competing)
        db.commit()
    assert inspect_run(sessions, rid)["ready"] == 1
    with sessions() as db:
        assert service.claim(db, competing)
        db.commit()
    assert not dispatch_run(sessions, rid)
    report = inspect_run(sessions, rid)
    assert report["ready"] == 0 and 10 <= report["delay"] <= 20
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(ProductionAttempt)) == 3
        command(db, ids, competing, "cancel")
        db.commit()
    assert inspect_run(sessions, rid)["ready"] == settings.production_user_concurrency


async def progress(handle, predicate):
    async with asyncio.timeout(20):
        while True:
            result = await handle.query(ProductionFlow.progress)
            if predicate(result):
                return
            await asyncio.sleep(0.1)


@pytest.mark.asyncio
@pytest.mark.skipif(not os.getenv("TEMPORAL_TEST_CLI"), reason="Needs a Temporal CLI binary")
@pytest.mark.parametrize("rollover", [256, 1])
async def test_cancellation_does_not_wait_for_offline_action_queue(studio, monkeypatch, rollover):
    from temporalio.testing import WorkflowEnvironment
    from temporalio.worker import Replayer, Worker

    sessions, ids, rid = create_temporal(studio, monkeypatch)
    async with await WorkflowEnvironment.start_local(
        dev_server_startup_timeout=timedelta(seconds=45),
        dev_server_existing_path=os.environ["TEMPORAL_TEST_CLI"],
    ) as env:
        client = env.client
        async with Worker(
            client, task_queue=settings.temporal_task_queue,
            workflows=[ProductionFlow], activities=[Activities(sessions).inspect],
        ):
            handle = await client.start_workflow(
                ProductionFlow.run, args=[str(rid), rollover], id=workflow_id(rid),
                task_queue=settings.temporal_task_queue,
            )
            await progress(handle, lambda p: p["in_flight"] == 1)
            with sessions() as db:
                command(db, ids, rid, "cancel")
                db.commit()
            assert await pump(client, sessions) == 1
            assert await asyncio.wait_for(handle.result(), 10) == "canceled"
            first = client.get_workflow_handle(handle.id, run_id=handle.first_execution_run_id)
            await Replayer(workflows=[ProductionFlow]).replay_workflow(await first.fetch_history())
        # Restoring action workers or delivering an old duplicate does not start work.
        async with workers(client, sessions, enable_relay=False):
            assert await pump(client, sessions) == 0
            assert not await asyncio.to_thread(dispatch_run, sessions, rid)
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(ProductionAttempt)) == 0


@pytest.mark.asyncio
@pytest.mark.skipif(not os.getenv("TEMPORAL_TEST_CLI"), reason="Needs a Temporal CLI binary")
async def test_full_action_pool_cannot_block_control_signals(studio, monkeypatch):
    from temporalio.testing import WorkflowEnvironment

    sessions, ids, rid = create_temporal(studio, monkeypatch)
    threads = []
    resume = threading.Event()

    def model(*_):
        threads.append(threading.current_thread().name)
        assert resume.wait(40)
        return {"kind": "finish", "message": "Done"}

    monkeypatch.setattr(settings, "temporal_worker_concurrency", 1)
    monkeypatch.setitem(kernel._KERNELS, "mock", model)
    async with await WorkflowEnvironment.start_local(
        dev_server_startup_timeout=timedelta(seconds=45),
        dev_server_existing_path=os.environ["TEMPORAL_TEST_CLI"],
    ) as env:
        client = env.client
        async with workers(client, sessions, enable_relay=False):
            try:
                assert await pump(client, sessions) == 1
                handle = client.get_workflow_handle(workflow_id(rid))
                await progress(handle, lambda p: p["in_flight"] == 1 and bool(threads))
                assert threads[0].startswith("temporal-action")
                with sessions() as db:
                    command(db, ids, rid, "pause")
                    db.commit()
                assert await pump(client, sessions) == 1
                await progress(handle, lambda p: p["status"] == "paused")
                with sessions() as db:
                    command(db, ids, rid, "resume")
                    db.commit()
                assert await pump(client, sessions) == 1
            finally:
                resume.set()
            assert await asyncio.wait_for(handle.result(), 30) == "succeeded"
    assert len(threads) == 1
