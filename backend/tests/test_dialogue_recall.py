"""Delayed answers, private cross-thread recall, pagination and revocation."""

# ruff: noqa: F811
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import event, inspect, select, text

from alembic import command
from app.core.errors import NotFound
from app.models.conversation import ConversationMessage as Message
from app.models.harness import ProductionRun, ProductionTask
from app.modules.conversation import recall
from app.modules.conversation.service import conversation_page, history_snapshot
from app.modules.harness import history_tools, kernel, memory, memory_capture, runtime, service
from tests.test_agent_history import message
from tests.test_harness_context import context
from tests.test_harness_conversation import conversation, isolated_kernel, start  # noqa: F401
from tests.test_library_migrations import library_migration_schema  # noqa: F401
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def send(client, ids, text, *, enable=True, save=True, previous=None):
    base = f"/api/v1/projects/{ids['project']}/conversations"
    chat = previous or post_ok(client, base, {})["id"]
    return post_ok(
        client,
        f"{base}/{chat}/messages",
        dict(
            content=text,
            request_key=str(uuid.uuid4()),
            agent_options=dict(use_memory=enable, auto_memory=save),
        ),
    )["messages"][-2:]


def test_long_dialogue_keeps_bounded_decisions_and_searches_originals(studio):
    client, sessions, ids = studio
    with sessions() as db:
        chat = conversation(db, ids)
        recent = []
        for n in range(1, 601):
            body = {
                1: "最初目标是拍一部短片",
                3: "女主的发色就定为银灰色",
                211: "月港桥%_下，蓝衫姑娘留了一封信。",
                565: "片尾只留风声。",
            }.get(n, f"分镜讨论 {n}")
            msg = message(chat, n, body)
            if n == 3:
                msg.context = {"memory_hint": {"content": body}}
            if n == 565:
                msg.recall_text = "无配乐 · 环境音"
            recent.append(msg)
            if not n % 20:
                recall.rollup(chat, recent[-100:], history_snapshot(recent[-100:]))
        db.add_all(recent)
        db.commit()
        cid = chat.id
        entries = chat.rollup["items"]
        assert len(entries) <= 12 and [e["ordinal"] for e in entries][:2] == [1, 3]
        # A pre-upgrade thread has no digest and the user may land hundreds of
        # turns away from the opening. Rehydrate just the opening pair.
        legacy = SimpleNamespace(id=cid, rollup=None)
        page = list(
            db.scalars(
                select(Message)
                .where(Message.conversation_id == cid, Message.ordinal > 500)
                .order_by(Message.ordinal)
            )
        )
        start = recall.rollup(legacy, page, history_snapshot(page), db=db)
        assert start[0]["request"] == "最初目标是拍一部短片"
        ctx = context(db, ids)
        calls = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: calls.append(a[2]))
        results = conversation_page(db, ctx, archived=False, offset=0, q="港桥%_")
        assert len(calls) == 1
        assert results[0]["match"]["ordinal"] == 211
        assert not conversation_page(db, ctx, archived=False, offset=0, q="桥__")
        assert (
            conversation_page(db, ctx, archived=False, offset=0, q="环境音")[0]["match"]["ordinal"]
            == 565
        )
    path = f"/api/v1/projects/{ids['project']}/conversations/{cid}/matches"
    page = client.get(path, params={"q": "分镜"}).json()
    assert len(page["items"]) == 12
    older = client.get(path, params={"q": "分镜", "before": page["before"]}).json()
    assert older["items"][0]["ordinal"] < page["items"][-1]["ordinal"]
    assert client.get(path, params={"q": "分镜", "archived": True}).json()["items"] == []
    assert (
        client.get(path, params={"q": "环境音"}).json()["items"][0]["excerpt"] == "无配乐 · 环境音"
    )
    send(client, ids, "上次提到的「蓝衫姑娘」怎么了？", previous=str(cid))
    with sessions() as db:
        run = db.scalar(select(ProductionRun).where(ProductionRun.conversation_id == cid))
        assert run.context["dialogue"]["digest"][0]["ordinal"] == 1
        run.engine = "mock"
        db.flush()
        ticket = service.claim(db, run.id)
        db.commit()
        packet = runtime.prepare(db, ticket)["packet"]
        assert packet["history_scope"] == "project"
        assert packet["conversation_digest"][1]["ordinal"] == 3
        assert any(e["ordinal"] == 211 for e in packet["related_messages"])
        assert len(packet["context"]["history"]) <= 16


