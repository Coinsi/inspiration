"""A revised cut needs a fresh review. It can never order more media."""

# ruff: noqa: F811
import copy
import uuid

import pytest
from pydantic import ValidationError
from sqlalchemy import select

from app.core.errors import Conflict
from app.models.billing import CreditReservation
from app.models.conversation import ConversationMessage
from app.models.generation import GenerationJob
from app.models.harness import ProductionAttempt, ProductionEvent, ProductionRun, ProductionTask
from app.models.timeline import Timeline
from app.modules.conversation.schemas import ProductionControl
from app.modules.harness import runtime, schemas
from tests.test_harness_assembly import approve_cut, present
from tests.test_harness_credit_retry import claim
from tests.test_harness_runtime import command
from tests.test_media_workflow import studio  # noqa: F401


def edits(sources):
    return [
        {"generation_id": sources[1]["id"], "in_point_ms": 500, "duration_ms": 3000},
        {"generation_id": sources[0]["id"], "in_point_ms": 1000, "duration_ms": 1000},
    ]


def test_adjustment_is_a_separate_typed_operation():
    sources = [{"id": str(uuid.uuid4())} for _ in range(2)]
    clips = edits(sources)
    base = {"task_ids": [uuid.uuid4()], "review_id": uuid.uuid4(), "expected_revision": 1}
    for schema, ident in (
        (schemas.Control, {"request_key": uuid.uuid4()}),
        (ProductionControl, {"run_id": uuid.uuid4()}),
    ):
        data = {**base, **ident}
        prior = schema(**data, action="approve_tool")
        assert "cut" not in prior.model_dump(mode="json")
        request = schema(**data, action="revise_cut", cut=clips)
        assert request.model_dump(mode="json")["cut"] == clips
        for params in (
            {"action": "approve_tool", "cut": clips},
            {"action": "reject_tool", "cut": clips},
            {"action": "approve_plan", "cut": clips},
            {"action": "revise_cut"},
            {"action": "revise_cut", "cut": []},
            {"action": "revise_cut", "cut": clips, "task_ids": []},
            {"action": "revise_cut", "cut": clips, "review_id": None},
            {"action": "revise_cut", "cut": clips, "budget_points": 1000},
            {"action": "revise_cut", "cut": [dict(clips[0], render=True)]},
            {"action": "revise_cut", "cut": [dict(clips[0], in_point_ms=True)]},
            {"action": "revise_cut", "cut": [dict(clips[0], duration_ms=100.0)]},
            {"action": "revise_cut", "cut": [dict(clips[0], duration_ms=99)]},
            {"action": "revise_cut", "cut": [dict(clips[0], in_point_ms=-1)]},
        ):
            with pytest.raises(ValidationError):
                schema(**{**data, **params})


def test_reordered_trims_need_a_new_approval(studio, monkeypatch, tmp_path):
    author, key, sources, decision = present(studio, monkeypatch, tmp_path)
    clips = edits(sources)
    packets = len(author.packets)
    with author.sessions() as db:
        original = copy.deepcopy(db.get(ProductionAttempt, uuid.UUID(decision["review_id"])).result)
    for _ in range(2):
        with author.sessions.begin() as db:
            command(db, author.ids, author.run_id, "revise_cut", cut=clips, **decision)
    with author.sessions() as db, pytest.raises(Conflict):
        command(db, author.ids, author.run_id, "revise_cut", cut=clips[::-1], **decision)
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "queued" and "review" not in task.state
        assert not db.scalar(select(Timeline.id))
        event, = db.scalars(
            select(ProductionEvent).where(ProductionEvent.kind == "user.revise_cut")
        )
        assert event.payload["request"]["cut"] == clips
    runtime.execute(claim(author.sessions, author.run_id), author.sessions)
    assert len(author.packets) == packets
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "waiting_review", (task.error, task.state["steps"][-1])
        assert task.state["review_id"] != decision["review_id"]
        review = task.state["review"]["review"]
        assert review["result"]["duration_ms"] == 4000
        turn = db.get(ConversationMessage, author.message_id)
        assert turn.context["system_copy"][0]["key"] == "harness.assemblyRevised"
        assert review["result"]["assembly"] == original["review"]["result"]["assembly"]
        assert db.get(ProductionAttempt, uuid.UUID(decision["review_id"])).result == original
        assert not db.scalar(select(Timeline.id))
        assert len(list(db.scalars(select(GenerationJob.id)))) == 2
        approval = {
            **decision, "review_id": task.state["review_id"], "request_key": uuid.uuid4(),
            "expected_revision": db.get(ProductionRun, author.run_id).revision,
        }
    for args in (
        {**decision, "request_key": uuid.uuid4()},
        {**approval, "review_id": decision["review_id"]},
    ):
        with author.sessions() as db, pytest.raises(Conflict):
            command(db, author.ids, author.run_id, "approve_tool", **args)
    line_id, _ = approve_cut(author, approval)
    runtime.execute(claim(author.sessions, author.run_id), author.sessions)
    with author.sessions() as db:
        render, = db.scalars(select(GenerationJob).where(GenerationJob.target_id == line_id))
        assert [{k: c[k] for k in clips[0]} for c in render.input_snapshot["clips"]] == clips
        assert sorted(db.scalars(select(CreditReservation.settled_units))) == [250, 500]


