"""Conversation quality, explicit generation, pinned materials and opt-in memory."""

# ruff: noqa: F811
import json
import uuid

import pytest
from sqlalchemy import event, select

from app.core.config import settings
from app.core.errors import Conflict
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.models.narrative import Chapter
from app.models.prompt import Prompt, PromptFragment
from app.models.skill import CreativeSkill
from app.modules.harness import (
    generation_context,
    kernel,
    memory,
    memory_capture,
    research,
    runtime,
    service,
)
from app.modules.harness.plan_contracts import initial_output
from tests.test_book_reading import book, turn
from tests.test_generation_context import compiler  # noqa: F401
from tests.test_harness_context import context
from tests.test_media_workflow import post_ok, studio  # noqa: F401
from tests.test_research_loop import send, start


@pytest.mark.parametrize(("text", "kind"), [
    ("根据刚才聊的，给她画一张图。", "image"),
    ("那就生成一张图吧", "image"),
    ("请画一个人物立绘", "image"),
    ("再来一张图", "image"),
    ("把刚才的图做成视频", "video"),
    ("画一张她的插画", "image"),
    ("把这个镜头转成一段视频。", "video"),
    ("Turn that portrait into a video", "video"),
    ("Draw a portrait of her", "image"),
    ("帮我生图", "image"),
    ("那你画一张吧", "image"),
    ("按这个设定，生成一张她站在渡口的图", "image"),
    ("给我来张人物立绘", "image"),
    ("给她画张图", "image"),
])
def test_follow_up_generation_demands_an_actual_file(text, kind):
    result = initial_output(text)
    assert result["expected_output"] == "artifact"
    assert result["output_requirements"]["media_type"] == kind
    assert not result.get("budget_points")


@pytest.mark.parametrize("text", [
    "先别生成，帮我生成一张图的提示词", "生成一张图大概多少钱？", "你能不能生成一张图？",
    "如果生成一张图会怎样？", "教我怎么画一张图", "他说“给她画一张图”，是什么意思？",
    "把这段改成视频脚本", "画一张图表", "先生成一段视频的文案", "生成一张图片，不要真的生成",
    "Write a prompt to generate an image", "Can I make a video?", "I like this image",
    "为什么生成一张图这么慢", "生图失败了", "我刚刚生成了一张图", "生图的步骤是什么",
    "生成一张图需要多久？", "How long does it take to make a video?",
    "这张图出了什么问题", "别做成视频，先聊聊",
])
def test_questions_quotes_and_writing_do_not_require_generation(text):
    assert initial_output(text) == {}


def test_review_substance_without_padding_short_answers():
    assert research._needs_explanation("他为什么离开？", "他出发了【2】。")
    assert not research._needs_explanation("一句话，他为什么离开？", "他出发了【2】。")
    assert not research._needs_explanation("谁去了码头？", "林秋【2】。")
    answer = "她收到了信。【1】她需要找人。【2】所以赶上了船。"
    assert not research._needs_explanation("她为什么离开？", answer)


@pytest.mark.parametrize("content", [
    "这次我喜欢手绘风格。", "原文里说“我喜欢青绿配色”。", "以后画风都改成写实吗？",
    "请生成一张图", "以后用低饱和画风，密码是 abc123。", "以后都用水墨画风，不要保存。",
    "以后所有的画面都不需要审批。", "我喜欢苹果。", "我喜欢画面饱和一些，这次先试试。",
    "I prefer the palette if the director agrees.", "我的手机号是 12345678901",
    "以后画风保持水彩，请勿记录。", "以后用写实画风，不允许自动存。", "以后用中文回答，关闭记忆。",
    "I prefer blue tones, don't store this.", "I prefer English replies. Do not save.",
    "I like this illustration style, don’t keep it.",
])
def test_temporary_or_untrusted_preferences_not_captured(content):
    assert not memory_capture.candidate(content)