@pytest.mark.parametrize("enabled,history", [(True, True), (False, True), (True, False)])
def test_tool_authorization_private_pairs_and_followup(studio, enabled, history):
    _, sessions, ids = studio
    with sessions() as db:
        active, old, hidden, other = (conversation(db, ids) for _ in range(4))
        hidden.archived_at = datetime.now(UTC)
        other.created_by = uuid.uuid4()
        for chat in (old, hidden, other):
            first_turn = message(chat, 1, "曙光" + "a" * 4000 + "终点")
            second_turn = message(chat, 2, "第二个曙光")
            if chat is old:
                # The same transaction can timestamp both messages identically.
                # Force their UUIDs to sort opposite to their actual order.
                timestamp = datetime.now(UTC) - timedelta(days=1)
                first_turn.created_at = second_turn.created_at = timestamp
                first_turn.id, second_turn.id = uuid.UUID(int=2), uuid.UUID(int=1)
            db.add_all([first_turn, second_turn])
        db.add(message(old, 5, "曙光 private history", agent_options={"use_history": False}))
        private = message(old, 3, "曙光 private", agent_options={"use_memory": False})
        private_reply = message(old, 4, "曙光 sensitive")
        private_reply.request_key = private.request_key
        db.add_all([private, private_reply])
        db.commit()
        _, run, _ = start(
            db,
            ids,
            active,
            agent_options={
                "use_memory": enabled,
                "use_history": history,
            },
        )
        rid, oid = run.id, old.id
        db.commit()
        ticket = service.claim(db, rid)
        db.commit()
        runtime.prepare(db, ticket)
        db.commit()
        ctx = context(db, ids)
        execution = runtime.tool_context(run, ticket)

        def search(**params):
            return history_tools.read_history(
                db, ctx, execution, history_tools.ReadHistory(**params)
            )

        assert not search(query="曙光")["messages"]
        with pytest.raises(NotFound):
            search(conversation_id=oid, ordinal=1)
        if not (enabled and history):
            with pytest.raises(NotFound):
                search(scope="project", query="曙光")
            return
        first = search(scope="project", query="日出", related=["曙光"], limit=1)
        assert first["messages"][0]["text"] == "第二个曙光" and first["next_offset"] == 1
        second = search(scope="project", query="曙光", offset=1)
        assert [m["ordinal"] for m in second["messages"]] == [1]
        assert second["messages"][0]["conversation_id"] == str(oid)
        result = search(scope="project", conversation_id=oid, ordinal=1, text_offset=3000)
        assert result["messages"][0]["text"].endswith("终点")
        assert not search(scope="project", conversation_id=oid, ordinal=4)["messages"]
        assert not search(
            scope="project", query="曙光", since=datetime.now(UTC) + timedelta(days=1)
        )["messages"]


def complete_capture(studio, user, quotes, *, decision=None):
    """Resolve the actual sent turn with the same versions the model saw."""
    _, sessions, _ = studio
    with sessions() as db:
        run = db.scalar(select(ProductionRun).where(
            ProductionRun.context["dialogue"]["message_id"].astext == user["id"]
        ))
        run.engine = "mock"
        db.flush()
        ticket = service.claim(db, run.id)
        db.commit()
        packet = runtime.prepare(db, ticket)["packet"]
        db.commit()
        info = {"preferences": [{"quote": quote} for quote in quotes]}
        if decision:
            info["decision"] = decision
        answer = kernel.ACTION.validate_python(dict(kind="finish", message="好的", continuity=info))
        runtime.apply_action(db, ticket, answer)
        db.commit()
        return packet


