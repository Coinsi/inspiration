"""Conversation, persistent tool contracts, separate approvals and domain results."""

# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import func, select

from app.core.errors import Conflict, Forbidden, NotFound
from app.models.canvas import Canvas, CanvasRun
from app.models.conversation import ConversationMessage
from app.models.harness import ProductionRun, ProductionTask
from app.models.narrative import Chapter, Novel, Scene, Script
from app.models.shot import Shot, ShotAssetRef
from app.models.skill import CreativeSkill
from app.models.timeline import TimelineItem
from app.modules.conversation.production import publish
from app.modules.harness import authoring, kernel, runtime, service
from app.modules.tools import capabilities
from app.modules.tools.contracts import ToolContext
from tests.test_canvas import node
from tests.test_harness_context import context
from tests.test_harness_conversation import conversation, start
from tests.test_harness_editing_tools import png, source
from tests.test_harness_runtime import command
from tests.test_media_workflow import studio  # noqa: F401


class Author:
    """Each turn uses new sessions, as a replacement worker does."""

    def __init__(self, studio, monkeypatch, **options):
        _, self.sessions, self.ids = studio
        with self.sessions() as db:
            chat = conversation(db, self.ids)
            message, run, _ = start(db, self.ids, chat, **options)
            self.run_id, self.message_id = run.id, message.id
            db.commit()
        self.packets = []
        self.called = set()
        self.monkeypatch = monkeypatch

    def action(self, **data):
        def decide(config, packet, media):
            self.packets.append(packet)
            return data

        self.monkeypatch.setitem(kernel._KERNELS, "mock", decide)
        with self.sessions() as db:
            ticket = service.claim(db, self.run_id)
            db.commit()
            assert ticket, db.get(ProductionRun, self.run_id).status
        runtime.execute(ticket, self.sessions)
        return uuid.UUID(ticket["task_id"])

    def propose(self, tool, **arguments):
        self.called.add(tool)
        self.action(kind="tool", tool="capabilities.discover", arguments={"names": [tool]})
        args = {"summary": "确认后保留这次制作", **arguments}
        task_id = self.action(kind="tool", tool=tool, arguments=args)
        with self.sessions() as db:
            task = db.get(ProductionTask, task_id)
            assert task.status == "waiting_review", (
                task.status,
                task.error,
                task.state.get("steps", [{}])[-1].get("receipt", {}).get("error"),
            )
            prod = db.get(ConversationMessage, self.message_id).context["production"]
            (review,) = prod["reviews"]
            assert review["tool"] == tool and review["proposal"]["summary"] == args["summary"]
            assert not service.claim(db, self.run_id)
            return {
                "expected_revision": prod["revision"],
                "review_id": review["review_id"],
                "task_ids": [task_id],
                "request_key": uuid.uuid4(),
            }

    def save(self, tool, **arguments):
        review = self.propose(tool, **arguments)
        with self.sessions() as db:
            command(db, self.ids, self.run_id, "approve_tool", **review)
            db.commit()
        with self.sessions() as db:
            command(db, self.ids, self.run_id, "approve_tool", **review)
            db.commit()
            task = db.get(ProductionTask, review["task_ids"][0])
            result = task.state["review_decision"]["applied"]
            assert result["status"] == "saved"
            return result["resources"]


