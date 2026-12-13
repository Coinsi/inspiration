"""A model may plan several changes but cannot approve or skip a step."""

# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import func, select

from app.core.errors import Conflict
from app.models.conversation import ConversationMessage
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.models.narrative import Chapter, Novel, Scene, Script
from app.models.shot import Shot
from app.modules.harness import kernel, outline, runtime, schemas, service
from tests.test_agent_authoring import Author
from tests.test_harness_context import context
from tests.test_harness_runtime import command
from tests.test_media_workflow import studio  # noqa: F401

BOOK = "story.create_novel"
SCRIPT = "story.create_script"
SHOTS = "story.append_shots"
MEDIA = "media.plan"
ORDER = [BOOK, SCRIPT, SHOTS]
NOVEL = {"title": "入海", "opening_title": "归港", "opening_text": "浪涌。"}
SCENES = [{"heading": "码头", "blocks": [{"block_type": "action", "text": "浪涌。"}]}]


def start(studio, monkeypatch, tools=ORDER):
    goal = "新建小说，保存剧本，创建分镜。"
    if tools[-1] == MEDIA:
        goal += "生成视频。"
    author = Author(studio, monkeypatch, content=goal)
    key = author.action(kind="outline", tools=tools)
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "queued"
        assert task.state["outline"] == {"tools": tools, "index": 0}
        assert task.state["loaded_tools"] == tools[:1]
        assert not db.scalar(select(GenerationJob.id))
        assert not db.scalar(select(Novel.id))
    return author, key


def read(author, kind, ident):
    before = len(author.packets)
    key = author.action(kind="finish", message="单一来源由服务端按固定版本读取")
    assert len(author.packets) == before
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert "pending_action" not in task.state and task.status == "queued"
        assert task.state["outline"]["read_ids"] == [ident]
        result = task.state["steps"][-1]["receipt"]
        assert result["tool"] == "project.read" and result["data"]["kind"] == kind
        assert result["data"]["item"]["id"] == ident


def test_single_goal_crosses_fresh_workers_and_confirms_each_write(studio, monkeypatch):
    author, key = start(studio, monkeypatch)
    _, chapter = author.save(BOOK, **NOVEL)
    assert kernel.system_for(author.packets[1]) == kernel.OUTLINE_DRAFT_SYSTEM
    read(author, "chapter", chapter["id"])
    with author.sessions() as db:
        prod = db.get(ConversationMessage, author.message_id).context["production"]
        assert prod["outline"] == {"tools": ORDER, "completed": 1}
    _, scene = author.save(
        SCRIPT, source_chapter_id=chapter["id"], title="码头夜色", scenes=SCENES,
    )
    assert author.packets[-1]["outline"]["read_ids"] == [chapter["id"]]
    assert author.packets[-1]["outline"]["index"] == 1
    assert author.packets[-1]["project_files"][0]["id"] == chapter["id"]
    read(author, "scene", scene["id"])
    author.save(SHOTS, scene_id=scene["id"], shots=[
        {"title": "浪涌", "description": "海浪冲上码头。", "duration_sec": 2},
    ])
    author.action(kind="finish", message="已完成。")
    assert kernel.system_for(author.packets[-1]) == kernel.OUTLINE_RESULT_SYSTEM
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "succeeded" and task.state["outline"]["index"] == 3
        assert task.result["total_saved"] == 5
        prod = db.get(ConversationMessage, author.message_id).context["production"]
        assert prod["outline"] == {"tools": ORDER, "completed": 3}
        assert db.scalar(select(func.count()).select_from(Novel)) == 1
        script = db.scalars(select(Script).where(
            Script.source_chapter_id == uuid.UUID(chapter["id"])
        )).one()
        assert db.get(Scene, uuid.UUID(scene["id"])).script_id == script.id
        shot = db.scalars(select(Shot).where(Shot.scene_id == uuid.UUID(scene["id"]))).one()
        assert shot.title == "浪涌" and shot.storyboard["duration_sec"] == 2
        assert not db.scalar(select(GenerationJob.id))


@pytest.mark.parametrize("action", [
    {"kind": "tool", "tool": MEDIA, "arguments": {}},
    {"kind": "tool", "tool": "media.generate", "arguments": {}},
    {"kind": "tool", "tool": SHOTS, "arguments": {}},
    {"kind": "tool", "tool": "sandbox.run", "arguments": {}},
    {"kind": "delegate", "plan": {"summary": "代做", "tasks": [{"key": "a", "goal": "x"}]}},
    {"kind": "plan", "plan": {"summary": "代做", "tasks": [{"key": "a", "goal": "x"}]}},
    {"kind": "finish", "message": "都已完成"},
    {"kind": "outline", "tools": [SCRIPT, MEDIA]},
])
def test_outline_cannot_be_skipped_or_replaced(studio, monkeypatch, action):
    author, key = start(studio, monkeypatch, ORDER + [MEDIA])
    author.action(**action)
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "queued" and task.state["decision_retries"] == 1
        assert task.state["outline"]["index"] == 0
        assert not task.state.get("pending_plan") and not task.state.get("review_id")
        assert not db.scalar(select(GenerationJob.id))
        assert not db.scalar(select(Novel.id))


