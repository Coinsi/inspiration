"""Chat turns choose the current deliverable without changing generation grants."""

# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import select

from app.models.generation import GenerationJob
from app.models.harness import ProductionRun
from app.modules.admin import trace
from app.modules.harness import kernel, runtime, schemas, service, turn_intent
from app.modules.harness.plan_contracts import initial_output
from tests.test_book_reading import book, turn
from tests.test_harness_context import context
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_research_loop import finish, play, read, search, send, start

GOAL = "我想做一张圣书才女的人物立绘,你看看,给出我生成图片的提示词我看看"
PROMPT = "人物立绘提示词\n\n白衣书生，手捧书卷，水墨背景。"
DISCOVER = {"kind": "tool", "tool": "capabilities.discover",
            "arguments": {"names": ["project.search_text", "project.read_context"]}}


def test_novel_prompt_recovers_search_then_delivers_text_without_a_job(studio, monkeypatch):
    client, sessions, _ = studio
    url = start(studio, monkeypatch)
    ref = book(studio, 9)
    rid = send(studio, url, GOAL, ref)
    response, seen = play(studio, url, monkeypatch, rid, [
        {**DISCOVER, "intent": "draft"},
        search(query="private-input", terms=["林秋"]),
        search(query="林秋"), read,
        finish(PROMPT, intent="draft"),
    ])
    assert response["content"] == PROMPT
    endpoint = f"{url}/messages/{response['id']}"
    restored = client.get(endpoint + "/retry-input").json()
    assert restored["content"] == GOAL
    assert restored["file_selections"][0]["id"] == ref["id"]
    retry = client.post(endpoint + "/retry", json={"request_key": str(uuid.uuid4())})
    assert retry.status_code == 409
    assert seen[0]["turn_intent"] == "auto" and seen[-1]["turn_intent"] == "draft"
    assert "intent" in kernel.prepare_cloud_prompt(seen[0]).system
    assert "query_or_terms" in seen[2]["decision_feedback"]
    assert "private-input" not in seen[2]["decision_feedback"]
    steps = response["context"]["production"]["activity"]["recent"]
    assert [s["outcome"] for s in steps] == ["failed", "succeeded", "succeeded"]
    assert steps[0]["invalid_arguments"] and "private-input" not in str(steps)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        task, = service.tasks(db, run)
        assert task.specification["expected_output"] == "reply"
        attempts = trace.attempts(db, rid, task.id, 0, 12)["items"]
        searches = [step for step in attempts if step["tool"] == "project.search_text"]
        assert [step["status"] for step in searches] == ["succeeded", "failed"]
        assert searches[-1]["code"] == "CAPABILITY_UNSUPPORTED"
        assert searches[-1]["invalid_arguments"] and not searches[0]["invalid_arguments"]
        assert not db.scalar(select(GenerationJob.id))


@pytest.mark.parametrize("goal", [
    GOAL, "我想做一段视频，先给我写脚本", "给我写个提示词，确认后再生成图片",
    "I want to create a video. Just give me the prompt first.",
])
def test_no_artifact_guess_or_additional_model_call(studio, monkeypatch, goal):
    url = start(studio, monkeypatch)
    rid = send(studio, url, goal)
    response, seen = play(studio, url, monkeypatch, rid, [finish(PROMPT, intent="draft")])
    assert response["content"] == PROMPT and seen[0]["task"]["expected_output"] == "reply"


def test_media_intent_needs_proof_and_cannot_downgrade(studio, monkeypatch):
    _, sessions, _ = studio
    url = start(studio, monkeypatch)
    rid = send(studio, url, "就按第二版继续吧")
    discover = {"kind": "tool", "tool": "capabilities.discover", "intent": "image",
                "arguments": {"names": ["media.models", "media.plan"]}}
    plan = {"kind": "tool", "tool": "media.plan",
            "arguments": {"summary": "立绘", "items": [
                {"provider": "mock", "request_type": "image", "prompt": "第二版立绘"},
            ]}}
    responses = iter([discover, finish("作品已完成"), finish(PROMPT, intent="draft"), plan])
    monkeypatch.setitem(kernel._KERNELS, "mock", lambda *_: next(responses))
    for _ in range(3):
        assert turn(sessions, rid) == "queued"
    with sessions.begin() as db:
        ticket = service.claim(db, rid)
    runtime.execute(ticket, sessions)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        task, = service.tasks(db, run)
        assert run.status == "needs_plan_approval"
        assert task.specification["expected_output"] == "artifact"
        assert task.specification["output_requirements"]["media_type"] == "image"
        assert not db.scalar(select(GenerationJob.id))
        assert not run.policy["budget_points"]