def test_full_story_to_studio_from_one_conversation(studio, monkeypatch):
    author = Author(studio, monkeypatch)
    novel, chapter = author.save(
        "story.create_novel", title="入海", opening_title="雨夜", opening_text="河口的雨停了。"
    )
    author.save(
        "story.append_chapter", novel_id=novel["id"], title="回声", content="远处传来汽笛声。"
    )
    author.save(
        "project.create_setting",
        name="海港",
        novel_id=novel["id"],
        category="world",
        content="桥下的旧港口。",
    )
    script, scene = author.save(
        "story.create_script",
        title="入海",
        source_chapter_id=chapter["id"],
        scenes=[
            {
                "heading": "外景 河口 夜",
                "blocks": [
                    {"block_type": "action", "text": "河口的雨停了。"},
                    {"block_type": "character", "text": "安"},
                    {"block_type": "dialogue", "text": "听。"},
                ],
            }
        ],
    )
    first, second = author.save(
        "story.append_shots",
        scene_id=scene["id"],
        shots=[
            {
                "title": "全景",
                "description": "展现河口",
                "duration_sec": 3,
                "motion_prompt": "推进",
            },
            {"title": "近景", "description": "安抬头倾听", "dialogue": "听。"},
        ],
    )
    (asset,) = author.save(
        "project.create_asset", type="character", name="安", description="灰色外套，抬头倾听"
    )
    with author.sessions() as db:
        shot = db.get(Shot, uuid.UUID(second["id"]))
        when = shot.updated_at.isoformat()
    author.save(
        "story.update_shots", edits=[{
            "shot_id": second["id"], "expected_updated_at": when,
            "storyboard": {"duration_sec": 2.5, "camera_angle": "low"},
            "references": [{"action": "link", "asset_id": asset["id"]}],
        }],
    )
    author.save("project.save_prompt", kind="prompt", name="夜色", positive="雨后河口", tags=["夜"])
    author.save("project.save_prompt", kind="fragment", name="色调", positive="灰蓝色")
    author.save(
        "project.create_canvas",
        name="镜头选择",
        document={"nodes": [node("a", "shot", first["id"]), node("b", "asset", asset["id"])]},
    )
    author.save(
        "project.create_director_scene",
        name="排练",
        document={
            "objects": [{"name": "安", "id": str(uuid.uuid4())}],
        },
    )
    image = source(author.sessions, author.ids, png("teal"))
    (timeline,) = author.save(
        "project.create_timeline",
        name="开场",
        clips=[{"generation_id": image["id"], "duration_ms": 4000}],
    )
    with author.sessions() as db:
        updated = db.get(Shot, uuid.UUID(second["id"])).updated_at.isoformat()
    (take,) = author.save(
        "project.adopt_media",
        target={"kind": "shot", "id": second["id"], "expected_updated_at": updated},
        generation_id=image["id"],
    )
    assert take["kind"] == "shot" and take["generation_id"] != image["id"]
    (cut,) = author.save(
        "project.create_cut", name="粗剪", kind="rough", timeline_id=timeline["id"]
    )
    review, _ = author.save("project.request_review", shot_id=second["id"], comment="检查节奏")
    author.save("project.add_comment", review_id=review["id"], comment="建议缩短前奏")
    (decided,) = author.save(
        "project.decide_review", review_id=review["id"], expected_round_no=1,
        decision="approve", note="画面通过",
    )
    assert decided["status"] == "approved"
    (baseline,) = author.save(
        "project.finalize_cut", cut_id=cut["id"], expected_timeline_revision=timeline["revision"]
    )
    assert baseline["kind"] == "cut" and baseline["id"] == cut["id"]
    assert baseline["status"] == "locked" and baseline["baseline_id"]
    author.save(
        "project.create_skill",
        name="雨夜分镜",
        category="shot",
        description="分镜流程",
        instructions="先给出环境全景，再切近景。",
    )
    from app.modules.harness.library_import import IMPORT
    from app.modules.harness.project_changes import EDITS
    from app.modules.harness.timeline_changes import TOOL as UPDATE_TIMELINE
    from app.modules.harness.transcript_changes import TRANSCRIPT_TOOLS

    # Uploads, ASR and timeline edits have separate source-backed scenarios.
    covered = author.called | EDITS.keys() | {IMPORT, UPDATE_TIMELINE} | TRANSCRIPT_TOOLS.keys()
    assert covered == authoring.tools().keys()
    author.action(kind="finish", message="剧本、镜头和粗剪已保存。")
    assert len(author.packets) == 39
    assert author.packets[-1]["saved_resources"][-1]["kind"] == "skill"
    with author.sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        assert run.status == "succeeded" and not run.context.get("skills")
        assert db.scalar(select(func.count()).select_from(Novel)) == 1
        assert db.scalar(select(func.count()).select_from(Chapter)) == 2
        assert db.get(Script, uuid.UUID(script["id"])).content_blocks[2]["text"] == "安"
        assert db.get(Shot, uuid.UUID(first["id"])).storyboard["motion_prompt"] == "推进"
        closer = db.get(Shot, uuid.UUID(second["id"]))
        assert closer.storyboard["duration_sec"] == 2.5 and closer.storyboard["dialogue"] == "听。"
        linked = db.scalar(select(ShotAssetRef).where(ShotAssetRef.shot_id == closer.id))
        assert str(linked.asset_id) == asset["id"]
        assert db.scalar(select(func.count()).select_from(Canvas)) == 1
        assert not db.scalar(select(CanvasRun))
        assert str(db.scalar(select(TimelineItem.generation_id))) == image["id"]
        assert db.scalar(select(func.count()).select_from(CreativeSkill)) == 1
        prod = db.get(ConversationMessage, author.message_id).context["production"]
        assert len(prod["saved_resources"]) >= 17 and not prod["reviews"]


