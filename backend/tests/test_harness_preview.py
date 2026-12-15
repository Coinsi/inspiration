"""A partial token must not result in a graph read or a checkpoint rewrite."""
# ruff: noqa: F811

import asyncio
import uuid
from collections import Counter

from sqlalchemy import event

from app.models.conversation import ConversationMessage
from app.models.harness import ProductionRun, ProductionTask
from app.modules.harness import service
from app.modules.harness.live_progress import writer
from tests.test_harness_conversation import conversation, start
from tests.test_media_workflow import studio  # noqa: F401


def _start(studio, *, fanout=0):
    _, sessions, ids = studio
    with sessions() as db:
        row = conversation(db, ids)
        message, run, _ = start(db, ids, row)
        run_id, message_id = run.id, message.id
        db.commit()
        ticket = service.claim(db, run_id)
        root = uuid.UUID(ticket["task_id"])
        large = "not-for-streaming/" + "x" * 32768
        task = db.get(ProductionTask, root)
        task.state = {**task.state, "checkpoint_data": large}
        for i in range(fanout):
            db.add(ProductionTask(
                run_id=run_id, parent_id=root, key=f"shot-{i}", status="succeeded",
                goal="child", state={"steps": [{"receipt": {"data": large}}]},
                result={"message": large},
            ))
        db.commit()
    return sessions, ticket, message_id


def partial(message):
    return '{"kind":"finish","message":"' + message


def test_preview_wakes_only_current_subscribers_after_commit(studio):
    from app.modules.conversation.live_wake import PreviewHints

    sessions, ticket, message_id = _start(studio)
    with sessions() as db:
        cid = db.get(ConversationMessage, message_id).conversation_id
    hints = PreviewHints()

    async def listen():
        with (
            hints.watch(sessions, cid) as first,
            hints.watch(sessions, cid) as second,
            hints.watch(sessions, uuid.uuid4()) as unrelated,
        ):
            assert await asyncio.to_thread(hints.listening.wait, 5)
            await asyncio.to_thread(writer(sessions, ticket), partial("第一段文字"))
            await asyncio.wait_for(asyncio.gather(first.wait(), second.wait()), 3)
            assert not unrelated.is_set()
            with sessions() as db:
                task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
                assert task.model_preview == "第一段文字"

    asyncio.run(listen())
    assert not hints._targets


def test_preview_pacing_skips_tiny_first_chunk_and_bounds_database_writes(studio, monkeypatch):
    from types import SimpleNamespace

    from app.modules.harness import live_progress

    sessions, ticket, _ = _start(studio)
    clock = SimpleNamespace(monotonic=lambda: now)
    monkeypatch.setattr(live_progress, "time", clock)
    post = writer(sessions, ticket, min_interval=0.4)
    engine = sessions.kw["bind"]
    writes = []

    def remember(conn, cursor, sql, args, *extra):
        writes.append(args["live_text"])

    event.listen(engine, "before_cursor_execute", remember)
    try:
        for index in range(1, 101):
            now = index / 100
            post(partial("字" * index))
    finally:
        event.remove(engine, "before_cursor_execute", remember)
    assert writes[0] == "字" * 4
    assert len(writes) == 3
    assert len(writes[-1]) >= 84


def test_stream_writes_have_a_fixed_round_trip_budget(studio):
    sessions, ticket, message_id = _start(studio, fanout=63)
    engine = sessions.kw["bind"]
    statements = []
    parameter_bytes = 0

    def record(conn, cursor, sql, args, *extra):
        nonlocal parameter_bytes
        statements.append(sql)
        parameter_bytes += len(str(args).encode("utf8"))

    event.listen(engine, "before_cursor_execute", record)
    try:
        for i in range(12):
            writer(sessions, ticket)(partial(f"第 {i} 段"))
    finally:
        event.remove(engine, "before_cursor_execute", record)
    print("Preview DB calls", len(statements), Counter(q.split()[0] for q in statements))
    print("Driver parameter representation bytes", parameter_bytes)
    assert len(statements) == 12 and all(q.startswith("WITH ") for q in statements)
    assert not any("production_task.state" in q or " SET state=" in q for q in statements)
    with sessions() as db:
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert task.model_preview == "第 11 段" and "model_preview" not in task.state
        assert len(task.state["checkpoint_data"]) > 32768
        assert db.get(ConversationMessage, message_id).updated_at
        run = db.get(ProductionRun, uuid.UUID(ticket["run_id"]))
        rows = service.out(db, run)["tasks"]
        parent = next(row for row in rows if row["id"] == task.id)
        assert parent["state"]["model_preview"] == "第 11 段"
        assert sum("model_preview" in row["state"] for row in rows) == 1


