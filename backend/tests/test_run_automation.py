"""Explicit, idempotent edits to chat approvals. No remote provider is used."""
# ruff: noqa: F811

import uuid

import pytest
from sqlalchemy import func, select

from app.models.conversation import Conversation, ConversationMessage
from app.models.generation import GenerationJob
from app.models.harness import ProductionEvent, ProductionRun, ProductionTask
from app.modules.harness import service
from tests.test_agent_authoring import Author
from tests.test_agent_media_plan import batch, load
from tests.test_chat_continuity import CONSENT, follow
from tests.test_media_workflow import studio  # noqa: F401


def request(author, consent, *, include_pending=False):
    with author.sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        url = (f"/api/v1/projects/{run.project_id}/conversations/{run.conversation_id}"
               f"/runs/{run.id}/automation")
        body = {
            "request_key": str(uuid.uuid4()),
            "expected_revision": run.revision,
            "expected_version": run.context.get("automation_version", 0),
            "automation": consent,
        }
        if include_pending:
            body["pending_event_sequence"] = run.event_sequence
        return url, body


def put(client, author, consent, **kwargs):
    url, body = request(author, consent, **kwargs)
    result = client.put(url, json=body)
    assert result.status_code == 200, result.text
    return result.json()


@pytest.mark.parametrize("replay", [True, False])
def test_two_open_tabs_cannot_release_a_quote_twice(studio, monkeypatch, replay):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    client, sessions, _ = studio
    author = Author(studio, monkeypatch)
    load(author)
    author.action(kind="tool", tool="media.plan", arguments=batch("日出"))
    url, body = request(author, CONSENT, include_pending=True)
    other = body if replay else {**body, "request_key": str(uuid.uuid4())}
    barrier = Barrier(2)

    def submit(command):
        barrier.wait(timeout=15)
        return client.put(url, json=command).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        codes = sorted(pool.map(submit, [body, other]))
    assert codes == ([200, 200] if replay else [200, 409])
    with sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        assert len(run.context["plan_grants"]) == 1
        assert run.context["automation_version"] == run.context["approved_media_count"] == 1
        assert len(service.tasks(db, run)) == 2
        assert not db.scalar(select(GenerationJob.id))


def test_legacy_manual_approval_still_consumes_the_new_limit(studio, monkeypatch):
    from tests.test_agent_plan_quotes import approve

    client, sessions, _ = studio
    author = Author(studio, monkeypatch)
    load(author)
    author.action(kind="tool", tool="media.plan", arguments=batch("海面", "灯塔"))
    with sessions.begin() as db:
        run = db.get(ProductionRun, author.run_id)
        run.context = {k: v for k, v in run.context.items() if k != "approved_media_count"}
        approve(author, db, uuid.uuid4(), run.revision)
    result = put(client, author, CONSENT)
    assert result["automation"]["used"] == result["approved_media_count"] == 2
    assert result["status"] != "needs_plan_approval"


def test_change_while_waiting_does_not_answer_or_change_draft(studio, monkeypatch):
    client, sessions, _ = studio
    author = Author(studio, monkeypatch, automation={**CONSENT, "media": ["image"]})
    waiting = author.action(kind="question", message="用哪版？")
    follow(author, "revoke_automation", "关闭自动生成")
    url, body = request(author, CONSENT)
    response = client.put(url, json=body)
    assert response.status_code == 200, response.text
    value = response.json()
    assert value["automation_version"] == 1 and not value["automation_revoked"]
    assert value["automation"] == {**CONSENT, "used": 0}
    assert client.put(url, json=body).json() == value
    assert client.put(url, json={**body, "automation": None}).status_code == 409
    assert client.put(url, json={**body, "request_key": str(uuid.uuid4())}).status_code == 409
    result = client.get(url.split("/runs/")[0]).json()
    assert len(result["messages"]) == 2
    projected = result["messages"][0]["context"]["production"]
    assert projected["automation_version"] == 1 and not projected["automation_revoked"]
    assert projected["questions"][0]["message"] == "用哪版？"
    revoked = put(client, author, None)
    assert revoked["automation_revoked"] and revoked["automation_version"] == 2
    # Retry a delayed success after revocation. No old authority may be restored.
    assert client.put(url, json=body).json() == revoked
    updated = put(client, author, {**CONSENT, "mode": "smart", "budget_points": 88})
    assert not updated["automation_revoked"] and updated["automation"]["budget_points"] == 88
    with sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        assert run.revision == body["expected_revision"] and run.policy["budget_points"] == 0
        assert db.get(ProductionTask, waiting).status == "waiting_input"
        assert db.scalar(select(func.count(ConversationMessage.id)).where(
            ConversationMessage.conversation_id == run.conversation_id
        )) == 2
        assert db.scalar(select(func.count(ProductionEvent.id)).where(
            ProductionEvent.run_id == run.id, ProductionEvent.kind == "user.change_automation"
        )) == 3
        assert not db.scalar(select(GenerationJob.id))