def test_authoring_waits_for_the_original_parent_and_explicit_review(studio, monkeypatch):
    author = Author(studio, monkeypatch)
    with author.sessions() as db:
        scene_id = db.scalar(select(Scene.id))
    control = author.propose(
        "story.append_shots",
        scene_id=str(scene_id),
        shots=[{"title": "新镜头", "description": "尚未批准"}],
    )
    with author.sessions() as db:
        assert not db.scalar(select(Shot.id).where(Shot.title == "新镜头"))
        parent = db.get(Scene, scene_id)
        parent.title = "并发改名"
        db.commit()
        with pytest.raises(Conflict):
            command(db, author.ids, author.run_id, "approve_tool", **control)
        db.rollback()
        command(db, author.ids, author.run_id, "reject_tool", **control)
        publish(db, db.get(ProductionRun, author.run_id))
        db.commit()
        assert not db.scalar(select(Shot.id).where(Shot.title == "新镜头"))
        parent.project_id = author.ids["other"]
        db.flush()
        with pytest.raises(NotFound):
            authoring.source(db, context(db, author.ids), "scene", scene_id)


def test_authoring_creates_nothing_outside_chat_or_without_an_approval(studio):
    _, sessions, ids = studio
    with sessions() as db:
        ctx = context(db, ids)
        args = authoring.NovelDraft(
            title="书名", opening_title="开场", opening_text="内容", summary="保存"
        )
        cap = capabilities.get_capability("story.create_novel", ctx=ctx, context=ToolContext())
        assert not cap.available
        with pytest.raises(Forbidden):
            authoring.propose(db, ctx, ToolContext(), args)
        scope = ToolContext(input_context={"conversation_id": str(uuid.uuid4())})
        snapshot = authoring.propose(db, ctx, scope, args)
        with pytest.raises(Forbidden):
            authoring.approve(db, ctx, scope, args, snapshot)
        assert not db.scalar(select(Novel))


