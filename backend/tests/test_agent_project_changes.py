"""Real conversation reviews, optimistic edits and cross-request isolation."""

# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import func, select

from app.core.errors import CapabilityUnsupported, Conflict, Forbidden, Locked, NotFound
from app.models.canvas import Canvas, CanvasRevision, CanvasRun
from app.models.director import DirectorRevision, DirectorScene
from app.models.harness import ProductionRun, ProductionTask
from app.models.narrative import Chapter, Novel
from app.models.prompt import Prompt, PromptFragment
from app.models.skill import CreativeSkill, CreativeSkillVersion
from app.modules.harness import authoring, file_pins, project_changes, project_tools
from app.modules.skill import schemas as skill_schemas
from app.modules.skill import service as skills
from app.modules.tools.contracts import ToolContext
from tests.test_agent_authoring import Author
from tests.test_canvas import node
from tests.test_harness_context import context
from tests.test_harness_runtime import command
from tests.test_media_workflow import studio  # noqa: F401


def current(author, item):
    with author.sessions() as db:
        result = project_tools.read(
            db,
            context(db, author.ids),
            ToolContext(),
            project_tools.Read(id=item["id"], kind=item["kind"]),
        )
        return result["item"]["updated_at"].isoformat()


def test_chat_revises_existing_resources_with_locked_approval_and_version_history(
    studio, monkeypatch
):
    _, sessions, ids = studio
    with sessions.begin() as db:
        selected = skills.create(
            db,
            context(db, ids),
            skill_schemas.SkillIn(
                name="声音",
                description="气氛",
                instructions="渐弱",
                category="edit",
                required_tools=["media.inspect"],
            ),
        )
        skill_id = selected["id"]
    author = Author(studio, monkeypatch, skills=[{"id": skill_id, "revision": 1}])
    _, chapter = author.save(
        "story.create_novel",
        title="夜航",
        opening_title="晚风",
        opening_text="雾起。\n  灯亮了。\n风停。",
    )
    (prompt,) = author.save(
        "project.save_prompt", kind="prompt", name="灯塔", positive="冷色", negative="人群"
    )
    (fragment,) = author.save(
        "project.save_prompt", kind="fragment", name="雾", positive="低饱和", category="style"
    )
    a = node("a", "generate", ids["shot"])
    (canvas,) = author.save(
        "project.create_canvas", name="海上", document={"nodes": [node("idea", "text"), a]}
    )
    actor = str(uuid.uuid4())
    (scene,) = author.save(
        "project.create_director_scene",
        name="港湾",
        document={"objects": [{"name": "安", "id": actor, "rotation": 5}]},
    )
    selected = [
        chapter, prompt, fragment, canvas, scene, {"id": str(skill_id), "kind": "skill"},
    ]
    refs = [project_tools.FileReference(
        kind=item["kind"], id=item["id"], expected_updated_at=current(author, item)
    ) for item in selected]
    with sessions.begin() as db:
        pinned = project_tools.bind_files(db, context(db, ids), refs)
        run = db.get(ProductionRun, author.run_id)
        run.context = {**run.context, "project_files": pinned}
    author.save(
        "story.edit_chapter",
        chapter_id=chapter["id"],
        expected_updated_at=current(author, chapter),
        title="夜色",
        edits=[
            {"before": "风停。", "after": "风静了。"},
            {"before": "  灯亮了。", "after": "  灯光在摇晃。"},
        ],
        append="\n船走远了。",
    )
    for item in (prompt, fragment):
        author.save(
            "project.update_prompt",
            kind=item["kind"],
            prompt_id=item["id"],
            expected_updated_at=current(author, item),
            positive="晚霞",
        )
    (graph,) = author.save(
        "project.update_canvas",
        canvas_id=canvas["id"],
        revision=canvas["revision"],
        nodes={"change": [{"id": "a", "data": {"text": "黎明"}}]},
        edges={"add": [{"id": "e", "source": "idea", "target": "a"}]},
    )
    (rehearsal,) = author.save(
        "project.update_director_scene",
        scene_id=scene["id"],
        revision=scene["revision"],
        objects={"change": [{"id": actor, "position": [1, 2, 3]}]},
        settings={"duration": 7, "camera": {"fov": 50}},
    )
    (skill,) = author.save(
        "project.update_skill",
        skill_id=str(skill_id),
        revision=1,
        instructions="保留两声汽笛",
    )
    assert graph["revision"] == rehearsal["revision"] == 1
    assert skill["revision"] == 2
    assert project_changes.EDITS.keys() <= author.called
    assert author.called <= authoring.tools().keys()
    author.action(kind="finish", message="改动已完成")
    with sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        assert run.status == "succeeded"
        assert run.context["skills"][0]["revision"] == 1
        assert run.context["skills"][0]["instructions"] == "渐弱"
        run = db.get(ProductionRun, author.run_id)
        task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == run.id))
        assert len(task.state[file_pins.KEY]) == len(pinned)
        effective = file_pins.effective(run, task)
        assert effective[0]["name"] == "夜色" and run.context["project_files"] == pinned
        assert all(
            saved["expected_updated_at"] != old["expected_updated_at"]
            for saved, old in zip(effective, pinned, strict=True)
        )
        version = db.get(CreativeSkill, skill_id)
        assert version.document["instructions"] == "保留两声汽笛"
        assert version.document["required_tools"] == ["media.inspect"]
        row = db.get(Chapter, uuid.UUID(chapter["id"]))
        assert row.title == "夜色" and row.content == "雾起。\n  灯光在摇晃。\n风静了。\n船走远了。"
        item = db.get(Prompt, uuid.UUID(prompt["id"]))
        assert (item.positive, item.negative) == ("晚霞", "人群")
        part = db.get(PromptFragment, uuid.UUID(fragment["id"]))
        assert (part.text, part.category) == ("晚霞", "style")
        doc = db.get(Canvas, uuid.UUID(canvas["id"])).document
        assert len(doc["edges"]) == 1 and len(doc["nodes"]) == 2
        assert doc["nodes"][1]["data"]["target_id"] == ids["shot"]
        assert doc["nodes"][1]["data"]["text"] == "黎明"
        director = db.get(DirectorScene, uuid.UUID(scene["id"])).document
        assert director["duration"] == 7 and director["camera"]["fov"] == 50
        assert director["objects"][0]["position"] == [1, 2, 3]
        assert director["objects"][0]["rotation"] == 5
        for model in (CanvasRevision, DirectorRevision, CreativeSkillVersion):
            assert db.scalar(select(func.count()).select_from(model)) == 2
        assert not db.scalar(select(CanvasRun.id))


