"""Cross-turn recall must not confer permissions, undo decisions or leak other conversations."""

# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import event

from app.core.errors import NotFound
from app.models.conversation import Conversation, ConversationMessage
from app.models.harness import ProductionRun
from app.modules.harness import history_tools, runtime, service
from app.modules.tools.contracts import ToolContext
from tests.test_harness_context import context
from tests.test_harness_conversation import conversation, isolated_kernel, start  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401


def message(chat, number, content, **data):
    return ConversationMessage(
        conversation_id=chat.id,
        ordinal=number,
        request_key=uuid.uuid4(),
        role="user" if number % 2 else "assistant",
        content=content,
        status="completed",
        context=data,
    )


def test_history_search_scoped_to_earlier_pairs_and_live_lease(studio):
    _, sessions, ids = studio
    with sessions() as db:
        chat, unrelated = conversation(db, ids), conversation(db, ids)
        db.add(message(unrelated, 1, "another conversation"))
        for n in range(1, 40):
            db.add(message(chat, n, f"history {n}"))
        outputs = [
            {"type": "image", "id": str(uuid.uuid4()), "blob_hash": f"{n:064x}"} for n in range(500)
        ]
        db.add(
            message(
                chat,
                40,
                "故事" * 2200,
                outputs=outputs,
                production={
                    "saved_resources": [
                        {
                            "id": str(uuid.uuid4()),
                            "kind": "novel",
                            "name": "归港",
                            "secret": "private",
                        }
                    ],
                    "reviews": [{"code": "not for model"}],
                },
            )
        )
        db.add(message(chat, 41, "current"))
        _, run, _ = start(
            db, ids, chat, ordinal=42, history={"messages": [], "history_truncated": True}
        )
        rid, cid, other = run.id, chat.id, unrelated.id
        db.commit()
    with sessions() as db:
        ticket = service.claim(db, rid)
        db.commit()
        prepared = runtime.prepare(db, ticket)
        assert prepared["packet"]["earlier_messages"] == "production.read_history"
        db.commit()
    with sessions() as db:
        chat = db.get(Conversation, cid)
        later = message(chat, 44, "future answer")
        later.execution_kind, later.execution_id = "production", rid
        db.add(later)
        db.add(message(chat, 43, "future user message"))
        db.commit()
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        execution = runtime.tool_context(run, ticket)
        ctx = context(db, ids)

        def read(**kwargs):
            return history_tools.read_history(
                db, ctx, execution, history_tools.ReadHistory(**kwargs)
            )

        calls = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: calls.append(a[2]))
        first = read()
        assert len(calls) == 2
        assert [item["ordinal"] for item in first["messages"]] == list(range(35, 41))
        assert first["next_before"] == 35
        assert first["messages"][-1]["total_resources"] == 501
        assert len(first["messages"][-1]["resources"]) == 2
        assert read(before=first["next_before"])["messages"][-1]["ordinal"] == 34
        assert read(ordinal=41)["messages"] == []
        assert read(ordinal=43)["messages"] == []
        detail = read(ordinal=40, text_offset=3000, resource_offset=493)
        item = detail["messages"][0]
        assert item["text"] == "故事" * 700
        assert item["resources"][0]["id"] == outputs[493]["id"]
        assert item["resources"][0]["expected_blob_hash"] == outputs[493]["blob_hash"]
        assert item["resources"][-1]["name"] == "归港"
        assert "private" not in str(detail) and "not for model" not in str(detail)
        assert item["next_text_offset"] is None and item["next_resource_offset"] is None
        wrong_chat = ToolContext(
            input_context={**execution.input_context, "conversation_id": str(other)}
        )
        with pytest.raises(NotFound):
            history_tools.read_history(db, ctx, wrong_chat, history_tools.ReadHistory())
        service.finish_attempt(db, ticket, status="queued")
        db.commit()
        with pytest.raises(NotFound):
            read()