def test_project_writes_cannot_escape_a_selected_scene_or_a_narrowed_task(studio):
    from types import SimpleNamespace

    from app.modules.harness import compiled_plans, plan_contracts

    _, sessions, ids = studio
    with sessions() as db:
        ctx = context(db, ids)
        scene = db.scalar(select(Scene))
        chat = {"conversation_id": str(uuid.uuid4()), "approval_key": str(uuid.uuid4())}
        project = ToolContext(input_context=chat)
        edit = ToolContext(
            scope=[{"target_type": "scene", "target_id": str(scene.id)}], input_context=chat,
        )
        narrow = ToolContext(input_context={**chat, "narrowed_scope": True})
        no_targets = ToolContext(input_context=chat, scope=[
            {"target_type": "scene", "target_id": str(uuid.uuid4())},
        ])
        for name, schema in authoring.tools().items():
            cap = capabilities.get_capability(name, ctx=ctx, context=edit)
            assert cap.available == (name == "story.append_shots")
            assert not capabilities.get_capability(name, ctx=ctx, context=narrow).available
            assert authoring.in_scope(schema, project)
        new = authoring.NewAsset(
            type="prop", name="船灯", description="旧式灯", summary="写入资产库"
        )
        proposal = authoring.propose(db, ctx, project, new)
        for restricted in (edit, narrow):
            with pytest.raises(Forbidden):
                authoring.propose(db, ctx, restricted, new)
            with pytest.raises(Forbidden):
                authoring.approve(db, ctx, restricted, new, proposal)
        storyboard = authoring.Storyboard(
            summary="加一镜", scene_id=scene.id,
            shots=[{"title": "灯塔", "description": "远景，雾气弥漫"}],
        )
        proposal = authoring.propose(db, ctx, edit, storyboard)
        with pytest.raises(Forbidden):
            authoring.approve(db, ctx, no_targets, storyboard, proposal)
        assert db.scalar(select(func.count(Shot.id))) == 1
        authoring.approve(db, ctx, edit, storyboard, proposal)
        assert db.scalar(select(func.count(Shot.id))) == 2

        root = [{"target_type": "shot", "target_id": ids["shot"]}]
        run = SimpleNamespace(context={"scope": root}, work_id=None, conversation_id=uuid.uuid4())
        for spec in ({}, {"scope": None}, {"scope": root}):
            task = SimpleNamespace(specification=spec)
            compiled_plans.check_destination(run, task, "shot", ids["shot"])
            assert plan_contracts.tool_context(run, spec).scope == root
        for spec, ident in (({"scope": []}, ids["shot"]), ({"scope": edit.scope}, ids["shot"])):
            with pytest.raises(Forbidden):
                compiled_plans.check_destination(run, SimpleNamespace(specification=spec),
                                                 "shot", ident)
        with pytest.raises(Forbidden):
            compiled_plans.check_destination(run, SimpleNamespace(specification={}),
                                             "shot", uuid.uuid4())


def test_approved_work_is_shared_by_the_next_conversation_turn(studio, monkeypatch):
    from app.models.conversation import Conversation
    from app.models.work import CreativeWork

    author = Author(studio, monkeypatch)
    author.action(
        kind="plan",
        plan={
            "summary": "建立剪辑工程",
            "tasks": [
                {
                    "key": "prepare",
                    "goal": "新建作品",
                    "kind": "tool",
                    "tool": "work.prepare",
                    "arguments": {"title": "入海", "request_key": str(uuid.uuid4())},
                }
            ],
        },
    )
    with author.sessions() as db:
        assert not db.scalar(select(CreativeWork))
        command(db, author.ids, author.run_id, "approve_plan")
        db.commit()
    author.action(kind="finish", message="无需再次规划")
    with author.sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        work = db.scalar(select(CreativeWork))
        assert work is not None, [(t.status, t.error) for t in service.tasks(db, run)]
        assert run.work_id == work.id
        chat = db.get(Conversation, run.conversation_id)
        assert chat.work_id == work.id
        assert db.get(ConversationMessage, author.message_id).context["work"]["id"] == str(work.id)
        command(db, author.ids, author.run_id, "cancel")
        db.commit()
        _, continued, _ = start(db, author.ids, chat, ordinal=4, content="接着制作")
        assert continued.work_id == work.id


def test_chat_requests_in_one_project_do_not_lock_the_project_or_duplicate(studio, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    from sqlalchemy import text

    from app.core.config import settings
    from app.modules.conversation import service as chat
    from app.modules.conversation.schemas import Send
    from app.modules.harness.schemas import Create

    monkeypatch.setattr(settings, "production_harness_enabled", True)
    _, sessions, ids = studio
    with sessions() as db:
        a = conversation(db, ids).id
        b = conversation(db, ids).id
        db.commit()
    request = Send(content="保留同一个请求", request_key=uuid.uuid4(), mode="test")
    with sessions() as one, sessions() as other:
        # Leave the first transaction open while posting in another conversation.
        chat.send(one, context(one, ids), a, request)
        other.execute(text("SET LOCAL lock_timeout = '2s'"))
        chat.send(other, context(other, ids), b, request)
        other.commit()
        one.commit()
    with sessions() as db:
        chat.send(db, context(db, ids), a, request)
        db.commit()
        assert db.scalar(select(func.count()).select_from(ProductionRun)) == 2
        assert db.scalar(select(func.count()).select_from(ConversationMessage)) == 4
    grant = Create(goal="再试一次", request_key=uuid.uuid4(), engine="mock")

    def submit(_):
        with sessions() as db:
            result = service.create(db, context(db, ids), grant)
            db.commit()
            return result["id"]

    with ThreadPoolExecutor(max_workers=4) as pool:
        assert len(set(pool.map(submit, range(4)))) == 1
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(ProductionRun)) == 3