def test_refusal_waits_for_instructions_before_a_new_proposal(studio, monkeypatch):
    author, key = start(studio, monkeypatch)
    review = author.propose(BOOK, **NOVEL)
    for _ in range(2):
        with author.sessions.begin() as db:
            command(db, author.ids, author.run_id, "reject_tool", **review)
    with author.sessions.begin() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "waiting_input" and task.state["outline"]["index"] == 0
        assert not db.scalar(select(Novel.id))
        assert not service.claim(db, author.run_id)
        prod = db.get(ConversationMessage, author.message_id).context["production"]
        assert prod["questions"] and not prod["reviews"]
        command(db, author.ids, author.run_id, "reply", message="把小说改名为潮汐。")
    author.save(BOOK, **{**NOVEL, "title": "潮汐"})
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.state["outline"]["index"] == 1
        assert db.scalars(select(Novel.title)).one() == "潮汐"


def test_checked_source_cannot_be_guessed_swapped_or_changed(studio, monkeypatch):
    author, key = start(studio, monkeypatch)
    _, chapter = author.save(BOOK, **NOVEL)
    args = {"title": "码头夜色", "scenes": SCENES, "summary": "按首章改编"}
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.state["outline"]["index"] == 1
        with pytest.raises(runtime.DecisionCorrection):
            outline.guard(task.state, schemas.ToolAction(
                kind="tool", tool=SCRIPT, arguments={**args, "source_chapter_id": chapter["id"]},
            ))
    read(author, "chapter", chapter["id"])
    for ident in (str(uuid.uuid4()), []):
        author.action(kind="tool", tool=SCRIPT, arguments={**args, "source_chapter_id": ident})
        with author.sessions() as db:
            task = db.get(ProductionTask, key)
            assert task.status == "queued" and not task.state.get("review_id")
    review = author.propose(SCRIPT, source_chapter_id=chapter["id"], **args)
    with author.sessions.begin() as db:
        db.get(Chapter, uuid.UUID(chapter["id"])).content = "另一位编辑的改动"
    with pytest.raises(Conflict), author.sessions.begin() as db:
        command(db, author.ids, author.run_id, "approve_tool", **review)
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "waiting_review" and task.state["outline"]["index"] == 1
        assert not db.scalar(select(Script.id).where(
            Script.source_chapter_id == uuid.UUID(chapter["id"])
        ))


def test_pins_at_batch_boundary_do_not_authorize_a_different_storyboard(studio, monkeypatch):
    author, key = start(studio, monkeypatch, [SCRIPT, SHOTS, MEDIA])
    _, scene = author.save(SCRIPT, title="码头夜色", scenes=SCENES)
    read(author, "scene", scene["id"])
    shots = [{"title": f"码头{i}", "description": f"浪涌{i}"} for i in range(40)]
    saved = author.save(SHOTS, scene_id=scene["id"], shots=shots)
    from tests.test_screenplay_performance import measured

    with author.sessions.begin() as db:
        task = db.get(ProductionTask, key)
        ctx = context(db, author.ids)
        assert not db.scalar(select(GenerationJob.id))
        assert len(outline.visible(task.state)["approved_shots"]) == len(shots)
        from app.modules.conversation import production, production_view

        view, = production_view.tasks(db, [author.run_id])
        assert view.state["outline"] == {"tools": [SCRIPT, SHOTS, MEDIA], "index": 2}
        view.state = outline.approved_batch(view.state)
        assert production._outline([view])["completed"] == 2
        view.status = "succeeded"
        assert production._outline([view])["completed"] == 3
        with measured(db) as sql:
            outline.check_quote(db, ctx, task.state)
        assert sql == {"SELECT": 1}
        shot = db.get(Shot, uuid.UUID(saved[-1]["id"]))
        shot.title = "修改机位"
        db.flush()
        with pytest.raises(Conflict):
            outline.check_quote(db, ctx, task.state)


@pytest.mark.parametrize("tools", [
    [MEDIA, BOOK], [SCRIPT, "sandbox.run"], ["project.read", BOOK],
    ["media.generate", MEDIA], [SCRIPT, "memory.propose"], [BOOK, BOOK, MEDIA, MEDIA],
])
def test_unsupported_and_out_of_order_stages_never_run(studio, monkeypatch, tools):
    author = Author(studio, monkeypatch)
    key = author.action(kind="outline", tools=tools)
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "queued" and task.state["decision_retries"] == 1
        assert not task.state.get("outline") and not task.state.get("loaded_tools")
        assert not db.get(ProductionRun, author.run_id).context.get("plan_grants")