def test_changed_chapter_rejects_prior_approval_and_preserves_other_edit(studio, monkeypatch):
    _, sessions, ids = studio
    author = Author(studio, monkeypatch)
    _, chapter = author.save(
        "story.create_novel", title="回家", opening_title="夜航", opening_text="灯亮了。"
    )
    review = author.propose(
        "story.edit_chapter",
        chapter_id=chapter["id"],
        expected_updated_at=current(author, chapter),
        edits=[{"before": "亮", "after": "灭"}],
    )
    with sessions.begin() as db:
        pending = db.get(ProductionTask, review["task_ids"][0])
        assert pending.state["review"]["review"]["result"]["differences"] == [
            {"field": "passage", "before": "亮", "after": "灭"}
        ]
        db.get(Chapter, uuid.UUID(chapter["id"])).content = "有人补写了新的开场。"
    with sessions() as db, pytest.raises(Conflict):
        command(db, ids, author.run_id, "approve_tool", **review)
    with sessions() as db:
        assert db.get(Chapter, uuid.UUID(chapter["id"])).content == "有人补写了新的开场。"


def test_patches_fail_closed_on_ambiguous_text_cross_project_or_missing_items(studio, monkeypatch):
    _, sessions, ids = studio
    author = Author(studio, monkeypatch)
    _, chapter = author.save(
        "story.create_novel", title="晚风", opening_title="夜色", opening_text="雾起雾落"
    )
    (canvas,) = author.save(
        "project.create_canvas", name="南", document={"nodes": [node("a", "text")]}
    )
    with sessions() as db:
        ctx = context(db, ids)
        selected = ToolContext(input_context={"conversation_id": str(uuid.uuid4())})
        for quotes in (["雾"], ["雾起", "起雾"], ["不存在"]):
            draft = project_changes.ChapterUpdate(
                chapter_id=chapter["id"],
                expected_updated_at=current(author, chapter),
                summary="修改",
                edits=[{"before": q, "after": "海"} for q in quotes],
            )
            with pytest.raises(Conflict):
                authoring.propose(db, ctx, selected, draft)
        for updates in ({"remove": ["b"]}, {"change": [{"id": "a", "bad": True}]}):
            change = project_changes.CanvasUpdate(
                canvas_id=canvas["id"],
                revision=0,
                summary="改名",
                nodes=updates,
            )
            with pytest.raises((Conflict, CapabilityUnsupported)):
                authoring.propose(db, ctx, selected, change)
        unknown = project_changes.CanvasUpdate(
            canvas_id=uuid.uuid4(), revision=0, name="南方", summary="改名"
        )
        with pytest.raises(NotFound):
            authoring.propose(db, ctx, selected, unknown)
        skill = project_changes.SkillUpdate(
            skill_id=uuid.uuid4(), revision=1, name="新技能", summary="换名称"
        )
        with pytest.raises(Forbidden):
            authoring.propose(db, ctx, selected, skill)
        bad_node = project_changes.CanvasUpdate(
            canvas_id=canvas["id"],
            revision=0,
            summary="增加节点",
            nodes={"add": [{**node("b", "text"), "unrecognized": True}]},
        )
        with pytest.raises(ValueError, match="unrecognized"):
            authoring.propose(db, ctx, selected, bad_node)
        # A model seeing a newer revision through another tool may not silently
        # replace the specific snapshot that the user attached to this turn.
        selected.input_context["project_files"] = [
            {
                "id": chapter["id"],
                "kind": "chapter",
                "expected_updated_at": "2020-01-01T00:00:00+00:00",
            }
        ]
        with pytest.raises(Conflict):
            authoring.propose(
                db,
                ctx,
                selected,
                project_changes.ChapterUpdate(
                    chapter_id=chapter["id"],
                    expected_updated_at=current(author, chapter),
                    summary="追加",
                    append="灯火",
                ),
            )