@pytest.mark.parametrize("decision", ["approve_tool", "reject_tool"])
def test_identical_authoring_action_cannot_reopen_after_a_decision(studio, monkeypatch, decision):
    author = Author(studio, monkeypatch)
    idea = {"title": "星港", "opening_title": "渡轮", "opening_text": "起雾了。"}
    first = author.propose("story.create_novel", **idea)
    task_id, = first["task_ids"]
    with author.sessions() as db:
        command(db, author.ids, author.run_id, decision, **first)
        db.commit()
    # A new execution ticket, a different JSON key order and a cosmetic summary
    # cannot reopen the exact same accepted or rejected proposal.
    author.action(
        kind="tool", tool="story.create_novel",
        arguments={**dict(reversed(list(idea.items()))), "summary": "改一下提案说明"},
    )
    with author.sessions() as db:
        task = db.get(ProductionTask, task_id)
        assert task.status == "queued" and task.state["decision_feedback"]
        assert task.state["review_decision"]["tool"] == "story.create_novel"
        assert task.state["review_decision"]["decision"] == decision
        assert "review_id" not in task.state
        assert db.scalar(select(func.count()).select_from(Novel)) == int(decision == "approve_tool")
        assert not db.get(ConversationMessage, author.message_id).context["production"]["reviews"]

    updated = {**idea, "title": "暮港", "opening_text": "雾散了。"}
    second = author.propose("story.create_novel", **updated)
    assert second["review_id"] != first["review_id"]
    with author.sessions() as db:
        command(db, author.ids, author.run_id, "reject_tool", **second)
        db.commit()
    # Checking only the last review would miss this earlier one.
    author.action(
        kind="tool", tool="story.create_novel", arguments={"summary": "请看", **idea},
    )
    with author.sessions() as db:
        task = db.get(ProductionTask, task_id)
        assert task.status == "queued" and len(task.state["reviewed_actions"]) == 2
        assert "review_id" not in task.state
        assert db.scalar(select(func.count()).select_from(Novel)) == int(decision == "approve_tool")


@pytest.mark.parametrize("lock", [False, True])
def test_adapting_a_pinned_chapter_never_substitutes_a_newer_manuscript(studio, monkeypatch, lock):
    from tests.test_production_scaling import queries

    author = Author(studio, monkeypatch)
    _, chapter = author.save(
        "story.create_novel", title="渡口", opening_title="潮落", opening_text="海雾还没有散。"
    )
    draft = authoring.Screenplay(
        title="渡口", summary="按已选章节改编", source_chapter_id=chapter["id"],
        scenes=[{"heading": "外景 渡口", "blocks": [{"block_type": "action", "text": "海雾"}]}],
    )
    with author.sessions.begin() as db:
        row = db.get(Chapter, uuid.UUID(chapter["id"]))
        pinned = {
            "kind": "chapter", "id": str(row.id), "expected_updated_at": row.updated_at.isoformat()
        }
        chosen = ToolContext(input_context={"project_files": [pinned]})
        ctx = context(db, author.ids)
        with queries(db) as statements:
            preview = draft.preview(db, ctx, chosen, lock=lock)
        assert len(statements) == 1 and preview["source"]["id"] == str(row.id)
    with author.sessions.begin() as db:
        db.get(Chapter, uuid.UUID(chapter["id"])).content = "海雾已经散了。"
    with author.sessions() as db:
        with pytest.raises(Conflict):
            draft.preview(db, context(db, author.ids), chosen, lock=lock)


