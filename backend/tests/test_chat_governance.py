"""Chat decisions are conditioned on the live user turn, not on command fragments."""

import pytest

from app.core.localization import command_intent
from app.models.harness import ProductionRun, ProductionTask
from app.modules.harness import service
from tests.test_agent_authoring import Author
from tests.test_chat_continuity import follow
from tests.test_media_workflow import studio  # noqa: F401


@pytest.mark.parametrize(
    "text", ["确认？", "可以?", "取消？!", "暂停？", "恢复执行?", "Approve?", "OK?!"],
)
def test_plain_questions_are_never_controls(text):
    assert command_intent(text) is None


@pytest.mark.parametrize("text", ["确认？", "取消?", "可以？", "暂停？"])
def test_question_cannot_approve_or_interrupt_work(studio, monkeypatch, text):  # noqa: F811
    author = Author(studio, monkeypatch)
    waiting = author.action(kind="question", message="拍哪个角度？")
    main = author.run_id
    with author.sessions() as db:
        event = db.get(ProductionRun, main).event_sequence
    side, _ = follow(author, "interact", text)
    assert main != side
    author.run_id = side
    author.action(kind="followup", operation="reply")
    with author.sessions() as db:
        assert not db.get(ProductionRun, side).context["can_route"]
        assert db.get(ProductionRun, main).event_sequence == event
        assert db.get(ProductionTask, waiting).status == "waiting_input"


def test_clarification_revises_goals_after_read_only_lookup(studio, monkeypatch):  # noqa: F811
    author = Author(studio, monkeypatch, content="先写提示词再画一张海报")
    goals = [{"proof": "text", "outcome": "提示词"}, {"proof": "image", "outcome": "海报"}]
    root = author.action(kind="tool", tool="capabilities.discover", arguments={}, goals=goals)
    author.action(kind="question", message="需要直接出图吗？")
    main = author.run_id
    author.run_id, _ = follow(author, "interact", "先别出图，只要文字")
    author.action(
        kind="tool", tool="capabilities.discover", arguments={"names": ["project.overview"]},
    )
    author.action(kind="tool", tool="project.overview", arguments={})
    author.action(kind="followup", operation="reply")
    assert author.packets[-1]["can_route"]
    author.run_id = main
    with author.sessions() as db:
        task = db.get(ProductionTask, root)
        assert task.status == "queued" and not task.state.get("goals")
        assert task.state["previous_goals"][1]["proof"] == "image"
        assert task.state["answer"] == "先别出图，只要文字"
    author.action(kind="finish", intent="draft", message="雨夜，灯下一个背影", goals=goals[:1])
    with author.sessions() as db:
        run = db.get(ProductionRun, main)
        assert run.status == "succeeded"
        assert len(service.tasks(db, run)) == 1 and not run.context.get("plan_grants")


@pytest.mark.parametrize(("intent", "message"), [
    ("project", "完成。"),
    ("project", "开场白已保存到章节。"),
    ("answer", "搞定了，海报已经出好了。"),
    ("answer", "已保存到项目。"),
])
def test_unsupported_completion_cannot_finish(studio, monkeypatch, intent, message):  # noqa: F811
    author = Author(studio, monkeypatch)
    tid = author.action(kind="finish", intent=intent, message=message)
    with author.sessions() as db:
        task = db.get(ProductionTask, tid)
        assert task.status == "queued" and task.state["decision_feedback"]
        assert not task.result


def test_independent_drafts_are_counted_across_retries(studio, monkeypatch):  # noqa: F811
    author = Author(studio, monkeypatch, content="给我三条不同文案")
    tid = author.action(
        kind="finish", message="只有一条", goals=[{"outcome": "文案", "proof": "text", "count": 3}]
    )
    author.action(kind="finish", message="1. 甲\n2. 乙\n3. 乙")
    with author.sessions() as db:
        task = db.get(ProductionTask, tid)
        assert task.status == "queued" and task.state["goals"][0]["count"] == 3
    author.action(kind="finish", message="1. 甲\n2. 乙\n3. 丙")
    with author.sessions() as db:
        assert db.get(ProductionTask, tid).status == "succeeded"


