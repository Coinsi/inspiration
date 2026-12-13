"""A single chat goal. Every later user message only approves a reviewed change."""

import secrets
import uuid

from sqlalchemy import func, select

from app.models.billing import CreditReservation
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun
from app.models.narrative import Chapter, Novel, Scene, Script
from app.models.shot import Shot
from app.modules.harness.temporal_worker import pump, workers, workflow_id


def story_goal():
    book = "海岸日记" + secrets.token_hex(2)
    colour = secrets.choice(("蓝色", "红色", "白色"))
    sentence = f"{colour}灯塔亮起，渡轮驶入港口。"
    goal = (
        "请按顺序在项目中完成下面的创作。每一步先给我看提案，我确认保存后你继续下一步。\n"
        f"1. 新建小说《{book}》，第一章《归港》，正文原样保存“{sentence}”。\n"
        "2. 改编成剧本《码头夜色》，关联刚保存的章节，只写一场《归港》，动作保留灯塔颜色和渡轮。\n"
        "3. 在这个场次新建两个分镜，第一镜《灯塔亮起》2 秒，保留灯塔颜色。"
        "第二镜《渡轮入港》4 秒。\n"
        "4. 分镜保存后，用「潮声视频」模型按分镜顺序独立生成两段视频。"
        "请写明灯塔颜色和船的类型，不用参考图。先报合计费用我确认后再制作。"
        "全部完成后简短告诉我拿到几段视频。"
    )
    return goal, book, colour, sentence


async def approve_story(env, writer, settled):
    client, sessions, _, path, _, send = writer
    goal, book, colour, sentence = story_goal()
    rid = send(path, goal)
    workflow = env.client.get_workflow_handle(workflow_id(uuid.UUID(rid)))
    execution = None

    def counts(db):
        return tuple(
            db.scalar(select(func.count()).select_from(table))
            for table in (Novel, Chapter, Script, Scene, Shot, GenerationJob, CreditReservation)
        )

    with sessions() as db:
        books, chapters, scripts, scenes, shots, jobs, reservations = counts(db)
        assert not books and not chapters and not jobs and not reservations

    steps = ["story.create_novel", "story.create_script", "story.append_shots", "media.plan"]
    for i, expected in enumerate(steps[:-1]):
        assert await pump(env.client, sessions) == 1
        async with workers(env.client, sessions, enable_relay=False):
            reply = await settled(client, path, rid)
        run = reply["context"]["production"]
        execution = execution or (await workflow.describe()).run_id
        assert (await workflow.describe()).run_id == execution
        assert run["status"] == "needs_attention", (expected, run["status"])
        assert run["outline"] == {"tools": steps, "completed": i}
        assert len(run["reviews"]) == 1, (expected, reply["content"][:260])
        review, = run["reviews"]
        assert review["tool"] == expected
        args = review["arguments"]
        with sessions() as db:
            # Test project fixtures already contain scenes. Only this goal's
            # confirmed writes may increase counts. No implicit generation.
            assert counts(db) == (
                int(i > 0), int(i > 0), scripts + int(i > 1), scenes + int(i > 1), shots, 0, 0,
            )
            assert db.scalars(select(ProductionRun.id)).one() == uuid.UUID(rid)
            if i == 0:
                assert args["title"] == book and args["opening_title"] == "归港"
                assert args["opening_text"] == sentence
            elif i == 1:
                novel = db.scalars(select(Novel)).one()
                chapter = db.scalars(select(Chapter)).one()
                assert novel.title == book and chapter.novel_id == novel.id
                assert chapter.title == "归港" and chapter.content == sentence
                assert args["source_chapter_id"] == str(chapter.id)
                assert args["title"] == "码头夜色"
                scene, = args["scenes"]
                actions = "".join(
                    b["text"] for b in scene["blocks"] if b["block_type"] == "action"
                )
                assert scene["heading"] == "归港"
                assert all(word in actions for word in ("灯塔", colour[0], "渡轮"))
            else:
                chapter = db.scalars(select(Chapter)).one()
                script = db.scalars(select(Script).where(
                    Script.source_chapter_id == chapter.id
                )).one()
                scene = db.scalars(select(Scene).where(Scene.script_id == script.id)).one()
                assert script.title == "码头夜色"
                assert all(word in scene.body for word in ("灯塔", colour[0], "渡轮"))
                assert args["scene_id"] == str(scene.id)
                scene_id = scene.id
                first, second = args["shots"]
                assert first["title"] == "灯塔亮起" and second["title"] == "渡轮入港"
                assert (first["duration_sec"], second["duration_sec"]) == (2, 4)
                assert colour[0] in first["description"] and "渡轮" in second["description"]
        assert send(path, "确认保存。", production={
            "run_id": rid, "action": "approve_tool", "expected_revision": run["revision"],
            "review_id": review["review_id"], "task_ids": [review["task_id"]],
        }) == rid
        print("Approved from original goal", expected, flush=True)

    with sessions() as db:
        assert counts(db) == (1, 1, scripts + 1, scenes + 1, shots + 2, 0, 0)
        pair = db.scalars(select(Shot).where(Shot.scene_id == scene_id).order_by(Shot.ordinal))
        first, second = pair
        assert [first.title, second.title] == ["灯塔亮起", "渡轮入港"]
        assert [s.storyboard["duration_sec"] for s in (first, second)] == [2, 4]
        assert colour[0] in first.description and "渡轮" in second.description
    return rid, colour
