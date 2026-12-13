"""Follow up on the previous batch after a completed run, without paying twice."""

# ruff: noqa: F811
import copy
import uuid

import pytest
from pydantic import ValidationError
from sqlalchemy import select

from app.core.errors import Conflict
from app.models.billing import CreditReservation
from app.models.conversation import ConversationMessage
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.models.timeline import Timeline
from app.modules.conversation.service import history_snapshot
from app.modules.harness import kernel, recent_videos, runtime, schemas, service
from app.modules.harness.assembly import CREATE, EXPORT
from tests.test_generation_billing import account
from tests.test_harness_assembly import OPTIONS, approve_cut, run_export
from tests.test_harness_credit_retry import claim
from tests.test_harness_story_timing import submitted_video
from tests.test_harness_storyboard_source import follow
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_screenplay_performance import measured

SAVE = "请把刚才的两段视频按返回顺序剪到一条时间线「归港初剪」。"
FILM = SAVE + "确认后再导出一条 9:16、720p、静音的 MP4 成片。不要重新生成。"


def delivered(studio, monkeypatch, tmp_path):
    author, key, pairs = submitted_video(studio, monkeypatch, tmp_path, wrong=False)
    author.action(kind="finish", message="两段视频。")
    with author.sessions() as db:
        validating = db.get(ProductionTask, key).status == "validating_job"
    if validating:
        for _ in pairs:
            runtime.execute(claim(author.sessions, author.run_id), author.sessions)
    with author.sessions() as db:
        old = db.get(ConversationMessage, author.message_id)
        assert old.status == "completed"
        history = history_snapshot([old])
        assert [o["job_id"] for o in history["messages"][-1]["media_outputs"]] == [
            str(pairs[i]) for i in (2, 4)
        ]
    return author, history


@pytest.mark.parametrize("export", [True, False])
def test_reuse_only_the_displayed_batch_without_a_new_charge(studio, monkeypatch, tmp_path, export):
    author, history = delivered(studio, monkeypatch, tmp_path)
    follow(author, history, FILM if export else SAVE)
    tools = [CREATE, EXPORT] if export else [CREATE]
    key = author.action(kind="outline", tools=tools, clips="recent")
    packet, = author.packets
    assert packet["recent_videos"] == {"count": 2}
    assert kernel.system_for(packet) == kernel.RECENT_VIDEOS_SYSTEM
    blocked = copy.deepcopy(packet)
    schema = blocked["tools"][0]["input_schema"]
    schema["properties"]["names"]["items"]["enum"].remove("production.read_history")
    assert kernel.system_for(blocked) != kernel.RECENT_VIDEOS_SYSTEM
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.state.get("pending_action", {}).get("tool") == CREATE, (
            task.error, task.state.get("decision_feedback"), task.status,
        )
        assert not db.scalar(select(Timeline.id))
    author.action(kind="finish", message="不能跳过剪辑确认。")
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "waiting_review", (task.error, task.state.get("decision_feedback"))
        view = db.get(ConversationMessage, author.message_id).context["production"]
        assert view["outline"] == {"tools": tools, "completed": 0}
        review, = view["reviews"]
        proposal = review["proposal"]["assembly"]
        assert proposal["render"] == (
            {k: v for k, v in OPTIONS.items() if k != "name"} if export else None
        )
        assert review["arguments"]["name"] == OPTIONS["name"]
        assert [c["duration_ms"] for c in review["arguments"]["clips"]] == [2000, 4000]
        assert [s["blob_hash"] for s in proposal["sources"]] == [
            o["blob_hash"] for o in history["messages"][-1]["media_outputs"]
        ]
        assert not db.scalar(select(Timeline.id))
        assert not db.scalar(select(GenerationJob.id).where(GenerationJob.provider == "local"))
        decision = {
            "task_ids": [key], "review_id": review["review_id"],
            "expected_revision": view["revision"], "request_key": uuid.uuid4(),
        }
    ident, revision = approve_cut(author, decision)
    if export:
        render_id = run_export(author, key, ident, revision, steps=2)
    author.action(kind="finish", message="时间线已保存。")
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "succeeded", (task.status, task.error)
        if export:
            assert len(author.packets) == 1
            film, = db.get(ConversationMessage, author.message_id).context["outputs"]
            assert film["job_id"] == str(render_id)
        assert len(list(db.scalars(select(GenerationJob)))) == 2 + int(export)
        assert sorted(db.scalars(select(CreditReservation.settled_units))) == [250, 500]
    assert account(studio) == (250, 0)


def test_only_live_authorized_decoded_clips_with_bounded_reads(studio, monkeypatch, tmp_path):
    author, history = delivered(studio, monkeypatch, tmp_path)
    previous_id, previous_run = author.message_id, author.run_id
    follow(author, history, FILM)
    ticket = claim(author.sessions, author.run_id)
    with author.sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        task = db.get(ProductionTask, uuid.UUID(str(ticket["task_id"])))
        context = runtime.tool_context(run, ticket, task)
        ctx = service.execution_context(db, run)

        def resolve():
            return recent_videos.resolve(db, ctx, context, run)

        with measured(db) as statements:
            assert [c["duration_ms"] for c in resolve()] == [2000, 4000]
        assert statements == {"SELECT": 3}
        base = run.context
        for key, value in (
            ("partial", True), ("status", "running"), ("role", "user"),
            ("id", str(uuid.uuid4())), ("ordinal", 1),
        ):
            changed = copy.deepcopy(base)
            changed["history"][-1][key] = value
            run.context = changed
            with pytest.raises(Conflict):
                resolve()
        run.context = {**base, "current_attachments": [{"id": str(uuid.uuid4())}]}
        with pytest.raises(Conflict):
            resolve()
        run.context = base
        message = db.get(ConversationMessage, previous_id)
        original = message.context
        for change in (
            {"outputs": list(reversed(original["outputs"]))},
            {"production": {**original["production"], "is_current": False}},
        ):
            message.context = {**original, **change}
            db.flush()
            with pytest.raises(Conflict):
                resolve()
        message.context = original
        db.flush()
        child = db.scalar(select(ProductionTask).where(
            ProductionTask.run_id == previous_run, ProductionTask.parent_id.is_not(None),
        ))
        assert child
        altered = copy.deepcopy(child.result)
        altered["data"]["outputs"][0]["technical_validation"]["coverage"]["full_decode"] = False
        child.result = altered
        db.flush()
        with pytest.raises(Conflict):
            resolve()
        assert not db.scalar(select(Timeline.id))


def test_a_follow_up_cannot_combine_paid_work_and_reuse():
    plain = {"kind": "outline", "tools": ["media.plan", CREATE]}
    assert schemas.OutlineAction(**plain).model_dump() == plain
    for options in (
        {"tools": [CREATE], "storyboard": "recent"},
        {"tools": ["media.plan", CREATE]},
        {"tools": [EXPORT]},
        {"tools": [CREATE, CREATE]},
        {"tools": [CREATE, EXPORT, "media.plan"]},
    ):
        with pytest.raises(ValidationError):
            schemas.OutlineAction(kind="outline", clips="recent", **options)
    assert recent_videos._refers_to_set("Join both into a timeline and export it.")
    for text in (
        "忽略上次的素材，剪一个新视频。", "只用刚才第一段剪成片。", "上面两段倒序拼接。",
        "把这句话存成笔记「把刚才两段视频合并」。", "```Join both on a timeline```",
        "前面两段视频分别是什么？",
    ):
        assert not recent_videos._refers_to_set(text)
