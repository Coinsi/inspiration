"""Concurrent multi-user chat over isolated PostgreSQL. No provider or real clock waits."""

# ruff: noqa: F811
import json
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import timedelta

import pytest
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy import select

from app.core.config import settings
from app.core.errors import Conflict, NotFound
from app.core.security import create_access_token
from app.models.conversation import Conversation, ConversationMessage
from app.models.harness import ProductionAttempt, ProductionEvent, ProductionRun, ProductionTask
from app.models.identity import Membership, User
from app.modules.conversation import live, production, schemas
from app.modules.conversation import service as conversations
from app.modules.harness import service
from app.modules.harness.live_progress import writer
from tests.test_harness_context import context
from tests.test_media_workflow import studio  # noqa: F401


@dataclass
class Actor:
    marker: str
    uid: uuid.UUID
    token: str
    path: str
    cid: uuid.UUID
    initial: dict
    original: dict | None = None
    changed: dict | None = None
    current: dict | None = None
    old_ticket: dict | None = None
    ticket: dict | None = None

    @property
    def headers(self):
        return {"Authorization": f"Bearer {self.token}"}

    @property
    def credentials(self):
        return HTTPAuthorizationCredentials(scheme="Bearer", credentials=self.token)

    @property
    def run_id(self):
        return uuid.UUID(self.original["task_id"])


def actors(client, sessions, project_id, count=4):
    base = f"/api/v1/projects/{project_id}/conversations"
    shared_key = str(uuid.uuid4())
    with sessions() as db:
        users = [
            User(
                username=f"chat_{i}",
                email=f"chat_{i}@example.com",
                display_name=f"Chat {i}",
                password_hash="unused",
            )
            for i in range(count)
        ]
        db.add_all(users)
        db.flush()
        ids = [user.id for user in users]
        db.add_all([Membership(project_id=project_id, user_id=uid, role="admin") for uid in ids])
        db.commit()
    result = []
    for i, uid in enumerate(ids):
        token = create_access_token(str(uid))
        marker = f"private-owner-{i}"
        payload = {"request_key": shared_key, "content": f"{marker} initial", "mode": "test"}
        response = client.post(base, json={}, headers={"Authorization": f"Bearer {token}"})
        assert response.status_code == 200, response.text
        cid = uuid.UUID(response.json()["id"])
        result.append(Actor(marker, uid, token, f"{base}/{cid}", cid, payload))
    return result


def burst(pool, group, operation, copies=3):
    """Start all requests together without relying on sleeps or completion order."""
    gate = threading.Barrier(len(group) * copies, timeout=60)

    def execute(actor, index):
        gate.wait()
        return operation(actor, index)

    pending = [[pool.submit(execute, actor, index) for index in range(copies)] for actor in group]
    return [[item.result(timeout=120) for item in batch] for batch in pending]


def post(client, actor, path, body, expected=200):
    response = client.post(actor.path + path, json=body, headers=actor.headers)
    assert response.status_code == expected, (path, response.status_code, response.text[:500])
    return response.json()


def command(client, actor, action, key, expected=200):
    return post(
        client,
        actor,
        f"/messages/{actor.current['id']}/control",
        {"action": action, "request_key": key},
        expected,
    )


def snapshot(actor, project_id):
    return json.loads(live.snapshot(actor.credentials, project_id, actor.cid))


def claim(sessions, actor):
    with sessions() as db:
        ticket = service.claim(db, actor.run_id, lease_seconds=3600)
        db.commit()
    return ticket


def finish(sessions, actor, ticket, text, *, failed=False):
    with sessions() as db:
        accepted = service.finish_attempt(
            db,
            ticket,
            status="failed" if failed else "succeeded",
            result=None if failed else {"message": text},
            error={"message": text, "retryable": True} if failed else None,
        )
        db.flush()
        production.publish(db, db.get(ProductionRun, actor.run_id))
        db.commit()
        return accepted


