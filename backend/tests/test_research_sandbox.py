"""Read a fixed passage, approve its transfer and process it on a loopback fixture."""

# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import select

from app.core.errors import Conflict, Forbidden
from app.models.harness import ProductionRun, ProductionTask, SandboxExecution
from app.models.narrative import Chapter
from app.modules.harness import kernel, sandbox_tools
from tests.e2b_simulator import PASSAGE, server
from tests.test_agent_sandbox import step
from tests.test_harness_context import context
from tests.test_harness_runtime import command
from tests.test_media_workflow import post_ok, studio  # noqa: F401
from tests.test_research_loop import finish, populate, read, search, start


def proposal(studio, monkeypatch):
    client, sessions, _ = studio
    url = start(studio, monkeypatch)
    ref = populate(studio)
    data = {
        "content": "查找信物在哪出现？用沙箱统计第一次出现的段落里有几次。",
        "mode": "test",
        "request_key": str(uuid.uuid4()),
        "project_files": [ref],
        "agent_options": {"allow_sandbox": True},
    }
    rid = uuid.UUID(post_ok(client, url + "/messages", data)["messages"][-1]["task_id"])
    actions = iter(
        [
            search(query="信物"),
            read,
            {
                "kind": "tool",
                "tool": "capabilities.discover",
                "arguments": {"names": ["sandbox.run"]},
            },
            {
                "kind": "tool",
                "tool": "sandbox.run",
                "arguments": {
                    "summary": "统计片段中的信物",
                    "code": PASSAGE,
                    "passages": [1],
                    "output": "text",
                },
            },
            finish("这段里出现过一次【1】。"),
        ]
    )

    def decide(config, packet, media):
        assert packet.get("sandbox") and packet["research"]["origin"] == "current"
        action = next(actions)
        return action(packet) if callable(action) else action

    monkeypatch.setitem(kernel._KERNELS, "mock", decide)
    for _ in range(5):
        step(sessions, rid)
    with sessions() as db:
        task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == rid))
        assert task.status == "waiting_review", (task.status, task.error)
        plan = client.get(url).json()["messages"][-1]["context"]["production"]["reviews"][0]
        snapshot = plan["sandbox"]
        assert len(snapshot["inputs"]) == 1
        source = snapshot["inputs"][0]
        assert source["number"] == 1 and source["file"] == "input_1.txt"
        assert source["name"] == "归途 · 第36章" and source["start"] == 0
        return (
            url,
            rid,
            task.id,
            sandbox_tools.Program.model_validate(plan["arguments"]),
            {
                "task_ids": [task.id],
                "review_id": uuid.UUID(plan["review_id"]),
                "request_key": uuid.uuid4(),
                "expected_revision": db.get(ProductionRun, rid).revision,
            },
        )


def test_only_transfers_selected_verified_passage_once(studio, monkeypatch):
    client, sessions, ids = studio
    with server(monkeypatch) as (requests, files):
        url, rid, task_id, args, review = proposal(studio, monkeypatch)
        with sessions() as db:
            run = db.get(ProductionRun, rid)
            task = db.get(ProductionTask, task_id)
            ctx = context(db, ids)
            with pytest.raises(Forbidden):
                sandbox_tools.proposal(
                    db, ctx, run, task, args.model_copy(update={"passages": [4]})
                )
            # A remembered pin and a valid source together still do not authorize upload.
            saved = run.context
            run.context = {
                **saved,
                "project_files": [],
                "reading_thread": {
                    "origin": "history",
                    "files": saved["project_files"],
                },
            }
            with pytest.raises(Forbidden):
                sandbox_tools.proposal(db, ctx, run, task, args)
            run.context = saved
            command(db, ids, rid, "approve_tool", **review)
            db.commit()
            command(db, ids, rid, "approve_tool", **review)
            db.commit()
        assert not requests
        step(sessions, rid)
        assert files["input_1.txt"].decode() == "江雪带走信物。两个孩子以为父亲是仇人。"
        assert "input_2.txt" not in files
        assert sum(path == "/v2/sandboxes" for _, path, *_ in requests) == 1
        with sessions() as db:
            item = db.get(SandboxExecution, review["review_id"])
            assert item.result["text"] == "1" and item.cleaned_at
        step(sessions, rid)
        response = client.get(url).json()["messages"][-1]
        assert response["status"] == "completed"
        assert response["context"]["production"]["reading"]["sources"][0]["ordinal"] == 36


def test_does_not_transfer_changed_passage(studio, monkeypatch):
    _, sessions, ids = studio
    with server(monkeypatch) as (requests, files):
        _, rid, _, _, review = proposal(studio, monkeypatch)
        with sessions.begin() as db:
            db.scalar(select(Chapter).where(Chapter.ordinal == 36)).content = "全新版本"
        with sessions() as db, pytest.raises(Conflict):
            command(db, ids, rid, "approve_tool", **review)
        assert not requests and not files