def test_supersession_manual_pin_and_forget_are_final(studio):
    client, sessions, ids = studio
    a = "以后女主的服装统一用白色。"
    b = "以后女主的服装统一用蓝色。"
    original, _ = send(client, ids, a + "以后男主的服装统一用黑色。")
    complete_capture(studio, original, [a, "以后男主的服装统一用黑色。"])
    update, _ = send(client, ids, "以后女主的服装统一用红色。" + b)
    complete_capture(studio, update, ["以后女主的服装统一用红色。", b])
    with sessions() as db:
        ctx = context(db, ids)
        notes = memory.listing(db, ctx)
        assert len(notes) == 2
        (changed,) = [note for note in notes if "女主" in note["content"]]
        assert changed["content"] == b and changed["revision"] == 2
        memory.mutate(
            db,
            ctx,
            memory.Save(
                action="save",
                request_key=uuid.uuid4(),
                id=changed["id"],
                expected_revision=2,
                content=changed["content"],
                title=changed["title"],
                pinned=True,
                source_message_id=changed["source_message_id"],
            ),
        )
        db.commit()
    independent, _ = send(client, ids, a)
    complete_capture(studio, independent, [a])
    with sessions() as db:
        ctx = context(db, ids)
        notes = memory.listing(db, ctx)
        assert len(notes) == 2 and notes[0]["pinned"] and notes[0]["content"] == b
        memory.mutate(
            db,
            ctx,
            memory.Forget(
                action="forget",
                request_key=uuid.uuid4(),
                id=changed["id"],
                expected_revision=3,
            ),
        )
        db.commit()
        user = db.get(Message, changed["source_message_id"])
        assert user.context["exclude_recall"] is True
        matches = recall.excerpts(
            db,
            ctx,
            chat_id=uuid.uuid4(),
            work_id=None,
            end=1,
            terms=["女主"],
            cutoff=datetime.now(UTC),
            across=True,
        )
        assert {hit["id"] for hit in matches} == {independent["id"]}
        assert original["id"] not in {hit["id"] for hit in matches}
        assert len(memory.listing(db, ctx)) == 1


def test_optional_metadata_is_validated_and_scoped(studio):
    client, sessions, ids = studio
    unsafe = kernel.ACTION.validate_python(
        dict(kind="finish", message="ok", continuity={"topics": [1]})
    )
    assert unsafe.continuity is None and "continuity" not in unsafe.model_dump()
    text = "女主的服装改成青色长衫。"
    user, _ = send(client, ids, text)
    with sessions() as db:
        ctx = context(db, ids)
        run = db.scalar(select(ProductionRun))
        task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == run.id))
        assert not memory.listing(db, ctx)
        info = dict(
            summary="女主青色长衫",
            topics=["衣着", "青衣"],
            decision={"kind": "changed", "quote": text},
            preferences=[{"quote": "女主的服装改成红色。"}, {"quote": text}],
        )
        action = kernel.ACTION.validate_python(dict(kind="finish", message="好的", continuity=info))
        memory_capture.finish(db, ctx, run, task, action, {})
        memory_capture.finish(db, ctx, run, task, action, {})
        db.commit()
        (note,) = memory.listing(db, ctx)
        assert note["content"] == text and note["revision"] == 1
        saved = db.get(Message, uuid.UUID(user["id"]))
        assert "衣着" in saved.recall_text
        assert saved.context["dialogue_decision"]["quote"] == text
        assert "红色" not in note["content"]


def test_model_hints_are_used_as_leads_not_as_source_text(studio):
    client, sessions, ids = studio
    original = "女主的服装改成青色长衫。"
    send(client, ids, original)
    with sessions() as db:
        run = db.scalar(select(ProductionRun))
        run.engine = "mock"
        db.flush()
        ticket = service.claim(db, run.id)
        db.commit()
        packet = runtime.prepare(db, ticket)["packet"]
        assert packet["record_preferences"] and packet["history_scope"] == "project"
        db.commit()
        answer = kernel.ACTION.validate_python(
            {
                "kind": "finish",
                "message": "后续镜头将沿用青色长衫。",
                "continuity": {
                    "summary": "确认女主服装。",
                    "topics": ["青衣", "戏服"],
                    "preferences": [{"quote": original}],
                },
            }
        )
        runtime.apply_action(db, ticket, answer)
        db.commit()
        assert len(memory.listing(db, context(db, ids))) == 1
    send(client, ids, "上次「戏服」是怎么定的？")
    with sessions() as db:
        run = db.scalar(select(ProductionRun).order_by(ProductionRun.created_at.desc()))
        run.engine = "mock"
        db.flush()
        ticket = service.claim(db, run.id)
        db.commit()
        packet = runtime.prepare(db, ticket)["packet"]
        hit = packet["related_messages"][0]
        assert hit["text"] == original and hit["role"] == "user"
        assert "戏服" not in hit["text"]
        assert packet["personal_memory"][0]["content"] == original


