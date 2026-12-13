"""Count actual scheduler SQL and exercise lease checks across transaction boundaries."""

# ruff: noqa: F811
import uuid
from collections import Counter

import pytest
from sqlalchemy import event, text

from app.core.errors import NotFound
from app.models.conversation import ConversationMessage
from app.models.harness import ProductionRun, ProductionTask
from app.modules.harness import kernel, runtime, service
from tests.test_harness_conversation import conversation
from tests.test_harness_runtime import plan, seeded
from tests.test_media_workflow import studio  # noqa: F401


@pytest.mark.parametrize("chat", [False, True])
def test_one_decision_locks_once_per_transaction_and_publishes_once(studio, monkeypatch, chat):
    monkeypatch.setitem(
        kernel._KERNELS, "fixture", lambda *_: {"kind": "finish", "message": "开场完成"}
    )
    sessions, ids, rid = seeded(studio, plan(("first", {})))
    with sessions.begin() as db:
        if chat:
            run = db.get(ProductionRun, rid)
            run.conversation_id = conversation(db, ids).id
            message = ConversationMessage(
                conversation_id=run.conversation_id, ordinal=2, role="assistant",
                execution_kind="production", execution_id=rid, status="running",
                request_key=uuid.uuid4(), content="",
            )
            db.add(message)
            db.flush()
            mid = message.id
        ticket = service.claim(db, rid)

    engine, queries = sessions.kw["bind"], []

    def record(_conn, _cursor, sql, *_):
        queries.append(" ".join(sql.split()))

    event.listen(engine, "before_cursor_execute", record)
    try:
        runtime.execute(ticket, sessions)
    finally:
        event.remove(engine, "before_cursor_execute", record)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        assert run.status == "succeeded"
        if chat:
            message = db.get(ConversationMessage, mid)
            assert message.context["production"]["event_sequence"] == run.event_sequence
            assert message.status == "completed" and message.content == "开场完成"

    reads = [q for q in queries if q.startswith("SELECT")]
    locks = [q for q in reads if "production_run.id" in q and "FOR UPDATE" in q]
    pairs = [q for q in reads if "production_attempt.lease_token =" in q]
    messages = [q for q in reads if "conversation_message.id" in q]
    print("Chat", chat, Counter(q.split()[0] for q in queries),
          "run locks", len(locks), "pairs", len(pairs), "messages", len(messages))
    # Prepare, reserve, checkpoint, apply. No extra lock in the same transaction.
    assert len(locks) == len(pairs) == 4
    assert len(messages) == int(chat)


@pytest.mark.parametrize("boundary", ["commit", "rollback", "savepoint"])
def test_cancel_after_releasing_lock_fences_finish_in_same_session(studio, boundary):
    sessions, _, rid = seeded(studio)
    ticket = runtime._schedule(sessions, rid, allow_dispatch=True)
    with sessions() as reader:
        nested = reader.begin_nested() if boundary == "savepoint" else None
        locked = service.lock_attempt(reader, ticket)
        assert locked.matches(reader, ticket)
        if nested:
            nested.rollback()
        elif boundary == "commit":
            reader.commit()
        else:
            reader.rollback()
        assert not locked.matches(reader, ticket)
        with sessions.begin() as writer:
            writer.execute(text("SET LOCAL lock_timeout = '2s'"))
            writer.get(ProductionRun, rid).status = "canceled"
            task = writer.get(ProductionTask, uuid.UUID(ticket["task_id"]))
            task.status, task.lease_token = "canceled", None
        assert not service.finish_attempt(reader, ticket, locked=locked, status="succeeded")
        assert locked.run.status == locked.task.status == "canceled"
        assert locked.attempt.status == "late_result"


def test_matching_lock_never_bypasses_wrong_ticket_or_new_lease_deadline(studio, monkeypatch):
    sessions, _, rid = seeded(studio)
    ticket = runtime._schedule(sessions, rid, allow_dispatch=True)
    with sessions.begin() as db:
        locked = service.lock_attempt(db, ticket)
        wrong = {**ticket, "lease_token": str(uuid.uuid4())}
        with pytest.raises(NotFound):
            service.finish_attempt(db, wrong, locked=locked, status="succeeded")
        deadline = locked.task.lease_expires_at
        monkeypatch.setattr(service, "now", lambda: deadline)
        assert not service.finish_attempt(db, ticket, locked=locked, status="succeeded")
        assert locked.task.status == "uncertain"
        assert locked.attempt.status == "late_result"
