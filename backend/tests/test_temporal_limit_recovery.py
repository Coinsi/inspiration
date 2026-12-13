"""Exercise stop, approval, workflow closure and manual recovery on a local server."""

# ruff: noqa: F811
import asyncio
import os
import uuid
from datetime import timedelta

import pytest
from sqlalchemy import func, select

from app.core.config import settings
from app.models.conversation import ConversationMessage
from app.models.harness import (
    AgentMemory,
    MemoryRequest,
    ProductionAttempt,
    ProductionRun,
    ProductionWake,
)
from app.modules.harness import kernel
from tests.test_harness_conversation import api_conversation
from tests.test_harness_credit_retry import endpoint
from tests.test_media_workflow import post_ok, studio  # noqa: F401


@pytest.mark.asyncio
@pytest.mark.skipif(not os.getenv("TEMPORAL_TEST_CLI"), reason="Needs a local Temporal server")
async def test_recover_closed_workflow_after_approved_write_without_replaying_it(
    studio, monkeypatch, tmp_path,
):
    from temporalio.testing import WorkflowEnvironment

    from app.modules.harness.replay import replay_run
    from app.modules.harness.temporal_flow import ProductionFlow
    from app.modules.harness.temporal_worker import pump, workers, workflow_id

    decisions = []

    def decide(config, packet, media):
        index = len(packet["steps"])
        decisions.append(index)
        if index == 0:
            return {
                "kind": "tool", "tool": "capabilities.discover",
                "arguments": {"names": ["memory.propose"]},
            }
        if index == 1:
            return {
                "kind": "tool", "tool": "memory.propose",
                "arguments": {"title": "配乐", "content": "潮声保留两声汽笛"},
            }
        return {"kind": "finish", "message": "已经保存两声汽笛的偏好。"}

    monkeypatch.setattr(settings, "production_harness_enabled", True)
    monkeypatch.setattr(settings, "production_orchestrator", "temporal")
    monkeypatch.setitem(kernel._KERNELS, "mock", decide)
    client, sessions, ids, path = api_conversation(studio)
    data = {"request_key": str(uuid.uuid4()), "content": "记住我的配乐偏好", "mode": "test"}
    reply = post_ok(client, path + "/messages", data)["messages"][-1]
    rid = uuid.UUID(reply["task_id"])
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        run.policy = {**run.policy, "max_actions": 2, "max_total_actions": 1}

    def chat():
        last = client.get(path).json()["messages"][-1]
        assert last["task_id"] == str(rid)
        return last["context"]["production"]

    def control(action, **extra):
        head = client.get(endpoint(ids, rid) + "?view=inspector").json()
        body = {
            "action": action, "expected_revision": head["revision"],
            "request_key": str(uuid.uuid4()), **extra,
        }
        uri = endpoint(ids, rid) + "/control?view=inspector"
        issued = post_ok(client, uri, body)
        assert post_ok(client, uri, body) == issued
        return issued

    async def until(status):
        # Graceful replacement only after the coordinator observed the committed
        # stop. Separate recovery drills kill workers with outstanding activities.
        async with asyncio.timeout(100):
            while True:
                with sessions() as db:
                    row = db.get(ProductionRun, rid)
                    if row.status == status:
                        print("Committed", row.status, row.revision, row.event_sequence, flush=True)
                        break
                    assert row.status not in {"failed", "succeeded"}, (row.status, row.error)
                await asyncio.sleep(0.2)
        handle = env.client.get_workflow_handle(workflow_id(rid))
        async with asyncio.timeout(60):
            while True:
                view = await handle.query(ProductionFlow.progress)
                if view["status"] == status and view["in_flight"] == 0:
                    break
                await asyncio.sleep(0.3)
        snapshot = chat()
        assert snapshot["status"] == status, snapshot
        return snapshot

    async with await WorkflowEnvironment.start_local(
        dev_server_startup_timeout=timedelta(seconds=60),
        dev_server_existing_path=os.environ["TEMPORAL_TEST_CLI"],
        dev_server_database_filename=str(tmp_path / "temporal.db"),
    ) as env:
        async def wake():
            assert await pump(env.client, sessions) == 1
            handle = env.client.get_workflow_handle(workflow_id(rid))
            return (await handle.describe()).run_id

        first = await wake()
        async with workers(env.client, sessions, enable_relay=False):
            stopped = await until("paused")
            assert stopped["pause_code"] == "TOTAL_ACTION_LIMIT"
            assert stopped["limits"]["actions"] == 1 and decisions == [0]
            with sessions() as db:
                assert db.get(ConversationMessage, uuid.UUID(reply["id"])).status == "paused"

        assert control("update_limits", limits={"max_total_actions": 3})["status"] == "paused"
        assert not chat().get("pause_code")
        control("resume")
        assert await wake() == first
        async with workers(env.client, sessions, enable_relay=False):
            proposal = await until("needs_attention")
            (review,) = proposal["reviews"]
            assert review["tool"] == "memory.propose"

        approval = {
            "request_key": str(uuid.uuid4()), "mode": "test", "content": "保存",
            "production": {
                "action": "approve_tool", "expected_revision": proposal["revision"],
                "run_id": str(rid), "review_id": review["review_id"],
                "task_ids": [review["task_id"]],
            },
        }
        for _ in range(2):
            assert len(post_ok(client, path + "/messages", approval)["messages"]) == 4
        assert await wake() == first
        async with workers(env.client, sessions, enable_relay=False):
            closed = env.client.get_workflow_handle(workflow_id(rid), run_id=first)
            assert await asyncio.wait_for(closed.result(), 90) == "failed"
        assert chat()["status"] == "failed"
        with sessions() as db:
            assert db.get(ProductionWake, rid) is None
            assert db.scalar(select(func.count()).select_from(AgentMemory)) == 1
            saved = db.scalars(select(ConversationMessage).where(
                ConversationMessage.execution_id == rid, ConversationMessage.role == "assistant",
            ).order_by(ConversationMessage.ordinal.desc())).first()
            assert saved.status == "failed", saved.status

        unchanged = control("update_limits", limits={"max_parallel": 4})
        assert unchanged["status"] == "failed" and chat()["status"] == "failed"
        assert await pump(env.client, sessions) == 0
        assert (await closed.describe()).run_id == first
        recovered = control("update_limits", limits={"max_actions": 3})
        assert recovered["status"] == "running" and recovered["execution"]["actions"] == 2
        assert chat()["status"] == "running"
        second = await wake()
        assert second != first
        async with workers(env.client, sessions, enable_relay=False):
            reopened = env.client.get_workflow_handle(workflow_id(rid), run_id=second)
            assert await asyncio.wait_for(reopened.result(), 90) == "succeeded"
        assert chat()["status"] == "succeeded"
        assert decisions == [0, 1, 2]
        with sessions() as db:
            assert db.get(ProductionWake, rid) is None
            for model, count in ((ProductionAttempt, 3), (AgentMemory, 1), (MemoryRequest, 1)):
                assert db.scalar(select(func.count()).select_from(model)) == count
        async with asyncio.timeout(30):
            while len([h async for h in env.client.list_workflows()]) < 2:
                await asyncio.sleep(0.2)
        report = await replay_run(rid, client=env.client)
        assert {r["execution"] for r in report["retained_histories"]} == {first, second}
        print("Replayed both executions", report["events"], report["coordinator"])