def test_preview_skips_locked_history_and_does_not_resurrect_expired_replies(studio):
    from datetime import timedelta

    from sqlalchemy import select

    sessions, ticket, message_id = _start(studio)
    task_id = uuid.UUID(ticket["task_id"])
    run_id = uuid.UUID(ticket["run_id"])
    post = writer(sessions, ticket)
    post(partial("first"))
    with sessions() as db:
        first = db.get(ConversationMessage, message_id).updated_at
        assert db.get(ProductionTask, task_id).model_preview == "first"

    with sessions() as busy:
        busy.scalar(select(ProductionRun).where(ProductionRun.id == run_id).with_for_update())
        post(partial("run locked"))
    with sessions() as busy:
        busy.scalar(select(ConversationMessage).where(
            ConversationMessage.id == message_id
        ).with_for_update())
        post(partial("message locked"))
    with sessions() as busy:
        busy.scalar(select(ProductionTask).where(ProductionTask.id == task_id).with_for_update())
        post(partial("heartbeat"))
    for key in ("attempt_id", "lease_token", "task_id", "run_id"):
        writer(sessions, {**ticket, key: str(uuid.uuid4())})(partial("wrong ticket"))
    writer(sessions, ticket)(partial("first"))
    post(partial("nobody\\u0000sees this"))
    with sessions() as db:
        assert db.get(ConversationMessage, message_id).updated_at == first
        task = db.get(ProductionTask, task_id)
        assert task.model_preview == "first"
        task.lease_expires_at = service.now() - timedelta(seconds=1)
        db.commit()
    post(partial("expired"))
    with sessions() as db:
        assert db.get(ProductionTask, task_id).model_preview == "first"
        assert not service.finish_attempt(db, ticket, status="succeeded")
        db.commit()
    with sessions() as db:
        task = db.get(ProductionTask, task_id)
        assert task.model_preview is None
        task.state = {**task.state, "model_preview": "legacy"}
        # Legacy JSON can exist on a task upgraded mid-flight.
        assert "model_preview" not in service.out(db, db.get(ProductionRun, run_id))[
            "tasks"
        ][0]["state"]


def test_stream_never_updates_a_frozen_turn_or_replaces_the_next_attempt(studio):
    sessions, ticket, message_id = _start(studio)
    with sessions() as db:
        msg = db.get(ConversationMessage, message_id)
        frozen = {
            **msg.context,
            "production": {**msg.context["production"], "is_current": False},
        }
        msg.context = frozen
        db.commit()
    post = writer(sessions, ticket)
    post(partial("archived"))
    task_id = uuid.UUID(ticket["task_id"])
    with sessions() as db:
        assert db.get(ProductionTask, task_id).model_preview is None
        msg = db.get(ConversationMessage, message_id)
        msg.context = {
            **msg.context,
            "production": {**msg.context["production"], "is_current": True},
        }
        db.commit()
    post(partial("predecessor"))
    with sessions() as db:
        assert db.get(ProductionTask, task_id).model_preview == "predecessor"
        assert service.finish_attempt(db, ticket, status="queued")
        current = service.claim(db, uuid.UUID(ticket["run_id"]))
        db.commit()
    with sessions() as db:
        assert db.get(ProductionTask, task_id).model_preview is None
    writer(sessions, current)(partial("successor"))
    post(partial("late"))
    with sessions() as db:
        assert not service.finish_attempt(db, ticket, status="succeeded")
        assert db.get(ProductionTask, task_id).model_preview == "successor"
        assert service.finish_attempt(db, current, status="succeeded")
        db.commit()
    with sessions() as db:
        assert db.get(ProductionTask, task_id).model_preview is None


def test_preview_storage_fault_is_optional_and_does_not_log_content(caplog):
    from sqlalchemy.exc import OperationalError

    def failed_connection():
        raise OperationalError("private text", {}, Exception("private detail"))

    ticket = {
        key: str(uuid.uuid4()) for key in ("run_id", "task_id", "attempt_id", "lease_token")
    }
    assert writer(failed_connection, ticket)(partial("private stream")) is None
    assert "OperationalError" in caplog.text and "private" not in caplog.text