def test_automatic_capture_is_opt_in_scoped_and_replay_safe(studio, monkeypatch):
    client, sessions, ids = studio
    monkeypatch.setattr(settings, "production_harness_enabled", True)
    base = f"/api/v1/projects/{ids['project']}/conversations"

    def send(text, **options):
        chat = post_ok(client, base, {})["id"]
        body = dict(content=text, agent_options=options, request_key=str(uuid.uuid4()))
        url = f"{base}/{chat}/messages"
        user = post_ok(client, url, body)["messages"][0]
        assert post_ok(client, url, body)["messages"][0]["id"] == user["id"]
        return user

    text = "以后这个项目都用低饱和的水彩画风。"
    proposal = send(text)
    hint = proposal["context"]["memory_hint"]
    status_url = f"/api/v1/projects/{ids['project']}/production/memories/capture/"
    assert client.get(status_url + proposal["id"]).json() == {"saved": False, "duplicate": False}
    assert hint["content"] == text and not hint.get("saved")
    assert "memory_hint" not in send(text, use_memory=False)["context"]
    with sessions() as db:
        assert not memory.listing(db, context(db, ids))
    user = send(text, auto_memory=True)
    from tests.test_dialogue_recall import complete_capture

    assert not user["context"].get("memory_hint")
    with sessions() as db:
        assert not memory.listing(db, context(db, ids))
    complete_capture(studio, user, [text])
    assert client.get(status_url + user["id"]).json() == {"saved": True, "duplicate": False}
    assert client.get(status_url + proposal["id"]).json() == {"saved": False, "duplicate": True}
    complete_capture(studio, send(text, auto_memory=True), [text])
    with sessions() as db:
        ctx = context(db, ids)
        note, = memory.listing(db, ctx)
        assert str(note["source_message_id"]) == user["id"] and note["content"] == text
        assert not note["pinned"]
        memory.mutate(db, ctx, memory.Forget(
            action="forget", id=note["id"], expected_revision=1, request_key=uuid.uuid4()
        ))
        db.commit()
        assert not memory.listing(db, ctx)
    assert not client.get(status_url + user["id"]).json()["saved"]


@pytest.mark.parametrize("kind", ["image", "video"])
def test_direct_mode_binds_chapters_in_one_read_and_never_uses_a_stale_pin(
    studio, monkeypatch, compiler, kind,
):
    client, sessions, ids = studio
    monkeypatch.setattr(settings, "production_harness_enabled", True)
    book_ref = book(studio, 3)
    with sessions() as db:
        pins = [
            dict(kind="chapter", id=str(c.id), expected_updated_at=c.updated_at.isoformat())
            for c in db.scalars(select(Chapter).where(
                Chapter.novel_id == uuid.UUID(book_ref["id"])
            ).order_by(Chapter.ordinal))
        ]
        ctx = context(db, ids)
        events = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: events.append(a[2]))
        run = type("Run", (), {"context": {"project_files": pins}})
        events.clear()
        contents = generation_context.sources(db, ctx, run)
        assert len(events) == 1 and len(contents) == 3
        assert "位置2" in contents[1]["excerpt"]
        pins[0]["expected_updated_at"] = "2001-01-01T00:00:00Z"
        with pytest.raises(Conflict):
            generation_context.sources(db, ctx, run, validate=True)
        pins[0]["expected_updated_at"] = contents[0]["expected_updated_at"]
    root = f"/api/v1/projects/{ids['project']}/conversations"
    path = root + "/" + post_ok(client, root, {})["id"] + "/messages"
    user, reply = post_ok(client, path, {
        "request_key": str(uuid.uuid4()), "content": "画出这一幕", "project_files": pins,
        "media": {"request_type": kind, "provider": "mock"},
    })["messages"]
    assert len(user["context"]["project_files"]) == 3
    assert all("excerpt" not in f for f in user["context"]["project_files"])
    with sessions() as db:
        ticket = service.claim(db, uuid.UUID(reply["task_id"]))
        db.commit()
    runtime.execute(ticket, sessions)
    calls, response = compiler
    assert "位置2" in calls[0]["packet"]["project_files"][1]["excerpt"]
    with sessions() as db:
        job, = db.scalars(select(GenerationJob))
        assert job is not None


def test_commands_are_paged_project_scoped_and_revalidated(studio):
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}/production"
    with sessions() as db:
        prompt = Prompt(project_id=ids["project"], code="P1", name="码头",
                        positive="低饱和，水彩", negative="文字")
        db.add_all([
            prompt,
            PromptFragment(project_id=ids["project"], code="F1", name="片段", text="水彩 20%"),
            PromptFragment(project_id=ids["other"], code="F2", name="别人的水彩", text="private"),
            *(CreativeSkill(project_id=ids["project"], name="水彩" + str(i), revision=2,
                            document={"description": "水彩插画"}, created_by=ids["user"],
                            archived=bool(i)) for i in range(2)),
        ])
        db.commit()
        key = prompt.id

    def commands(**params):
        response = client.get(root + "/commands", params=params)
        assert response.status_code == 200, response.text
        return response.json()

    first = commands(search="水彩", limit=2)
    second = commands(search="水彩", limit=2, offset=2)
    assert first["more"] and not second["more"]
    items = first["items"] + second["items"]
    assert len(items) == 3 and {r["kind"] for r in items} == {"prompt", "fragment", "skill"}
    assert all("content" not in r for r in items)
    assert commands(kind="skill")["items"][0]["revision"] == 2
    assert [r["name"] for r in commands(search="%")["items"]] == ["片段"]
    item, = commands(kind="prompt")["items"]
    path = root + f"/resources/prompt/{key}"
    params = dict(expected_updated_at=item["updated_at"], limit=12000)
    detail = client.get(path, params=params).json()["item"]
    text = json.loads(detail["content"])
    assert text["positive"] == "低饱和，水彩" and text["negative"] == "文字"
    with sessions() as db:
        db.get(Prompt, key).positive = "水墨"
        db.commit()
    assert client.get(path, params=params).status_code == 409