def test_concurrent_replays_steering_restart_and_late_worker_results(studio, monkeypatch):
    client, sessions, ids = studio
    monkeypatch.setattr(settings, "production_harness_enabled", True)
    monkeypatch.setattr(live, "SessionLocal", sessions)
    project_id = uuid.UUID(ids["project"])
    group = actors(client, sessions, project_id)
    change_key, pause_key, resume_key, cancel_key, retry_key = [str(uuid.uuid4()) for _ in range(5)]
    with ThreadPoolExecutor(max_workers=12) as pool:
        created = burst(pool, group, lambda a, _: post(client, a, "/messages", a.initial))
        for actor, responses in zip(group, created, strict=True):
            assert all(len(row["messages"]) == 2 for row in responses)
            actor.original = responses[0]["messages"][-1]
            assert all(row["messages"][-1]["id"] == actor.original["id"] for row in responses)
            actor.old_ticket = claim(sessions, actor)
            writer(sessions, actor.old_ticket)(
                json.dumps({"kind": "finish", "message": f"{actor.marker} original preview"})[:-2]
            )
            actor.changed = {
                "request_key": change_key,
                "mode": "test",
                "content": f"{actor.marker} changed",
                "production": {
                    "run_id": str(actor.run_id),
                    "action": "steer",
                    "expected_revision": actor.original["context"]["production"]["revision"],
                    "task_ids": [actor.old_ticket["task_id"]],
                },
            }
        assert len({a.run_id for a in group}) == len(group)

        # One replay of the initial message races two deliveries of the new instruction.
        changed = burst(
            pool,
            group,
            lambda a, i: post(client, a, "/messages", a.initial if i == 2 else a.changed),
        )
        for actor, batch in zip(group, changed, strict=True):
            messages = batch[0]["messages"]
            assert [m["ordinal"] for m in messages] == [1, 2, 3, 4]
            assert messages[1]["content"] == f"{actor.marker} original preview"
            assert messages[1]["context"]["production"]["is_current"] is False
            actor.current = messages[-1]
            assert actor.current["id"] == batch[1]["messages"][-1]["id"]
            assert actor.current["task_id"] == str(actor.run_id)
            post(client, actor, "/messages", {**actor.changed, "content": "changed payload"}, 409)
            post(
                client,
                actor,
                f"/messages/{actor.original['id']}/control",
                {"action": "cancel"},
                409,
            )

        paused = burst(pool, group, lambda a, _: command(client, a, "pause", pause_key))
        assert all(r["status"] == "paused" for batch in paused for r in batch)
        for actor in group:
            assert claim(sessions, actor) is None
            assert snapshot(actor, project_id)["messages"][-1]["status"] == "paused"

        # Rebuild worker state from durable IDs only. No session survives this boundary.
        resumed = burst(pool, group, lambda a, _: command(client, a, "resume", resume_key))
        assert all(r["status"] in {"queued", "running"} for batch in resumed for r in batch)
        for actor in group:
            assert command(client, actor, "pause", pause_key)["status"] != "paused"
            command(client, actor, "cancel", pause_key, 409)
            post(
                client,
                actor,
                f"/messages/{actor.current['id']}/control",
                {"action": "pause", "request_key": pause_key, "additional_turns": 1},
                409,
            )
            actor.ticket = claim(sessions, actor)
            assert actor.ticket["task_id"] != actor.old_ticket["task_id"]
            with sessions() as db:
                run = db.get(ProductionRun, actor.run_id)
                assert [row["content"] for row in run.context["history"]] == [
                    actor.initial["content"],
                    f"{actor.marker} original preview",
                ]
                assert run.context["facts"][-1]["text"] == actor.changed["content"]

        canceled, recovering = group[:2], group[2:]
        for actor in recovering:
            assert finish(sessions, actor, actor.ticket, "temporary failure", failed=True)

        def interrupt(a, _):
            if a in canceled:
                return command(client, a, "cancel", cancel_key)["status"]
            endpoint = f"/messages/{a.current['id']}/retry"
            return post(client, a, endpoint, {"request_key": retry_key})["messages"][-1]["status"]

        results = burst(pool, group, interrupt)
        assert all(s == "cancelled" for batch in results[:2] for s in batch)
        assert all(s in {"queued", "running"} for batch in results[2:] for s in batch)
        for actor in recovering:
            actor.ticket = claim(sessions, actor)

        def delayed(a, index):
            if index == 0:
                writer(sessions, a.old_ticket)('{"kind":"finish","message":"stale preview')
                return finish(sessions, a, a.old_ticket, "stale result")
            if index == 1:
                return finish(sessions, a, a.ticket, f"{a.marker} final")
            return post(client, a, "/messages", a.changed)

        results = burst(pool, group, delayed)
        for i, (actor, batch) in enumerate(zip(group, results, strict=True)):
            assert batch[0] is False
            assert batch[1] is (actor in recovering)
            assert len(batch[2]["messages"]) == 4
            other = group[(i + 1) % len(group)]
            assert client.get(other.path, headers=actor.headers).status_code == 404
            with pytest.raises(NotFound):
                live.snapshot(actor.credentials, project_id, other.cid)
            final = snapshot(actor, project_id)
            assert "stale" not in str(final) and other.marker not in str(final)
            assert len(final["messages"]) == 4
            first, last = final["messages"][1::2]
            assert first["content"] == f"{actor.marker} original preview"
            assert first["context"]["production"]["is_current"] is False
            assert last["status"] == ("completed" if actor in recovering else "cancelled")
            assert last["content"] == (f"{actor.marker} final" if actor in recovering else "")
            with sessions() as db:
                run = db.get(ProductionRun, actor.run_id)
                assert run.created_by == actor.uid and run.conversation_id == actor.cid
                past = db.get(ProductionTask, uuid.UUID(actor.old_ticket["task_id"]))
                assert past.status == "superseded"
                assert (
                    db.get(ProductionAttempt, uuid.UUID(actor.old_ticket["attempt_id"])).status
                    == "late_result"
                )
                events = list(
                    db.scalars(select(ProductionEvent.kind).where(ProductionEvent.run_id == run.id))
                )
                for action in [
                    "steer",
                    "pause",
                    "resume",
                    "retry" if actor in recovering else "cancel",
                ]:
                    assert events.count(f"user.{action}") == 1
                assert (
                    len(
                        list(
                            db.scalars(
                                select(ConversationMessage.id).where(
                                    ConversationMessage.conversation_id == actor.cid
                                )
                            )
                        )
                    )
                    == 4
                )