def test_diff_is_stable_and_keeps_the_actual_change_in_long_quoted_passages():
    before = "原" * 1200 + "雨夜" + "甲" * 800
    after = before.replace("雨夜", "清晨")
    diff = project_changes._difference("passage", before, after)
    assert diff["clipped"] and max(len(diff["before"]), len(diff["after"])) <= 600
    assert "雨夜" in diff["before"] and "清晨" in diff["after"]
    old = {"id": "n1", "data": {"label": "日出", "generate": {"x": 9}, "text": "海"}}
    new = {"data": {"text": "山", "generate": {"x": 9}, "label": "日出"}, "id": "n1"}
    assert project_changes._difference("node", old, new) == {
        "field": "node",
        "subject": "日出 · n1",
        "before": '{"data": {"text": "海"}}',
        "after": '{"data": {"text": "山"}}',
    }


def test_edit_can_preserve_an_untitled_imported_chapter_and_reject_clearing_it(studio, monkeypatch):
    _, sessions, ids = studio
    author = Author(studio, monkeypatch)
    _, item = author.save(
        "story.create_novel", title="冬", opening_title="起", opening_text="雪停了。"
    )
    with sessions.begin() as db:
        db.get(Chapter, uuid.UUID(item["id"])).title = None
    with sessions() as db:
        with pytest.raises(CapabilityUnsupported):
            authoring.propose(
                db,
                context(db, ids),
                ToolContext(input_context={"conversation_id": str(uuid.uuid4())}),
                project_changes.ChapterUpdate(
                    chapter_id=item["id"],
                    expected_updated_at=current(author, item),
                    summary="替换",
                    edits=[{"before": "雪停了。", "after": "  "}],
                ),
            )
    author.save(
        "story.edit_chapter",
        chapter_id=item["id"],
        expected_updated_at=current(author, item),
        append="\n脚印还在。",
    )
    with sessions() as db:
        chapter = db.get(Chapter, uuid.UUID(item["id"]))
        assert chapter.title is None and chapter.content == "雪停了。\n脚印还在。"


@pytest.mark.parametrize("state", ["locked", "archived"])
def test_parent_lock_rejects_chapter_preview_and_prior_approval(studio, monkeypatch, state):
    _, sessions, ids = studio
    author = Author(studio, monkeypatch)
    novel, chapter = author.save(
        "story.create_novel", title="回家", opening_title="夜航", opening_text="灯亮了。"
    )
    args = {
        "chapter_id": chapter["id"], "expected_updated_at": current(author, chapter),
        "append": "屋里静悄悄。",
    }
    review = author.propose("story.edit_chapter", **args)
    with sessions.begin() as db:
        db.get(Novel, uuid.UUID(novel["id"])).status = state
    with sessions() as db, pytest.raises(Locked):
        command(db, ids, author.run_id, "approve_tool", **review)
    with sessions() as db:
        ctx = context(db, ids)
        change = project_changes.ChapterUpdate(summary="补完第一段", **args)
        with pytest.raises(Locked):
            change.preview(db, ctx, ToolContext(), lock=False)
        assert db.get(Chapter, uuid.UUID(chapter["id"])).content == "灯亮了。"
