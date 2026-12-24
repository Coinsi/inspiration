"""Shared conversation stream, writing turns and project/author isolation."""

# ruff: noqa: F811
import json
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.security import HTTPAuthorizationCredentials

from app.adapters.assist.mock import MockAssist
from app.core.errors import AppError
from app.core.security import create_access_token
from app.models.harness import AgentMemory
from app.models.identity import Membership, User
from app.models.narrative import Script
from app.modules.assist import live
from app.modules.conversation.live import StreamState
from app.modules.narrative import tool_tasks
from tests.test_creative_tool_tasks import setup_tools
from tests.test_media_workflow import post_ok, studio  # noqa: F401


@pytest.mark.parametrize(
    ("raw", "text", "closed"),
    [
        ('{"reply":"第一行\\n第二行', "第一行\n第二行", False),
        ('{"reply":"她说\\"再见\\"\\u4', '她说"再见"', False),
        ('{"reply":"灯\\ud83d\\ude80', "灯🚀", False),
        ('{"reply":"灯\\ud83d', "灯", False),
        ('{"reply":"\\u0000', "", False),
        ('{"reply":"正文","ops":[{"text":"隐藏改稿"}]}', "正文", True),
        ('{"ops":[{"reply":"隐藏改稿', "", False),
        ('{"reasoning":"内部笔记","reply":"未校验', "", False),
        ("plain response", "", False),
    ],
)
def test_only_top_level_prose_can_stream(raw, text, closed):
    assert live.preview(raw) == (text, closed)


def queued(studio, monkeypatch):
    client, sessions, ids, root, script = setup_tools(studio, monkeypatch)
    chat = post_ok(
        client,
        root + "/assist/chats",
        {
            "target_type": "script",
            "target_id": script["id"],
        },
    )
    payload = {
        "operation": "assist_message",
        "target_id": chat["id"],
        "request_key": str(uuid.uuid4()),
        "content": "标题：归途",
    }
    response = client.post(root + "/creative-tool-tasks", json=payload)
    assert response.status_code == 202, response.text
    task = response.json()
    path = root + "/assist/chats/" + chat["id"]
    current = (
        root + "/creative-tool-tasks?operation=assist_message&compact=true&target_id=" + chat["id"]
    )
    return client, sessions, ids, script, root, path, current, payload, task


def test_queued_stop_is_terminal_and_replay_does_not_resubmit(studio, monkeypatch):
    c, _, _, _, root, path, current, payload, task = queued(studio, monkeypatch)
    url = path + "/tasks/" + task["id"]
    for _ in range(2):
        result = c.post(url + "/cancel")
        assert result.status_code == 200, result.text
        assert result.json()["status"] == "cancelled"
    assert not tool_tasks.run_once()
    assert c.post(root + "/creative-tool-tasks", json=payload).json()["status"] == "cancelled"
    receipt = c.get(current).json()
    assert receipt["status"] == "cancelled"
    assert receipt["request_key"] == payload["request_key"]
    assert "output" not in receipt["result"]
    assert not c.get(path).json()["messages"]
    terminal = c.get(url + "/events")
    assert terminal.text.startswith("event: snapshot\n")
    assert json.loads(terminal.text.split("data: ")[1])["status"] == "cancelled"


def test_compact_creation_and_handoff_keep_full_original_out_of_receipts(studio, monkeypatch):
    c, _, _, script, root, path, current, payload, _ = queued(studio, monkeypatch)
    assert tool_tasks.run_once()
    opened = post_ok(
        c,
        root + "/assist/chats?compact=true&reuse=true",
        {"target_type": "script", "target_id": script["id"]},
    )
    assert opened["id"] == payload["target_id"]
    assert opened["state"] is None
    assert opened["messages"][-1]["proposal"]["preview"] is None
    assert c.get(path + "?compact=true").json() == opened
    assert c.get(path).json()["state"]
    receipt = c.get(current).json()
    assert receipt["result"]["message_id"] == opened["messages"][-1]["id"]
    assert "output" not in receipt["result"]
    brief = c.get(root + "/assist/chats?brief=true").json()[0]
    assert brief["title"] == payload["content"] and not brief["messages"]