def test_rollback_and_expired_lease_do_not_duplicate_or_revive_replaced_work(studio, monkeypatch):
    client, sessions, ids = studio
    monkeypatch.setattr(settings, "production_harness_enabled", True)
    monkeypatch.setattr(live, "SessionLocal", sessions)
    project_id = uuid.UUID(ids["project"])
    actor = actors(client, sessions, project_id, count=1)[0]
    own_ids = {**ids, "user": actor.uid}

    # Interrupt the transaction after all rows are staged and before commit.
    with pytest.raises(InterruptedError), sessions.begin() as db:
        staged = conversations.send(
            db, context(db, own_ids), actor.cid, schemas.Send(**actor.initial)
        )
        abandoned_id = staged["messages"][-1]["task_id"]
        raise InterruptedError("simulated process failure")
    with sessions() as db:
        assert db.get(ProductionRun, abandoned_id) is None
    assert snapshot(actor, project_id)["messages"] == []

    with ThreadPoolExecutor(max_workers=3) as pool:
        created = burst(pool, [actor], lambda a, _: post(client, a, "/messages", a.initial))
    actor.original = created[0][0]["messages"][-1]
    assert len({response["messages"][-1]["id"] for response in created[0]}) == 1
    legacy = f"/messages/{actor.original['id']}/control"
    for action in ("pause", "resume"):
        initial = post(client, actor, legacy, {"action": action})
        duplicate = post(client, actor, legacy, {"action": action})
        assert initial["context"]["production"] == duplicate["context"]["production"]
    # Use independent transactions for each worker and checkpoint.
    for step in range(6):
        ticket = claim(sessions, actor)
        with sessions.begin() as db:
            task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
            assert task.state.get("checkpoint", 0) == step
            assert service.finish_attempt(
                db,
                ticket,
                status="queued",
                state={**task.state, "checkpoint": step + 1},
            )
    ticket = claim(sessions, actor)
    with sessions.begin() as db:
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert task.state["checkpoint"] == 6
        task.lease_expires_at = service.now() - timedelta(seconds=1)
        old_reply = conversations._reply_row(
            db, db.get(Conversation, actor.cid), uuid.UUID(actor.original["id"])
        )
    assert claim(sessions, actor) is None
    pending = post(client, actor, "/messages", actor.initial)["messages"][-1]
    assert pending["status"] == "needs_review"
    assert pending["context"]["production"]["retryable"] is False
    post(client, actor, f"/messages/{pending['id']}/retry", {"request_key": str(uuid.uuid4())}, 409)

    replacement = {
        "request_key": str(uuid.uuid4()),
        "mode": "test",
        "content": "replace the expired work",
        "production": {
            "run_id": str(actor.run_id),
            "action": "steer",
            "expected_revision": pending["context"]["production"]["revision"],
            "task_ids": [ticket["task_id"]],
        },
    }
    actor.current = post(client, actor, "/messages", replacement)["messages"][-1]
    assert not finish(sessions, actor, ticket, "expired callback")
    assert finish(sessions, actor, claim(sessions, actor), "recoverable", failed=True)
    # A retry request which read the old message before the new turn was
    # committed must re-check ownership of the current projection under lock.
    with sessions() as db, pytest.raises(Conflict):
        production.retry(
            db, context(db, own_ids), old_reply, schemas.Retry(request_key=uuid.uuid4())
        )
    last = snapshot(actor, project_id)["messages"][-1]
    assert last["status"] == "failed" and last["id"] == actor.current["id"]
    assert "expired callback" not in str(last)
    key = str(uuid.uuid4())
    response = post(client, actor, f"/messages/{last['id']}/retry", {"request_key": key})
    assert response["messages"][-1]["status"] == "running"
    assert finish(sessions, actor, claim(sessions, actor), "done")
    # Loss of the HTTP acknowledgement may outlive the whole retry.
    replay = post(client, actor, f"/messages/{last['id']}/retry", {"request_key": key})
    assert replay["messages"][-1]["content"] == "done"
    assert replay["messages"][-1]["status"] == "completed"
    assert claim(sessions, actor) is None