def test_revision_cannot_replace_or_extend_bound_footage(studio, monkeypatch, tmp_path):
    author, key, sources, decision = present(studio, monkeypatch, tmp_path, render=False)
    first, second = edits(sources)
    for invalid in (
        [first], [first, first], [first, second, first],
        [first, {**second, "in_point_ms": 1001}],
        [first, {**second, "generation_id": str(uuid.uuid4())}],
        [
            {"generation_id": c["id"], "in_point_ms": 0, "duration_ms": c["duration_ms"]}
            for c in sources
        ],
    ):
        with author.sessions() as db, pytest.raises(Conflict):
            command(db, author.ids, author.run_id, "revise_cut", cut=invalid, **decision)
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "waiting_review" and task.state["review_id"] == decision["review_id"]
    with author.sessions.begin() as db:
        command(db, author.ids, author.run_id, "revise_cut", cut=[first, second], **decision)
    runtime.execute(claim(author.sessions, author.run_id), author.sessions)
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "waiting_review"
        assert task.state["review"]["review"]["result"]["assembly"]["render"] is None
        assert not db.scalar(select(Timeline.id))


def test_chat_cut_revisions_keep_the_original_review_and_replay_the_message(
    studio, monkeypatch, tmp_path,
):
    from app.core.config import settings

    client, sessions, ids = studio
    monkeypatch.setattr(settings, "production_harness_enabled", True)
    author, key, sources, decision = present(studio, monkeypatch, tmp_path)
    with sessions() as db:
        chat = db.get(ProductionRun, author.run_id).conversation_id
    path = f"/api/v1/projects/{ids['project']}/conversations/{chat}"
    clips = edits(sources)
    control = {
        "run_id": str(author.run_id), "task_ids": [str(key)], "action": "revise_cut",
        "review_id": decision["review_id"], "expected_revision": decision["expected_revision"],
        "cut": clips,
    }
    turn = {
        "content": "调整顺序和取段，更新提案。", "request_key": str(uuid.uuid4()),
        "production": control, "mode": "test",
    }
    messages = []
    for _ in range(2):
        response = client.post(path + "/messages", json=turn)
        assert response.status_code == 200, response.text[:200]
        messages.append(response.json()["messages"][-1])
    assert messages[0]["id"] == messages[1]["id"]
    assert messages[0]["task_id"] == str(author.run_id)
    wrong = {**turn, "production": {**control, "cut": clips[::-1]}}
    assert client.post(path + "/messages", json=wrong).status_code == 409
    runtime.execute(claim(sessions, author.run_id), sessions)
    with sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "waiting_review"
        assert not db.scalar(select(Timeline.id))
    chat_data = client.get(path).json()["messages"]
    current, = chat_data[-1]["context"]["production"]["reviews"]
    assert current["review_id"] != control["review_id"]
    assert current["proposal"]["duration_ms"] == 4000
    assert chat_data[-1]["id"] == messages[0]["id"]
    assert "顺序" in chat_data[-1]["content"] and "取段" in chat_data[-1]["content"]
    assert client.post(path + "/messages", json=turn).json()["messages"] == chat_data
