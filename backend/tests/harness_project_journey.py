"""An opt-in, connected local model exercise using only the synthetic test project."""

import asyncio
import secrets
import uuid

from sqlalchemy import func, select

from app.models.generation import GenerationJob
from app.models.harness import ProductionAttempt, ProductionTask
from app.models.narrative import Chapter, Novel, Scene, Script
from app.models.shot import Shot
from app.modules.harness.replay import replay_run
from app.modules.harness.temporal_worker import pump, workers, workflow_id


async def build_story(env, writer, settled):
    client, sessions, _, path, notes, send = writer
    runs = set()

    def count(model):
        with sessions() as db:
            return db.scalar(select(func.count()).select_from(model))

    async def advance(rid):
        assert await pump(env.client, sessions) == 1
        async with workers(env.client, sessions, enable_relay=False):
            reply = await settled(client, path, rid)
            if reply["context"]["production"]["status"] == "succeeded":
                handle = env.client.get_workflow_handle(workflow_id(uuid.UUID(rid)))
                assert await asyncio.wait_for(handle.result(), timeout=90) == "succeeded"
            return reply

    async def review(goal, tool, *, file=None):
        options = {"project_files": [file]} if file else {}
        rid = send(path, goal, **options)
        assert rid not in runs
        runs.add(rid)
        reply = await advance(rid)
        run = reply["context"]["production"]
        assert run["status"] == "needs_attention", (tool, run["status"], reply["progress"])
        assert len(run["reviews"]) == 1, (tool, reply["content"][:280], reply["progress"])
        proposal, = run["reviews"]
        assert proposal["tool"] == tool
        assert not count(GenerationJob)
        if file:
            with sessions() as db:
                operations = db.scalars(
                    select(ProductionAttempt.operation)
                    .join(ProductionTask, ProductionAttempt.task_id == ProductionTask.id)
                    .where(
                        ProductionTask.run_id == uuid.UUID(rid),
                        ProductionAttempt.operation["tool"].astext == "project.read",
                        ProductionAttempt.result["status"].astext == "succeeded",
                    )
                )
                assert any(op["arguments"]["id"] == file["id"] for op in operations)

        async def approve():
            assert send(path, "确认保存这一项。请简短告知保存结果。", production={
                "run_id": rid, "action": "approve_tool", "expected_revision": run["revision"],
                "review_id": proposal["review_id"], "task_ids": [proposal["task_id"]],
            }) == rid
            result = await advance(rid)
            assert result["context"]["production"]["status"] == "succeeded", result["progress"]
            assert result["content"].strip()
            history = await replay_run(uuid.UUID(rid), client=env.client)
            print("Replayed project step", tool, history["events"], flush=True)
            assert not count(GenerationJob)

        return proposal["arguments"], approve

    def pin(kind, row):
        return {
            "kind": kind, "id": str(row.id), "expected_updated_at": row.updated_at.isoformat()
        }

    idea, approve = await review(
        "请在本项目记住我的声音偏好，渡轮进港时响两声汽笛。先让我确认是否保存。",
        "memory.propose",
    )
    assert "汽笛" in idea["content"] and not client.get(notes).json()
    await approve()
    assert len(client.get(notes).json()) == 1

    book = "灯塔手记" + secrets.token_hex(2)
    colour = secrets.choice(("红色", "蓝色", "白色"))
    sentence = f"海边的{colour}灯塔亮起，最后一班渡轮驶入港口。"
    idea, approve = await review(
        f"在项目中新建小说《{book}》，第一章标题《归港》，正文原样保存“{sentence}”。"
        "只创建小说和第一章，先给我看保存提案。",
        "story.create_novel",
    )
    assert idea["title"] == book and idea["opening_text"] == sentence
    assert not count(Novel) and not count(Chapter)
    await approve()
    with sessions() as db:
        novel = db.scalars(select(Novel)).one()
        chapter = db.scalars(select(Chapter)).one()
        assert novel.title == book and chapter.novel_id == novel.id
        assert chapter.title == "归港" and chapter.content == sentence
        source = pin("chapter", chapter)

    before = count(Script)
    draft, approve = await review(
        "请先读我引用的章节正文，把它改编成一场短剧本，剧本标题为《码头夜色》。"
        "关联引用章节作为来源。场景的动作里保留灯塔的颜色和渡轮，并写入我保存的声音偏好。"
        "先给我看剧本保存提案。",
        "story.create_script", file=source,
    )
    assert draft.get("source_chapter_id") == source["id"] and len(draft["scenes"]) == 1
    assert draft["title"] == "码头夜色" and count(Script) == before
    actions = "".join(
        block["text"] for block in draft["scenes"][0]["blocks"] if block["block_type"] == "action"
    )
    assert all(word in actions for word in (colour[0], "灯塔", "渡轮", "汽笛")), actions
    assert "两" in actions or "2" in actions
    await approve()
    assert count(Script) == before + 1
    with sessions() as db:
        script = db.scalars(select(Script).where(
            Script.source_chapter_id == uuid.UUID(source["id"])
        )).one()
        scene = db.scalars(select(Scene).where(Scene.script_id == script.id)).one()
        assert all(word in scene.body for word in (colour[0], "灯塔", "渡轮", "汽笛"))
        assert "两" in scene.body or "2" in scene.body
        selected = pin("scene", scene)

    before = count(Shot)
    shots, approve = await review(
        "先读取我引用的剧本场次。给这个场次新建两个分镜。"
        "第一镜标题《灯塔亮起》，2 秒，保留灯塔颜色。"
        "第二镜标题《渡轮入港》，4 秒，保留汽笛声。先给我看新增分镜的提案。",
        "story.append_shots", file=selected,
    )
    assert shots["scene_id"] == selected["id"] and len(shots["shots"]) == 2
    assert count(Shot) == before
    first, second = shots["shots"]
    assert (first["duration_sec"], second["duration_sec"]) == (2, 4)
    assert colour[0] in first["description"] and "汽笛" in str(second)
    await approve()
    assert count(Shot) == before + 2
    with sessions() as db:
        pair = db.scalars(select(Shot).where(
            Shot.scene_id == uuid.UUID(selected["id"])
        ).order_by(Shot.ordinal)).all()
        assert [r.title for r in pair] == ["灯塔亮起", "渡轮入港"]
        assert [r.storyboard.get("duration_sec") for r in pair] == [2, 4]
        assert colour[0] in pair[0].description
        assert "汽笛" in (pair[1].description + str(pair[1].storyboard))
    assert len(client.get(notes).json()) == 1 and len(runs) == 4
    return colour