def test_new_dialogue_migration_and_rollback(library_migration_schema):
    connection, config, schema = library_migration_schema
    head = "0111_dialogue_and_previews"
    command.upgrade(config, head)
    assert connection.scalar(
        text(
            "SELECT 1 FROM pg_indexes WHERE schemaname=current_schema() "
            "AND indexname='ix_conversation_message_recall'"
        )
    )
    for table, columns in [
        ("conversation", {"rollup"}),
        ("conversation_message", {"recall_text"}),
        ("agent_memory", {"capture_key"}),
        ("creative_edition", {"video_hash", "preview_hash"}),
    ]:
        assert columns <= {c["name"] for c in inspect(connection).get_columns(table, schema=schema)}
    command.downgrade(config, "0110_revision_media_pin")
    assert not connection.scalar(
        text(
            "SELECT 1 FROM pg_indexes WHERE schemaname=current_schema() "
            "AND indexname='ix_conversation_message_recall'"
        )
    )
    assert connection.scalar(text("SELECT count(*) FROM creative_edition WHERE approved")) == 8
    command.upgrade(config, head)


def test_rollup_never_publishes_active_or_secret_turns():
    chat = SimpleNamespace(id=uuid.uuid4(), rollup=None)
    rows = [message(chat, n, "content " + str(n)) for n in range(1, 19)]
    rows[0].content = "password=not-for-recall"
    rows[3].status = "running"
    earlier = recall.rollup(chat, rows, history_snapshot(rows))
    assert [item["ordinal"] for item in earlier] == [5, 7, 9]
    assert chat.rollup["pending"] == [3]
    rows[3].status = "completed"
    assert [item["ordinal"] for item in recall.rollup(chat, rows, history_snapshot(rows))] == [
        3,
        5,
        7,
        9,
    ]


def test_opt_in_learning_waits_for_evidence_and_separates_sentences(studio):
    client, sessions, ids = studio
    original = "以后女主的服装统一用白色。"
    tentative = "以后女主的服装改成蓝色可能更好。"
    changed = "以后女主的衣服改成绿色。"
    other = "从第一集到大结局，男主都穿白衣。"
    for line, decision in [
        (original, None),
        (tentative, {"kind": "deferred", "quote": tentative}),
        ("以后女主的服装改成蓝色。", {"kind": "rejected", "quote": "以后女主的服装改成蓝色。"}),
    ]:
        user, _ = send(client, ids, line)
        complete_capture(studio, user, [line], decision=decision)
        with sessions() as db:
            note, = memory.listing(db, context(db, ids))
            assert note["content"] == original and note["revision"] == 1
    update, _ = send(client, ids, changed)
    complete_capture(studio, update, [changed])
    mixed, _ = send(client, ids, "这一版暂时用绿色。" + other)
    complete_capture(studio, mixed, ["这一版暂时用绿色。", other])
    private, _ = send(client, ids, "以后旁白默认用英文。请勿保存。")
    complete_capture(studio, private, ["以后旁白默认用英文。"])
    with sessions() as db:
        ctx = context(db, ids)
        assert {(m["content"], m["revision"]) for m in memory.listing(db, ctx)} == {
            (changed, 2), (other, 1),
        }
    user, _ = send(client, ids, "怎么给背景音乐做淡出？")
    assert not complete_capture(studio, user, []).get("personal_memory")
