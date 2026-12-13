"""Conversation writes must not rehydrate unrelated agent checkpoints."""
# ruff: noqa: F811
import uuid

import pytest

from app.models.conversation import Conversation
from app.models.harness import ProductionTask
from app.modules.harness import service
from tests.test_harness_conversation import conversation, start
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_production_scaling import queries


def large_run(sessions, ids):
    secret = "unrelated-payload/" + "x" * 32768
    with sessions.begin() as db:
        chat = conversation(db, ids)
        _, run, _ = start(db, ids, chat, agent_options={"profile": "extended"})
        task, = service.tasks(db, run)
        task.status = "waiting_input"
        task.state = {"question": "下一段是什么时间？"}
        run.status = "needs_attention"
        run.context = {**run.context, "graph_size": 128}
        db.add_all([
            ProductionTask(
                run_id=run.id, key=f"done{i}", goal="previous", status="succeeded",
                kind="tool", role="media", specification={}, state={"checkpoint": secret},
                result={"data": secret}, error={},
            )
            for i in range(127)
        ])
        return chat.id, run.id, task.id, run.revision


@pytest.mark.parametrize("action", [
    "reply", "respond", "guidance", "pause", "steer", "update_limits",
])
def test_chat_control_reads_one_locked_run_and_no_full_graph(studio, action):
    _, sessions, ids = studio
    cid, rid, tid, revision = large_run(sessions, ids)
    with sessions.begin() as db:
        chat = db.get(Conversation, cid)
        with queries(db) as statements:
            command = {
                "run_id": rid, "expected_revision": revision,
                "action": "respond" if action == "pause" else action,
            }
            if action == "steer":
                command["task_ids"] = [tid]
            elif action == "update_limits":
                command["limits"] = {"max_actions": 130}
            message, run, _ = start(
                db, ids, chat, ordinal=4, content="暂停" if action == "pause" else "黎明",
                production=command, agent_options={"profile": "extended"},
            )
        assert message.execution_id == rid and run.revision == revision + 1
        if action == "pause":
            assert run.status == "paused"
        elif action == "guidance":
            assert run.context["guidance_pending"]
        elif action == "steer":
            assert db.get(ProductionTask, tid).status == "superseded"
            changed = [t for t in service.tasks(db, run) if t.state.get("replaces")]
            assert len(changed) == 1 and changed[0].state["replaces"] == [str(tid)]
        elif action == "update_limits":
            assert run.policy["max_actions"] == 130 and run.status == "needs_attention"
        else:
            task = db.get(ProductionTask, tid)
            assert task.status == "queued" and task.state["answer"] == "黎明"
        full = [
            sql for sql in statements
            if "production_task.state," in sql and "production_task.result," in sql
            and "production_task.specification," in sql
        ]
        locks = [s for s in statements if "production_run.context" in s and "FOR UPDATE" in s]
        print(action, "SELECTs, full task reads, run locks", len(statements), len(full), len(locks))
        assert len(locks) == 1 and not full
        assert len(statements) <= 19


def test_new_chat_creates_without_detail_reads_and_still_serializes_retries(studio):
    _, sessions, ids = studio
    key = uuid.uuid4()
    with sessions() as db:
        chat = conversation(db, ids)
        with queries(db) as statements:
            _, run, _ = start(db, ids, chat, request_key=key)
        assert run.revision == 1
        assert any("pg_advisory_xact_lock" in sql for sql in statements)
        assert not any("production_task.specification," in sql for sql in statements)
