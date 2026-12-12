"""A confirmed or declined engineering candidate is a durable decision, not an LLM tool."""

# ruff: noqa: F811
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import func, select

from app.core.errors import Conflict
from app.models.conversation import ConversationMessage
from app.models.engineering import EngineeringChange, EngineeringCommit
from app.models.harness import ProductionEvent, ProductionRun, ProductionTask, ProductionWake
from app.models.identity import Membership
from app.modules.engineering import schemas as engineering
from app.modules.engineering import service as edits
from app.modules.harness import candidate_wait, schemas, service, wake
from app.modules.harness.temporal_activities import inspect_run
from tests.test_agent_authoring import Author
from tests.test_engineering import request, setup
from tests.test_harness_context import context
from tests.test_harness_runtime import command
from tests.test_harness_temporal import create_temporal
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def proposal(studio):
    client, _, _, root, wid, source = setup(studio)
    path = f"{root}/works/{wid}/engineering"
    change = post_ok(client, path + "/changes", request(source))
    return uuid.UUID(wid), f"{path}/changes/{change['id']}", change


def chat_wait(studio, monkeypatch):
    wid, path, change = proposal(studio)
    author = Author(studio, monkeypatch)
    with author.sessions.begin() as db:
        db.get(ProductionRun, author.run_id).work_id = wid
    task_id = author.action(
        kind="wait",
        change_id=change["id"],
        fingerprint=change["fingerprint"],
        message="审阅《归港》的工程修改后我会继续。",
    )
    with author.sessions() as db:
        task = db.get(ProductionTask, task_id)
        assert task.status == "waiting_candidate", (task.status, task.error)
        current = db.get(ConversationMessage, author.message_id).context["production"]
        assert current["status"] == "needs_attention"
        (card,) = current["candidates"]
        assert card["fingerprint"] == change["fingerprint"]
        assert card["work_id"] == str(wid) and card["task_id"] == str(task_id)
    return (
        author,
        path,
        {
            "fingerprint": change["fingerprint"],
            "waiting": {
                "run_id": str(author.run_id),
                "task_id": str(task_id),
                "revision": current["revision"],
            },
        },
    )


@pytest.mark.parametrize("action", ["accept", "reject"])
def test_decision_is_bound_idempotent_and_returns_to_chat(studio, monkeypatch, action):
    client, sessions, _ = studio
    author, path, body = chat_wait(studio, monkeypatch)
    report = client.get(path + "/review").json()
    assert report["can_decide"] and report["resources"] == [{"before": None, "after": "片头参考"}]
    assert report["fingerprint"] == body["fingerprint"] and "snapshot" not in report
    opposite = "accept" if action == "reject" else "reject"
    decision = {**body, **({"note": "把片头换成远景"} if action == "reject" else {})}
    for attempt in (
        {**decision, "waiting": {**body["waiting"], "task_id": str(uuid.uuid4())}},
        {**decision, "waiting": {**body["waiting"], "revision": 99}},
        {**decision, "fingerprint": "f" * 64},
    ):
        assert client.post(path + "/" + action, json=attempt).status_code == 409
    status = "accepted" if action == "accept" else "rejected"
    compact = post_ok(client, path + "/" + action + "?compact=true", decision)
    assert compact["status"] == status and compact["fingerprint"] == body["fingerprint"]
    assert "snapshot" not in compact and "canonical_commands" not in compact
    assert client.post(path + "/" + opposite, json=body).status_code == 409
    if action == "reject":
        assert (
            client.post(path + "/reject", json={**decision, "note": "改写决定"}).status_code == 409
        )
    author.action(kind="finish", message="决定已记录")
    packet = author.packets[-1]
    assert packet["candidate_decision"]["adopted"] == (action == "accept")
    assert packet["candidate_decision"]["feedback"] == decision.get("note", "")
    assert post_ok(client, path + "/" + action, decision)["status"] == status
    progress = client.get(path + "/previews").json()
    assert progress["status"] == status and "snapshot" not in progress
    with sessions() as db:
        assert db.get(ProductionRun, author.run_id).status == "succeeded"
        assert not db.get(ConversationMessage, author.message_id).context["production"][
            "candidates"
        ]
        assert db.scalar(select(func.count()).select_from(EngineeringCommit)) == int(
            action == "accept"
        )
        assert (
            db.scalar(
                select(func.count())
                .select_from(ProductionEvent)
                .where(ProductionEvent.kind == "candidate.decided")
            )
            == 1
        )


def test_pause_or_lost_role_cannot_adopt_or_decline_from_stale_chat(studio, monkeypatch):
    client, sessions, ids = studio
    author, path, body = chat_wait(studio, monkeypatch)
    with sessions.begin() as db:
        command(db, ids, author.run_id, "pause")
    for action in ("accept", "reject"):
        assert client.post(path + "/" + action, json=body).status_code == 409
    with sessions.begin() as db:
        command(db, ids, author.run_id, "resume")
        db.scalar(
            select(Membership).where(Membership.project_id == uuid.UUID(ids["project"]))
        ).role = "writer"
    assert client.get(path + "/review").json()["can_decide"] is False
    for action in ("accept", "reject"):
        assert client.post(path + "/" + action, json=body).status_code == 403
    assert client.get(path).json()["status"] == "proposed"


def test_decline_resets_temporal_signal_without_racing_late_ack(studio, monkeypatch):
    client, sessions, ids = studio
    wid, path, change = proposal(studio)
    _, _, waiting = create_temporal(studio, monkeypatch)
    _, _, other = create_temporal(studio, monkeypatch)
    with sessions.begin() as db:
        run = db.get(ProductionRun, waiting)
        run.work_id = wid
        task = service.tasks(db, run)[0]
        task.state = candidate_wait.begin(
            db,
            context(db, ids),
            run,
            task,
            schemas.WaitAction(
                kind="wait", change_id=change["id"], fingerprint=change["fingerprint"]
            ),
        )
        task.status = "waiting_candidate"
        service.reconcile(db, run)
    signals = wake.take(sessions)
    assert {s.run_id for s in signals} == {waiting, other}
    post_ok(
        client, path + "/reject", {"fingerprint": change["fingerprint"], "note": "请保留温暖色调"}
    )
    wake.settle(sessions, [(signal, None) for signal in signals])
    (again,) = wake.take(sessions)
    assert again.run_id == waiting
    assert inspect_run(sessions, waiting)["ready"] == 1
    with sessions() as db:
        assert db.get(ProductionWake, other).due_at > datetime.now(UTC) + timedelta(minutes=1)
        current = service.tasks(db, db.get(ProductionRun, waiting))[0]
        assert current.state["candidate_decision"]["feedback"] == "请保留温暖色调"


def test_accept_and_reject_racing_only_one_wins(studio):
    _, sessions, ids = studio
    wid, _, change = proposal(studio)
    cid = uuid.UUID(change["id"])

    def decide(action):
        with sessions() as db:
            ctx = context(db, ids)
            try:
                cls = engineering.Accept if action == "accept" else engineering.Reject
                result = getattr(edits, action)(
                    db, ctx, wid, cid, cls(fingerprint=change["fingerprint"])
                )
                db.commit()
                return result["status"]
            except Conflict:
                db.rollback()
                return "conflict"

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(decide, ["accept", "reject"]))
    assert results.count("conflict") == 1
    with sessions() as db:
        assert db.get(EngineeringChange, cid).status in results
        assert db.scalar(select(func.count()).select_from(EngineeringCommit)) == int(
            "accepted" in results
        )