async def follow_up_cut(env, writer, settled, previous):
    """Use an independent chat turn and its own workflow. No approved generation budget."""
    from app.models.billing import CreditReservation
    from app.models.timeline import Timeline
    from app.modules.generation import jobs
    from app.modules.harness.assembly import CREATE, EXPORT

    client, sessions, _, path, _, send = writer
    rid = send(
        path, "请把刚才交付的两段视频全部按返回顺序剪到一条时间线「归港初剪」。"
        "我确认后再导出一条 9:16、720p、静音的 MP4 成片。不要重新生成。",
    )
    assert rid != previous["production"]["run_id"]
    key = uuid.UUID(rid)
    assert await pump(env.client, sessions) == 1
    async with workers(env.client, sessions, enable_relay=False):
        reply = await settled(client, path, rid)
        run = reply["context"]["production"]
        assert run["status"] == "needs_attention"
        assert run["outline"] == {"tools": [CREATE, EXPORT], "completed": 0}
        review, = run["reviews"]
        assert review["tool"] == CREATE
        args = review["arguments"]
        assert args["name"] == "归港初剪"
        assert [c["duration_ms"] for c in args["clips"]] == [2000, 4000]
        assembly = review["proposal"]["assembly"]
        assert [(s["id"], s["blob_hash"]) for s in assembly["sources"]] == [
            (s["id"], s["blob_hash"]) for s in previous["outputs"]
        ]
        assert assembly["render"] == {"aspect_ratio": "9:16", "height": 720, "mute": True}
        with sessions() as db:
            assert not db.scalar(select(Timeline.id))
            assert len(list(db.scalars(select(GenerationJob.id)))) == 2

    assert send(path, "确认这版剪辑和导出参数。", production={
        "run_id": rid, "action": "approve_tool", "expected_revision": run["revision"],
        "review_id": review["review_id"], "task_ids": [review["task_id"]],
    }) == rid

    def render():
        with sessions() as db:
            task = db.scalars(select(ProductionTask).where(ProductionTask.run_id == key)).one()
            assert task.status in {"running", "queued", "waiting_job"}, (task.status, task.error)
            if task.status != "waiting_job":
                return False
            job = db.scalars(select(GenerationJob).where(GenerationJob.provider == "local")).one()
            assert str(job.id) == task.state["waiting_job_id"]
            assert job.target_id == db.scalars(select(Timeline.id)).one()
            jobs.execute(db, job.id)
            return True

    assert await pump(env.client, sessions) == 1
    async with workers(env.client, sessions, enable_relay=False), asyncio.timeout(240):
        while not await asyncio.to_thread(render):
            await asyncio.sleep(0.5)
        await pump(env.client, sessions)
        result = await settled(client, path, rid)
        assert result["context"]["production"]["status"] == "succeeded"
        assert result["context"]["production"]["outline"]["completed"] == 2
        handle = env.client.get_workflow_handle(workflow_id(key))
        assert await asyncio.wait_for(handle.result(), timeout=90) == "succeeded"
        film, = result["context"]["outputs"]
        assert film["type"] == "video" and (film["width"], film["height"]) == (720, 1280)
        with sessions() as db:
            task = db.scalars(select(ProductionTask).where(ProductionTask.run_id == key)).one()
            check, = task.state["technical_checks"]
            assert check["status"] == "passed" and check["coverage"]["full_decode"]
            assert check["blob_hash"] == film["blob_hash"]
            assert abs(check["coverage"]["video_duration_ms"] - 6000) <= 125
            assert sorted(db.scalars(select(CreditReservation.settled_units))) == [250, 500]
            assert len(list(db.scalars(select(GenerationJob.id)))) == 3
        print("Replayed follow-up edit", (await replay_run(key, client=env.client))["events"])