def test_pending_quote_switch_is_once_and_keeps_granted_work(studio, monkeypatch):
    client, sessions, _ = studio
    author = Author(studio, monkeypatch)
    load(author)
    parent = author.action(kind="tool", tool="media.plan", arguments=batch("海港"))
    url, body = request(author, CONSENT, include_pending=True)
    assert client.put(url, json={**body, "pending_event_sequence": 0}).status_code == 409
    first = client.put(url, json=body)
    assert first.status_code == 200, first.text
    assert first.json()["automation"]["used"] == first.json()["approved_media_count"] == 1
    assert client.put(url, json=body).json() == first.json()
    with sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        grants = run.context["plan_grants"]
        assert len(grants) == 1 and len(service.tasks(db, run)) == 2
        child = next(t for t in service.tasks(db, run) if t.parent_id == parent)
        assert child.state["generation_grant"] == grants[0]
    put(client, author, None)
    new = put(client, author, {**CONSENT, "max_outputs": 1})
    assert new["automation"]["used"] == 1
    with sessions.begin() as db:
        run = db.get(ProductionRun, author.run_id)
        assert run.context["plan_grants"] == grants and run.policy["budget_points"] == 500
        child = next(t for t in service.tasks(db, run) if t.parent_id == parent)
        assert child.status == "queued" and child.state["generation_grant"] == grants[0]
        child.status = "succeeded"
        child.result = {"message": "已完成"}
    author.action(kind="tool", tool="media.plan", arguments=batch("海面"))
    with sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        assert run.status == "needs_plan_approval" and run.context["plan_grants"] == grants
        assert not db.scalar(select(GenerationJob.id))


@pytest.mark.parametrize(
    "case", ["future", "smart", "narrow", "limit", "price", "old_revision", "timing"]
)
def test_pending_approval_is_scoped(studio, monkeypatch, case):
    client, sessions, _ = studio
    author = Author(studio, monkeypatch)
    load(author)
    parent = author.action(kind="tool", tool="media.plan", arguments=batch("海面", "海港"))
    if case == "timing":
        with sessions.begin() as db:
            task = db.get(ProductionTask, parent)
            estimate = {**task.state["pending_plan_estimate"], "shot_seconds": [7, 6]}
            task.state = {**task.state, "pending_plan_estimate": estimate}
    if case == "price":
        from app.modules.harness import plan_quotes
        monkeypatch.setattr(plan_quotes, "recheck", lambda *a: None)
    consent = {**CONSENT, **{
        "smart": {"mode": "smart"}, "narrow": {"media": ["image"]}, "limit": {"max_outputs": 1},
    }.get(case, {})}
    url, body = request(author, consent, include_pending=case not in {"future", "smart"})
    if case == "old_revision":
        body["expected_revision"] += 1
    result = client.put(url, json=body)
    assert result.status_code == (409 if case == "old_revision" else 200), result.text
    with sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        assert run.status == "needs_plan_approval" and not run.context.get("plan_grants")
        assert not run.policy["budget_points"] and not db.scalar(select(GenerationJob.id))


def test_approval_is_scoped_to_chat_owner_and_active_main(studio, monkeypatch):
    client, sessions, _ = studio
    author = Author(studio, monkeypatch)
    url, body = request(author, CONSENT)
    with sessions() as db:
        cid = db.get(ProductionRun, author.run_id).conversation_id
    assert client.put(url.replace(str(cid), str(uuid.uuid4())), json=body).status_code == 404
    for invalid in ({"used": 0}, {"providers": []}, {"media": []}, {"budget_points": 0},
                    {"max_outputs": 257}, {"mode": "admin"}):
        bad = {**body, "automation": {**CONSENT, **invalid}}
        assert client.put(url, json=bad).status_code == 422
    for key in ("side_for", "direct_request"):
        with sessions.begin() as db:
            run = db.get(ProductionRun, author.run_id)
            run.context = {**run.context, "side_for": None, key: True}
        assert client.put(url, json=body).status_code == 409
    with sessions.begin() as db:
        run = db.get(ProductionRun, author.run_id)
        run.context = {**run.context, "direct_request": False}
        run.status = "paused"
    assert put(client, author, CONSENT)["status"] == "paused"
    with sessions.begin() as db:
        db.get(Conversation, cid).archived_at = service.now()
    assert client.put(url, json=request(author, None)[1]).status_code == 409
    with sessions.begin() as db:
        db.get(Conversation, cid).archived_at = None
        db.get(ProductionRun, author.run_id).status = "succeeded"
    assert client.put(url, json=request(author, None)[1]).status_code == 409