@pytest.mark.parametrize("pin", ["scene", "script", "selected_scene"])
def test_new_storyboard_uses_the_selected_scene_and_script_versions(studio, pin):
    _, sessions, ids = studio
    with sessions() as db:
        ctx = context(db, ids)
        scene = db.get(Scene, db.get(Shot, uuid.UUID(ids["shot"])).scene_id)
        old = "2000-01-01T00:00:00+00:00"
        if pin == "selected_scene":
            inputs = {"selected_object_versions": {f"scene:{scene.id}": old}}
        else:
            target = scene.id if pin == "scene" else scene.script_id
            inputs = {"project_files": [
                {"kind": pin, "id": str(target), "expected_updated_at": old}
            ]}
        draft = authoring.Storyboard(
            scene_id=scene.id, summary="新增一镜",
            shots=[{"title": "远景", "description": "灯塔亮起。"}],
        )
        with pytest.raises(Conflict):
            draft.preview(db, ctx, ToolContext(input_context=inputs), lock=False)


def test_unloaded_authoring_can_only_discover_the_reviewed_tool(studio, monkeypatch):
    from app.models.harness import ProductionAttempt

    author = Author(studio, monkeypatch)
    name = "story.create_novel"
    key = author.action(
        kind="tool", tool=name, arguments={"summary": "未读参数", "title": "不能冒然保存"},
    )
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        attempt = db.scalars(select(ProductionAttempt).filter_by(task_id=key)).one()
        assert task.status == "queued" and not task.state.get("review")
        assert attempt.operation["tool"] == "capabilities.discover"
        assert attempt.operation["requested_tool"] == name
        assert attempt.operation["arguments"] == {"names": [name]}
        assert attempt.result["loaded"] == [name]
        assert "不能冒然保存" not in str((task.state, attempt.operation, attempt.result))
        assert not db.scalar(select(Novel.id))
    # A fresh decision with different arguments presents a real proposal, never a save.
    key2 = author.action(
        kind="tool", tool=name, arguments={
            "title": "新提案", "summary": "已检查参数",
            "opening_title": "清晨", "opening_text": "潮起。",
        },
    )
    assert key2 == key and "不能冒然保存" not in str(author.packets[-1])
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "waiting_review"
        message = db.get(ConversationMessage, author.message_id)
        review, = message.context["production"]["reviews"]
        assert review["arguments"]["title"] == "新提案"
        assert not db.scalar(select(Novel.id))


@pytest.mark.parametrize("retries", [0, 1, 2])
def test_changing_malformed_scene_arguments_is_one_bounded_correction(studio, monkeypatch, retries):
    author = Author(studio, monkeypatch)
    with author.sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        run.policy = {**run.policy, "max_retries": retries}
        before = db.scalar(select(func.count()).select_from(Script))
        db.commit()
    author.action(
        kind="tool", tool="capabilities.discover", arguments={"names": ["story.create_script"]},
    )
    for number in range(retries + 1):
        key = author.action(
            kind="tool", tool="story.create_script",
            arguments={
                "title": "Wrong shape", "summary": "private-test-value " + str(number),
                "scenes": [{"block_type": "action", "text": "An untrusted text"}],
            },
        )
        if number:
            correction = author.packets[-1]["decision_feedback"]
            assert "scenes.0" in correction and "private-test-value" not in correction
        with author.sessions() as db:
            task = db.get(ProductionTask, key)
            assert task.status == ("queued" if number < retries else "failed")
            assert not task.state.get("review") and not task.state.get("pending_action")
            assert db.scalar(select(func.count()).select_from(Script)) == before
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.error["detail"]["reason"] == "invalid_tool_arguments"
        assert "private-test-value" not in str(task.error)
        assert task.attempts == retries + 2
        assert service.claim(db, author.run_id) is None


