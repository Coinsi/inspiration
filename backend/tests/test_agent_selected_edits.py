"""A selected object remains bound to the version the agent and user saw."""

# ruff: noqa: F811
import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import select
from sqlalchemy.exc import DBAPIError

from app.core.errors import Conflict, Locked
from app.models.enums import Role
from app.models.harness import ProductionRun, ProductionTask
from app.models.narrative import Novel, Scene, Script
from app.models.setting import Setting
from app.models.shot import Shot
from app.modules.harness import file_pins, kernel
from app.modules.tools import registry
from app.modules.tools.contracts import ToolContext
from app.modules.tools.invocation import invoke
from tests.test_agent_authoring import Author
from tests.test_agent_file_pins import pin
from tests.test_harness_runtime import command
from tests.test_harness_tools import context, selected
from tests.test_media_workflow import studio  # noqa: F401


def rename(target, title="海边的渡轮"):
    return {
        **target,
        "summary": "保留镜头名称与渡轮的联系",
        "ops": [{"op": "set_field", "field": "title", "value": title}],
    }


def test_scoped_decisions_keep_permissions_and_require_a_real_lookup():
    discovery = {"name": "capabilities.discover", "input_schema": {"allowed": ["object.read"]}}
    packet = {
        "scope": [{"target_type": "shot", "target_id": str(uuid.uuid4())}],
        "task": {"goal": "加载其他工具"}, "tools": [discovery],
    }
    assert kernel.system_for(packet) == kernel.SELECTED_ENTRY_SYSTEM
    loaded = ["object.read", "object.propose_edit"]
    packet["tools"] += [{"name": name} for name in loaded]
    packet["steps"] = [{"receipt": {"tool": "capabilities.discover", "loaded": loaded}}]
    assert kernel.pending_lookup(packet)
    packet["steps"].append({"receipt": {"tool": "object.read", "status": "succeeded"}})
    assert not kernel.pending_lookup(packet)
    assert kernel.system_for(packet) == kernel.SELECTED_SYSTEM
    view = kernel.decision_packet(packet, kernel.SELECTED_SYSTEM)
    assert view["tools"][0] == discovery
    assert view["scope"] == packet["scope"] and view["steps"] == packet["steps"][1:]
    assert kernel.system_for({**packet, "tools": [{"name": "media.generate"}]}) == kernel.SYSTEM
    assert kernel.system_for({**packet, "project_files": ["pinned"]}) == kernel.SYSTEM


@pytest.mark.parametrize("read_tool", ["object.read", "project.read", "project.browse"])
def test_writer_cannot_turn_a_stale_read_into_a_fresh_proposal(studio, monkeypatch, read_tool):
    _, sessions, ids = studio
    target = selected(ids).scope[0]
    author = Author(studio, monkeypatch, scope=[target])
    author.action(
        kind="tool", tool="capabilities.discover",
        arguments={"names": [read_tool, "object.propose_edit"]},
    )
    query = {
        "object.read": target, "project.read": {"kind": "shot", "id": ids["shot"]},
        "project.browse": {"kind": "shot"},
    }
    tid = author.action(kind="tool", tool=read_tool, arguments=query[read_tool])
    with sessions.begin() as db:
        assert "shot:" + ids["shot"] in db.get(ProductionTask, tid).state[file_pins.READS]
        db.get(Shot, uuid.UUID(ids["shot"])).description = "另一人刚刚保存了动作"
    author.action(kind="tool", tool="object.propose_edit", arguments=rename(target))
    with sessions() as db:
        task = db.get(ProductionTask, tid)
        assert task.state["steps"][-1]["receipt"]["status"] == "failed"
        assert not task.state.get("review")
        assert db.get(Shot, uuid.UUID(ids["shot"])).title == "Test shot"