@pytest.mark.parametrize("action", ["cancel", "change_source", "complete", "lose_access"])
def test_worker_releases_locks_and_revalidates_at_commit(studio, monkeypatch, action):
    c, sessions, ids, script, _, path, current, payload, task = queued(studio, monkeypatch)
    url = path + "/tasks/" + task["id"]
    pid, cid, tid = map(uuid.UUID, (ids["project"], payload["target_id"], task["id"]))
    cred = HTTPAuthorizationCredentials(
        scheme="Bearer", credentials=c.headers["Authorization"].split()[1]
    )
    state = StreamState()
    assert json.loads(live.snapshot(sessions, cred, pid, cid, tid, state))["status"] == "queued"
    pause, resume = threading.Event(), threading.Event()
    propose = MockAssist.propose

    def model(self, **kwargs):
        pause.set()
        assert resume.wait(8)
        return propose(self, **kwargs)

    monkeypatch.setattr(MockAssist, "propose", model)
    with ThreadPoolExecutor() as pool:
        running = pool.submit(tool_tasks.run_once)
        try:
            assert pause.wait(8)
            # Feed a user-facing delta into the same sink used by the streaming SDK.
            from app.models.narrative import CreativeToolTask

            with sessions() as db:
                sink = live.WritingTurn(sessions, db.get(CreativeToolTask, tid))
            sink.delta('{"reply":"已读到第二场')
            snap = json.loads(live.snapshot(sessions, cred, pid, cid, tid, state))
            assert snap["status"] == "running"
            assert snap["result"]["live"]["text"] == "已读到第二场"
            assert live.snapshot(sessions, cred, pid, cid, tid, state) is None
            assert c.get(current).json()["result"] == snap["result"]
            assert not c.get(path).json()["messages"]
            if action == "cancel":
                stopped = c.post(url + "/cancel")
                assert stopped.json()["status"] == "cancelled"
                with pytest.raises(AppError):
                    sink.writing()
            elif action == "change_source":
                with sessions() as db:
                    db.get(Script, uuid.UUID(script["id"])).title = "作者刚改的标题"
                    db.commit()
            elif action == "lose_access":
                with sessions() as db:
                    db.get(User, ids["user"]).is_active = False
                    db.commit()
                with pytest.raises(AppError):
                    live.snapshot(sessions, cred, pid, cid, tid, state)
        finally:
            resume.set()
        assert running.result(timeout=8)
    if action == "lose_access":
        with sessions() as db:
            db.get(User, ids["user"]).is_active = True
            db.commit()
    detail = c.get(path).json()
    final = c.get(current).json()
    assert "output" not in final["result"]
    if action == "complete":
        assert final["status"] == "succeeded"
        assert len(detail["messages"]) == 2
        assert final["result"]["message_id"] == detail["messages"][1]["id"] == tid.hex
        assert c.post(url + "/cancel").json()["status"] == "succeeded"
    else:
        assert final["status"] == ("cancelled" if action == "cancel" else "failed")
        assert not detail["messages"]
    assert detail["state"]["title"] == (
        "作者刚改的标题" if action == "change_source" else "Morning"
    )


def test_other_editor_cannot_reuse_private_history_or_controls(studio, monkeypatch):
    c, sessions, ids, script, root, path, current, payload, task = queued(studio, monkeypatch)
    with sessions() as db:
        other = User(
            username="writer2",
            email="writer2@example.org",
            password_hash="unused",
            display_name="Writer 2",
        )
        db.add(other)
        db.flush()
        pid = uuid.UUID(ids["project"])
        db.add(Membership(project_id=pid, user_id=other.id, role="admin"))
        token = create_access_token(str(other.id))
        db.commit()
    headers = {"Authorization": "Bearer " + token}
    assert c.get(path, headers=headers).status_code == 404
    assert c.get(current, headers=headers).status_code == 404
    assert c.get(root + "/assist/chats?brief=true", headers=headers).json() == []
    assert c.get(root + "/assist/chats", headers=headers).json() == []
    assert c.post(path + "/tasks/" + task["id"] + "/cancel", headers=headers).status_code == 404
    assert c.post(root + "/creative-tool-tasks", json=payload, headers=headers).status_code == 404
    new = c.post(
        root + "/assist/chats?reuse=true",
        headers=headers,
        json={
            "target_type": "script",
            "target_id": script["id"],
        },
    ).json()
    assert new["id"] != payload["target_id"]
    with pytest.raises(AppError):
        live.snapshot(
            sessions,
            HTTPAuthorizationCredentials(scheme="Bearer", credentials=token),
            pid,
            uuid.UUID(payload["target_id"]),
            uuid.UUID(task["id"]),
            StreamState(),
        )


def test_memory_uses_author_settings_and_never_becomes_a_proposal_field(studio, monkeypatch):
    c, sessions, ids, _, _, path, _, _, _ = queued(studio, monkeypatch)
    states = []
    propose = MockAssist.propose

    def model(self, **kwargs):
        states.append(kwargs["state"])
        return propose(self, **kwargs)

    monkeypatch.setattr(MockAssist, "propose", model)
    with sessions() as db:
        db.add(
            AgentMemory(
                project_id=uuid.UUID(ids["project"]),
                created_by=ids["user"],
                title="创作偏好",
                content="保留地方口音",
                pinned=True,
            )
        )
        db.commit()
    assert tool_tasks.run_once()
    assert states[0]["creative_memory"] == [{"title": "创作偏好", "content": "保留地方口音"}]
    assert "保留地方口音" not in c.get(path).text
    with sessions() as db:
        db.get(User, ids["user"]).assistant_defaults = {
            "revision": 1,
            "options": {"use_memory": False},
        }
        db.commit()
    post_ok(c, path + "/messages", {"content": "标题：海风", "engine": "mock"})
    assert "creative_memory" not in states[1]