def test_previous_resources_are_quoted_locators_not_grants(studio):
    _, sessions, ids = studio
    file = {
        "kind": "novel",
        "name": "归港",
        "id": str(uuid.uuid4()),
        "allowed_tools": ["everything"],
        "expected_updated_at": "2026-01-01T00:00:00Z",
    }
    with sessions() as db:
        chat = conversation(db, ids)
        _, run, _ = start(
            db,
            ids,
            chat,
            history={
                "messages": [
                    {
                        "role": "user",
                        "content": "按这份小说改编",
                        "ordinal": 1,
                        "project_files": [file],
                    },
                    {
                        "role": "assistant",
                        "content": "小说已保存",
                        "ordinal": 2,
                        "saved_resources": [file],
                    },
                ]
            },
        )
        db.commit()
        ticket = service.claim(db, run.id)
        db.commit()
        packet = runtime.prepare(db, ticket)["packet"]
        quoted = packet["context"]["history"]
        assert quoted[0]["project_files"] == quoted[1]["saved_resources"]
        assert "allowed_tools" not in quoted[0]["project_files"][0]
        assert quoted[0]["ordinal"] == 1
        assert quoted[0]["trust"] == "quoted_history"
        assert not packet["scope"] and not packet.get("project_files")


def test_large_media_grid_keeps_prior_text_and_an_explicit_continuation():
    from app.modules.conversation.service import history_snapshot

    chat = Conversation(id=uuid.uuid4())
    old = message(chat, 1, "先做十二段素材")
    grid = message(
        chat,
        2,
        "已制作",
        outputs=[
            {"id": str(uuid.uuid4()), "type": "image", "blob_hash": "a" * 64} for _ in range(500)
        ],
    )
    snapshot = history_snapshot([old, grid])
    assert snapshot["history_truncated"]
    user, assistant = snapshot["messages"]
    assert user["content"] == old.content
    assert assistant["ordinal"] == 2 and assistant["partial"]
    assert len(assistant["media_outputs"]) == 6
    assert len(grid.context["outputs"]) == 500


@pytest.mark.parametrize("explicit", [False, True])
def test_running_chat_never_ignores_changed_grants_or_model(studio, explicit):
    from app.core.errors import Conflict
    from app.modules.conversation import production
    from app.modules.conversation.schemas import Send

    _, sessions, ids = studio
    with sessions() as db:
        chat = conversation(db, ids)
        message, run, _ = start(db, ids, chat, agent_options={"profile": "extended"})
        frozen = message.context["production"]
        assert frozen["skills"] == frozen["scope"] == []
        assert frozen["model_provider"] is None
        control = (
            {"run_id": run.id, "action": "respond", "expected_revision": run.revision}
            if explicit
            else None
        )
        for change in [
            {"scope": [{"target_type": "shot", "target_id": ids["shot"]}]},
            {"skills": [{"id": uuid.uuid4(), "revision": 1}]},
            {"agent_options": {"use_memory": False}},
            {"model_provider": "another-model"},
        ]:
            data = Send(content="继续", request_key=uuid.uuid4(), production=control, **change)
            with pytest.raises(Conflict):
                production.start(
                    db, context(db, ids), chat, ConversationMessage(), data, {"messages": []}
                )
        assert frozen["is_current"]
        assert run.revision == 1 and run.status == "queued"
        assert run.context.get("guidance_pending") is None


def test_file_only_input_may_ask_to_read_but_never_approve():
    from pydantic import ValidationError

    from app.modules.conversation.schemas import Send

    data = {
        "request_key": uuid.uuid4(),
        "project_files": [
            {"kind": "chapter", "id": uuid.uuid4(), "expected_updated_at": "2026-12-04T00:00:00Z"}
        ],
    }
    assert Send(**data).content
    command = {"run_id": uuid.uuid4(), "expected_revision": 1}
    assert Send(**data, production={**command, "action": "respond"}).content
    with pytest.raises(ValidationError):
        Send(**data, production={**command, "action": "approve_plan"})