def test_repeat_approval_advances_only_the_selected_pin_and_read(studio, monkeypatch):
    _, sessions, ids = studio
    target = selected(ids).scope[0]
    with sessions() as db:
        original = pin(db, context(db, ids), "shot", db.scalar(select(Shot)))
    author = Author(
        studio, monkeypatch, scope=[target],
        history={"messages": [], "history_truncated": False, "project_files": [original]},
    )
    author.action(kind="tool", tool="capabilities.discover", arguments={
        "names": ["object.read", "object.propose_edit"],
    })
    tid = author.action(kind="tool", tool="object.read", arguments=target)
    author.action(kind="tool", tool="object.propose_edit", arguments=rename(target))
    with sessions() as db:
        t = db.get(ProductionTask, tid)
        review = {
            "review_id": uuid.UUID(t.state["review_id"]), "task_ids": [tid],
            "request_key": uuid.uuid4(),
            "expected_revision": db.get(ProductionRun, author.run_id).revision,
        }
    for _ in range(2):
        with sessions.begin() as db:
            command(db, ids, author.run_id, "approve_tool", **review)
    with sessions() as db, pytest.raises(Conflict):
        command(db, ids, author.run_id, "approve_tool", **{**review, "request_key": uuid.uuid4()})
    with sessions() as db:
        t = db.get(ProductionTask, tid)
        run = db.get(ProductionRun, author.run_id)
        row = db.scalar(select(Shot))
        current = pin(db, context(db, ids), "shot", row)
        assert run.context["project_files"] == [original]
        assert current != original and current["name"] == "海边的渡轮"
        assert file_pins.effective(run, t) == [current]
        assert t.state[file_pins.READS]["shot:" + ids["shot"]] == row.updated_at.isoformat()
        assert len(t.state["saved_resources"]) == 1
    author.action(kind="tool", tool="object.propose_edit", arguments=rename(target, "夜航渡轮"))
    with sessions() as db:
        t = db.get(ProductionTask, tid)
        assert t.status == "waiting_review", t.error
        assert t.state["review"]["review"]["result"]["before"]["fields"]["title"] == "海边的渡轮"


def test_version_change_outside_editable_fields_or_hidden_parent_blocks_approval(studio):
    _, sessions, ids = studio
    actor = selected(ids)
    with sessions() as db:
        ctx = context(db, ids)
        edit = invoke(db, ctx, actor, "object.propose_edit", rename(actor.scope[0]))
        assert edit.status == "review_required"
        db.commit()
    with sessions.begin() as db:
        db.scalar(select(Shot)).storyboard = {"duration_sec": 12}
    with sessions() as db, pytest.raises(Conflict):
        registry.apply_review(db, context(db, ids), actor, edit.review)
    with sessions.begin() as db:
        db.scalar(select(Shot)).status = "archived"
    with sessions() as db:
        ctx = context(db, ids)
        assert not invoke(db, ctx, actor, "object.read", actor.scope[0]).data["editable"]
        blocked = invoke(db, ctx, actor, "object.propose_edit", rename(actor.scope[0]))
        assert blocked.status == "failed"
    with sessions.begin() as db:
        db.scalar(select(Shot)).status = "draft"
        db.scalar(select(Scene)).script_anchor = "removed"
        db.scalar(select(Scene)).script_position = None
    with sessions() as db:
        assert invoke(db, context(db, ids), actor, "object.read", actor.scope[0]).status == "failed"
    with sessions.begin() as db:
        db.scalar(select(Scene)).script_anchor = None
        db.scalar(select(Script)).deleted_at = datetime.now(UTC)
    with sessions() as db:
        assert invoke(db, context(db, ids), actor, "object.read", actor.scope[0]).status == "failed"
        assert db.scalar(select(Shot)).title == "Test shot"