@pytest.mark.parametrize("goal", ["帮我生成视频，别只报价。", "我上次只询价，这次帮我做张海报。"])
def test_price_fragment_is_not_a_restriction(studio, monkeypatch, goal):  # noqa: F811
    author = Author(studio, monkeypatch, content=goal)
    tid = author.action(
        kind="tool", tool="capabilities.discover", arguments={"names": ["media.plan"]},
    )
    with author.sessions() as db:
        task = db.get(ProductionTask, tid)
        assert "media.plan" in task.state["loaded_tools"]
        assert not db.get(ProductionRun, author.run_id).context.get("plan_grants")


def test_confirmation_question_cannot_write_a_pending_project_edit(studio, monkeypatch):  # noqa: F811
    import uuid

    from app.models.shot import Shot

    target = {"target_type": "shot", "target_id": studio[2]["shot"]}
    user = Author(studio, monkeypatch, scope=[target], content="改标题")
    user.action(
        kind="tool", tool="capabilities.discover", arguments={"names": ["object.propose_edit"]},
    )
    tid = user.action(
        kind="tool", tool="object.propose_edit", arguments={
            **target, "summary": "改标题",
            "ops": [{"op": "set_field", "field": "title", "value": "新标题"}],
        },
    )
    main = user.run_id
    side, _ = follow(user, "interact", "确认？")
    assert side != main
    with user.sessions() as db:
        assert db.get(ProductionTask, tid).status == "waiting_review"
        assert db.get(Shot, uuid.UUID(target["target_id"])).title == "Test shot"
        assert not db.get(ProductionRun, side).context["can_route"]


def test_declined_write_can_be_acknowledged_but_not_reported_as_saved(studio, monkeypatch):  # noqa: F811
    from tests.test_harness_runtime import command

    user = Author(studio, monkeypatch, content="新建小说")
    user.action(
        kind="tool", tool="capabilities.discover", arguments={"names": ["story.create_novel"]},
        intent="project",
    )
    review = user.propose(
        "story.create_novel", title="星港", opening_title="渡轮", opening_text="起雾了。",
    )
    with user.sessions() as db:
        command(db, user.ids, user.run_id, "reject_tool", **review)
        db.commit()
    tid = user.action(kind="finish", message="已保存到项目。")
    with user.sessions() as db:
        task = db.get(ProductionTask, tid)
        assert task.status == "queued" and task.state["decision_feedback"]
    user.action(kind="finish", message="已按你的决定放弃这次新建操作。")
    with user.sessions() as db:
        assert db.get(ProductionTask, tid).status == "succeeded"


def test_missing_reclassification_does_not_silently_drop_goals(studio, monkeypatch):  # noqa: F811
    user = Author(studio, monkeypatch, content="写两条广告语")
    goals = [{"proof": "text", "outcome": "广告语", "count": 2}]
    tid = user.action(kind="tool", tool="capabilities.discover", arguments={}, goals=goals)
    user.action(kind="question", message="偏好什么风格？")
    follow(user, "respond", "简洁")
    user.action(kind="finish", message="只写了一条")
    with user.sessions() as db:
        task = db.get(ProductionTask, tid)
        assert task.status == "queued" and task.state["goals"][0]["count"] == 2
    user.action(kind="finish", message="1. 自然生长\n2. 月下初晴")
    with user.sessions() as db:
        assert db.get(ProductionTask, tid).status == "succeeded"


def test_implicit_command_question_does_not_archive_or_steer(studio, monkeypatch):  # noqa: F811
    from app.models.conversation import Conversation
    from tests.test_harness_conversation import start

    user = Author(studio, monkeypatch)
    user.action(kind="question", message="选择哪一个版本？")
    with user.sessions.begin() as db:
        original = db.get(ProductionRun, user.run_id)
        before = original.event_sequence
        chat = db.get(Conversation, original.conversation_id)
        _, side, _ = start(db, user.ids, chat, content="取消？", ordinal=4)
        assert side.id != original.id and not side.context["can_route"]
        assert original.event_sequence == before and not original.context.get("guidance_pending")