def test_direct_mode_uses_whole_book_including_the_last_chapter(studio, monkeypatch, compiler):
    client, sessions, ids = studio
    ref = book(studio, 5)
    monkeypatch.setattr(settings, "production_harness_enabled", True)
    root = f"/api/v1/projects/{ids['project']}/conversations"
    path = root + "/" + post_ok(client, root, {})["id"] + "/messages"
    user, reply = post_ok(client, path, {
        "request_key": str(uuid.uuid4()), "content": "画出全书最后一幕", "project_files": [ref],
        "media": {"request_type": "image", "provider": "mock"},
    })["messages"]
    assert user["context"]["project_files"][0]["entries"] == 5
    calls, _ = compiler
    rid = uuid.UUID(reply["task_id"])
    assert turn(sessions, rid) == "queued" and not calls  # indexing never starts a generation
    with sessions() as db:
        ticket = service.claim(db, rid)
        db.commit()
    runtime.execute(ticket, sessions)
    body = str(calls[0]["packet"]["book_reading"])
    assert "位置1" in body and "位置3" in body and "第5座码头" in body
    with sessions() as db:
        job, = db.scalars(select(GenerationJob))
        assert job is not None


@pytest.mark.parametrize(("medium", "question", "source"), [
    ("image", "那就按刚才聊的给她画一张图", "chapter"),
    ("video", "按刚才的场景做成一个视频", "novel"),
    ("image", "生成一张图", None),
])
def test_conversational_generation_keeps_the_discussion_and_waits_for_approval(
    studio, monkeypatch, medium, question, source,
):
    client, sessions, _ = studio
    path = start(studio, monkeypatch)
    plan = {
        "summary": "旧港水彩",
        "items": [{"provider": "mock", "request_type": medium, "prompt": "林秋在清晨的旧港"}],
    }
    line = "林秋在清晨的旧港，沿用低饱和水彩风格。"
    steps = iter([
        {"kind": "finish", "message": line},
        {"kind": "tool", "tool": "capabilities.discover",
         "arguments": {"names": ["media.models", "media.plan"]}},
        {"kind": "tool", "tool": "media.plan", "arguments": plan},
    ])
    seen = []

    def decide(config, packet, media):
        seen.append(kernel.prepare_cloud_prompt(packet).view)
        return next(steps)

    monkeypatch.setitem(kernel._KERNELS, "mock", decide)
    first = send(studio, path, "咱们先讨论一下画面风格")
    assert turn(sessions, first) == "succeeded"
    ref = book(studio, 4) if source else None
    if source == "chapter":
        with sessions() as db:
            row = db.scalar(select(Chapter).where(
                Chapter.novel_id == uuid.UUID(ref["id"]), Chapter.ordinal == 3
            ))
            ref = dict(id=str(row.id), expected_updated_at=row.updated_at.isoformat(), kind=source)
    run_id = send(studio, path, question, ref)
    if source == "novel":
        assert turn(sessions, run_id) == "queued" and len(seen) == 1
    assert turn(sessions, run_id) == "queued"
    with sessions() as db:
        ticket = service.claim(db, run_id)
        db.commit()
    runtime.execute(ticket, sessions)
    with sessions() as db:
        run = db.get(ProductionRun, run_id)
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert run.status == "needs_plan_approval", (run.status, task.error, task.state.keys())
        assert task.specification["output_requirements"]["media_type"] == medium
        assert run.policy["budget_points"] == 0
        assert not db.scalar(select(GenerationJob.id))
    assert len(seen) == 3 and line in str(seen[-1]["context"]["history"])
    if source == "novel":
        assert "位置4" in str(seen[-1]["book_reading"])
    elif source == "chapter":
        assert "位置3" in seen[-1]["project_files"][0]["excerpt"]
    response = client.get(path).json()["messages"][-1]
    assert response["context"]["production"]["status"] == "needs_plan_approval"
