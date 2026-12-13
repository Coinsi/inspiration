"""Exercise persisted reading and review checkpoints with real Temporal activities."""

import asyncio
import os
import uuid
from datetime import timedelta

import pytest
from sqlalchemy import select

from app.core.config import settings
from app.models.harness import ProductionTask
from app.modules.harness import kernel, runtime
from tests.test_harness_runtime import command
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_research_loop import finish, populate, read, search, send, start


async def exercise(client, fixture, monkeypatch):
    from app.modules.harness.replay import replay_run
    from app.modules.harness.temporal_flow import ProductionFlow
    from app.modules.harness.temporal_worker import pump, workers, workflow_id

    http, sessions, ids = fixture
    monkeypatch.setattr(settings, "production_orchestrator", "temporal")
    monkeypatch.setattr(settings, "temporal_namespace", client.namespace)
    monkeypatch.setattr(settings, "temporal_task_queue", "reading-" + uuid.uuid4().hex)
    url = start(fixture, monkeypatch)
    rid = send(fixture, url, "讲讲江雪的感情线", populate(fixture))
    actions = [
        search(query="江雪"),
        read,
        search(terms=["信物", "父亲"], mode="all"),
        read,
        finish("复核底稿【4】【5】"),
        finish("带走信物【4】，在港口归还【5】。"),
    ]
    decisions = []
    parked = []

    def decide(config, packet, media):
        action = actions[len(decisions)]
        decisions.append(packet["research"])
        return action(packet) if callable(action) else action

    dispatch = runtime.execute

    def park_at_checkpoints(ticket, sessions):
        dispatch(ticket, sessions)
        with sessions.begin() as db:
            task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == rid))
            work = task.state.get("research", {})
            if (not parked and work.get("reads") == 3) or (len(parked) == 1 and work.get("draft")):
                parked.append((work["reads"], len(decisions)))
                command(db, ids, rid, "pause")

    monkeypatch.setitem(kernel._KERNELS, "mock", decide)
    monkeypatch.setattr(runtime, "execute", park_at_checkpoints)
    handle = await client.start_workflow(
        ProductionFlow.run,
        args=[str(rid), 4],
        id=workflow_id(rid),
        task_queue=settings.temporal_task_queue,
    )
    for index in range(2):
        async with workers(client, sessions, enable_relay=False):
            async with asyncio.timeout(60):
                while (
                    len(parked) <= index
                    or (await handle.query(ProductionFlow.progress))["status"] != "paused"
                ):
                    await asyncio.sleep(0.15)
        # No workers running. Neither partially read results nor a draft can leak.
        message = http.get(url).json()["messages"][-1]
        assert "复核底稿" not in str(message)
        assert not message["context"]["production"]["reading"]["sources"]
        with sessions.begin() as db:
            command(db, ids, rid, "resume")
        assert await pump(client, sessions) == 1
        await handle.signal(ProductionFlow.wake)
        await handle.signal(ProductionFlow.wake)
    async with workers(client, sessions, enable_relay=False):
        assert await asyncio.wait_for(handle.result(), 60) == "succeeded"
    assert parked == [(3, 2), (5, 5)]
    assert len(decisions) == 6
    assert decisions[-1]["review_draft"] == "复核底稿【4】【5】"
    message = http.get(url).json()["messages"][-1]
    reading = message["context"]["production"]["reading"]
    assert message["status"] == "completed" and reading["reviewed"]
    assert [s["ordinal"] for s in reading["sources"]] == [36, 68]
    async with asyncio.timeout(20):
        while (
            len([r async for r in client.list_workflows(query=f"WorkflowId = '{handle.id}'")]) < 2
        ):
            await asyncio.sleep(0.15)
    report = await replay_run(rid, client=client)
    assert report["replayed"] >= 2 and len(decisions) == 6
    for item in report["retained_histories"]:
        execution = client.get_workflow_handle(handle.id, run_id=item["execution"])
        history = (await execution.fetch_history()).to_json()
        assert "江雪" not in history and "复核底稿" not in history and "lease_token" not in history
    return {"calls": len(decisions), "checkpoints": parked, "histories": report["replayed"]}


@pytest.mark.asyncio
@pytest.mark.skipif(not os.getenv("TEMPORAL_TEST_CLI"), reason="Needs a local Temporal dev server")
async def test_restart_after_read_and_before_review(studio, monkeypatch, tmp_path):  # noqa: F811
    from temporalio.testing import WorkflowEnvironment

    async with await WorkflowEnvironment.start_local(
        dev_server_startup_timeout=timedelta(seconds=45),
        dev_server_existing_path=os.environ["TEMPORAL_TEST_CLI"],
        dev_server_database_filename=str(tmp_path / "reading.db"),
    ) as env:
        await exercise(env.client, studio, monkeypatch)