def test_legacy_retry_only_reopens_guessed_read_only_contract(studio, monkeypatch):
    _, sessions, ids = studio
    url = start(studio, monkeypatch)
    rid = send(studio, url, GOAL)
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        task, = service.tasks(db, run)
        run.context = {k: v for k, v in run.context.items() if k != "turn_intent_version"}
        old = schemas.TaskSpec(key="coordinator", goal=GOAL, **initial_output(GOAL))
        assert old.expected_output == "artifact"
        task.specification = {**task.specification, "expected_output": old.expected_output,
                              "output_requirements": old.output_requirements}
    monkeypatch.setitem(kernel._KERNELS, "mock", lambda *_: finish(PROMPT))
    with sessions.begin() as db:
        ticket = service.claim(db, rid)
    runtime.execute(ticket, sessions)
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        task, = service.tasks(db, run)
        assert task.status == "failed" and task.error["retryable"]
        before = task.state
        task.state = {**before, "approved_media_plans": ["paid"]}
        turn_intent.reopen_legacy_turn(db, run, task)
        assert task.specification["expected_output"] == "artifact"
        task.state = before
        service.control(db, context(db, ids), rid, schemas.Control(
            action="retry", request_key=uuid.uuid4(), expected_revision=run.revision,
        ))
        assert task.specification["expected_output"] == "reply"
    assert turn(sessions, rid) == "succeeded"
    with sessions() as db:
        assert not db.scalar(select(GenerationJob.id))


def test_price_in_background_does_not_lock_a_draft_and_quote_locks_on_model_choice(
    studio, monkeypatch
):
    _, sessions, _ = studio
    url = start(studio, monkeypatch)
    rid = send(studio, url, "视频要多少钱以后再说，先给我人物设定")
    response, _ = play(studio, url, monkeypatch, rid, [finish(PROMPT, intent="draft")])
    assert response["content"] == PROMPT
    rid = send(studio, url, "估个数让我心里有底")
    step = {"kind": "tool", "tool": "capabilities.discover", "intent": "quote",
            "arguments": {"names": ["media.models", "media.quote"]}}
    monkeypatch.setitem(kernel._KERNELS, "mock", lambda *_: step)
    assert turn(sessions, rid) == "queued"
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        task, = service.tasks(db, run)
        assert run.context["quote_only"]
        assert "media.plan" not in task.specification["allowed_tools"]
        assert not db.scalar(select(GenerationJob.id))


def test_premature_finish_preserves_medium_until_user_clarifies(studio, monkeypatch):
    _, sessions, ids = studio
    url = start(studio, monkeypatch)
    rid = send(studio, url, "接着按之前的来")
    actions = iter([
        finish("完成", intent="video"),
        {"kind": "question", "intent": "answer", "message": "要交付哪种？"},
        finish(PROMPT, intent="draft"),
    ])
    monkeypatch.setitem(kernel._KERNELS, "mock", lambda *_: next(actions))
    assert turn(sessions, rid) == "queued"
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        task, = service.tasks(db, run)
        assert task.state["turn_intent"] == "video"
        ticket = service.claim(db, rid)
    runtime.execute(ticket, sessions)
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        service.control(db, context(db, ids), rid, schemas.Control(
            action="reply", message="只给我提示词", request_key=uuid.uuid4(),
            expected_revision=run.revision,
        ))
    assert turn(sessions, rid) == "succeeded"
    with sessions() as db:
        assert not db.scalar(select(GenerationJob.id))