@pytest.mark.parametrize(("parent", "state"), [(Scene, "locked"), (Script, "archived")])
def test_parent_status_can_revoke_a_pending_shot_change(studio, parent, state):
    _, sessions, ids = studio
    actor = selected(ids)
    target = actor.scope[0]
    with sessions.begin() as db:
        ctx = context(db, ids)
        edit = invoke(db, ctx, actor, "object.propose_edit", rename(target))
        assert edit.status == "review_required"
    with sessions.begin() as db:
        db.scalar(select(parent)).status = state
    with sessions() as db:
        ctx = context(db, ids)
        assert not invoke(db, ctx, actor, "object.read", target).data["editable"]
        assert invoke(db, ctx, actor, "object.propose_edit", rename(target)).status == "failed"
        with pytest.raises(Locked):
            registry.apply_review(db, ctx, actor, edit.review)
        assert db.scalar(select(Shot)).title == "Test shot"


def test_reparenting_a_scene_invalidates_its_shot_approval(studio):
    _, sessions, ids = studio
    actor = selected(ids)
    with sessions.begin() as db:
        ctx = context(db, ids)
        edit = invoke(db, ctx, actor, "object.propose_edit", rename(actor.scope[0]))
        assert edit.status == "review_required"
    with sessions.begin() as db:
        scene = db.scalar(select(Scene))
        other = Script(project_id=scene.project_id, code="SCR-2", title="另一部剧本")
        db.add(other)
        db.flush()
        scene.script_id = other.id
    with sessions() as db, pytest.raises(Conflict):
        registry.apply_review(db, context(db, ids), actor, edit.review)
    with sessions() as db:
        assert db.scalar(select(Shot)).title == "Test shot"


def test_shot_read_reports_edit_permission_and_apply_protects_parents(studio):
    _, sessions, ids = studio
    actor = selected(ids)
    with sessions.begin() as db:
        ctx = context(db, ids)
        ctx.role = Role.writer
        assert not registry.execute(db, ctx, actor, "object.read", actor.scope[0])["editable"]
        ctx.role = Role.artist
        assert registry.execute(db, ctx, actor, "object.read", actor.scope[0])["editable"]
        edit = invoke(db, ctx, actor, "object.propose_edit", rename(actor.scope[0]))
        assert edit.status == "review_required"
    with sessions.begin() as db:
        registry.apply_review(db, context(db, ids), actor, edit.review)
        for parent in (Script, Scene):
            with sessions() as editor, pytest.raises(DBAPIError) as exc:
                editor.scalar(select(parent).with_for_update(nowait=True))
            assert exc.value.orig.sqlstate == "55P03"
    with sessions.begin() as db:
        assert db.scalar(select(Scene).with_for_update(nowait=True))
        assert db.scalar(select(Shot)).title == "海边的渡轮"


@pytest.mark.parametrize("linked", [True, False])
def test_selected_setting_respects_optional_novel(studio, linked):
    _, sessions, ids = studio
    with sessions.begin() as db:
        project = uuid.UUID(ids["project"])
        story = Novel(project_id=project, code="N-1", title="一座岛")
        db.add(story)
        db.flush()
        setting = Setting(
            project_id=project, novel_id=story.id if linked else None, category="世界观",
            name="潮声", content="只有白天。",
        )
        db.add(setting)
        db.flush()
        target = {"target_type": "setting", "target_id": str(setting.id)}
        actor = ToolContext(scope=[target])
        edit = invoke(db, context(db, ids), actor, "object.propose_edit", {
            **target, "summary": "修改岛上的昼夜",
            "ops": [{"op": "set_field", "field": "content", "value": "只有黑夜。"}],
        })
        assert edit.status == "review_required"
    with sessions.begin() as db:
        db.scalar(select(Novel)).status = "locked"
    with sessions.begin() as db:
        ctx = context(db, ids)
        assert invoke(db, ctx, actor, "object.read", target).data["editable"] is not linked
        if linked:
            with pytest.raises(Locked):
                registry.apply_review(db, ctx, actor, edit.review)
        else:
            registry.apply_review(db, ctx, actor, edit.review)
    with sessions() as db:
        assert db.scalar(select(Setting.content)) == ("只有白天。" if linked else "只有黑夜。")