def test_corrected_tool_draft_still_requires_user_approval(studio, monkeypatch):
    author = Author(studio, monkeypatch)
    name = "story.create_novel"
    author.action(kind="tool", tool="capabilities.discover", arguments={"names": [name]})
    key = author.action(kind="tool", tool=name, arguments={"title": "归港", "summary": "草稿"})
    with author.sessions() as db:
        assert db.get(ProductionTask, key).state["decision_retries"] == 1
    author.action(
        kind="tool", tool=name, arguments={
            "title": "归港", "summary": "新草稿", "opening_title": "第一章",
            "opening_text": "灯塔亮起。",
        },
    )
    assert "opening_text" in author.packets[-1]["decision_feedback"]
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "waiting_review"
        assert not task.state.get("decision_feedback") and not task.state.get("decision_retries")
        assert not db.scalar(select(Novel.id))


@pytest.mark.parametrize("echo", ["exact", "partial", "changed", "metadata"])
def test_saved_resources_can_be_repeated_exactly_but_never_become_media(
    studio, monkeypatch, echo
):
    author = Author(studio, monkeypatch)
    records = author.save(
        "story.create_novel", title="夜渡", opening_title="靠岸", opening_text="风停了。",
    )
    assert [r["kind"] for r in records] == ["novel", "chapter"]
    repeated = [dict(r) for r in records]
    if echo == "partial":
        repeated.pop()
    elif echo == "changed":
        repeated[0]["id"] = str(uuid.uuid4())
    elif echo == "metadata":
        repeated[0]["technical_validation"] = {"status": "passed"}
    key = author.action(kind="finish", message="《夜渡》和首章《靠岸》已保存。", artifacts=repeated)
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.state["saved_resources"] == records
        assert db.scalar(select(func.count()).select_from(Novel)) == 1
        if echo == "exact":
            assert task.status == "succeeded"
            assert not task.state.get("repair_finish")
            assert not task.result["verified_outputs"] and not task.result["suggested_artifacts"]
            assert not task.result["adopted"] and task.attempts == 3
            assert task.result["message"] == "《夜渡》和首章《靠岸》已保存。"
        else:
            assert task.status == "queued" and task.state["repair_finish"]
            assert not task.result.get("verified_outputs")


def test_chapter_drafts_preserve_indentation_line_breaks_and_trailing_space(studio, monkeypatch):
    author = Author(studio, monkeypatch)
    opening = "　　他看着远处。\r\n\r\n　　海面暗下来。\n"
    sequel = "\n  光落在水面。\n\n　　远处两声汽笛。  "
    novel, first = author.save(
        "story.create_novel", title=" 暮港 ", opening_title=" 第一章 ", opening_text=opening,
    )
    second, = author.save(
        "story.append_chapter", novel_id=novel["id"], title=" 第二章 ", content=sequel,
    )
    with author.sessions() as db:
        chapter = db.get(Chapter, uuid.UUID(first["id"]))
        follow = db.get(Chapter, uuid.UUID(second["id"]))
        assert chapter.content == opening
        assert follow.content == sequel
        assert (novel["name"], chapter.title, follow.title) == ("暮港", "第一章", "第二章")


def test_whitespace_alone_is_not_valid_chapter_content():
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        authoring.NovelDraft(title="书", opening_title="章", opening_text="　\n ", summary="写入")
    with pytest.raises(ValidationError):
        authoring.NewChapter(title="章", novel_id=uuid.uuid4(), content="　\t", summary="写入")


@pytest.mark.parametrize("allow", [True, False])
def test_shot_editing_offers_only_an_authorized_directory_schema(studio, monkeypatch, allow):
    author = Author(studio, monkeypatch)
    if not allow:
        with author.sessions.begin() as db:
            task = db.scalar(select(ProductionTask).filter_by(run_id=author.run_id))
            task.specification = {
                **task.specification,
                "allowed_tools": ["story.update_shots", "media.read_timeline"],
            }
    key = author.action(
        kind="tool", tool="capabilities.discover",
        arguments={"names": ["story.update_shots", "media.read_timeline"]},
    )
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "queued", task.error
        step, = task.state["steps"]
        assert step["receipt"]["tool"] == "capabilities.discover"
        assert "story.update_shots" in step["receipt"]["loaded"]
        assert ("project.browse" in step["receipt"]["loaded"]) is allow
        assert ("project.browse" in task.state["contract"]["tool_contracts"]) is allow
        assert kernel.pending_lookup(task.state) is allow
        assert not task.state.get("review")
