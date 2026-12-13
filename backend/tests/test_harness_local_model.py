"""Opt in to real CPU inference against a local GGUF, without a configured provider."""
# ruff: noqa: F811

import asyncio
import os
import secrets
import time
import uuid
from datetime import timedelta

import pytest
from sqlalchemy import select
from temporalio.testing import WorkflowEnvironment

from app.core.config import settings
from app.models.harness import ProductionAttempt
from app.models.narrative import Script
from app.modules.harness.replay import replay_run
from app.modules.harness.temporal_worker import pump, workers, workflow_id
from tests.test_harness_conversation import api_conversation
from tests.test_media_workflow import post_ok, studio  # noqa: F401
from tests.test_model_channels import add, setup

pytestmark = pytest.mark.skipif(
    not all(os.getenv(k) for k in ("HARNESS_LLAMA_SERVER", "HARNESS_GGUF", "TEMPORAL_TEST_CLI")),
    reason="Requires a local llama-server, GGUF and Temporal CLI",
)


@pytest.fixture
def local_writer(tmp_path, monkeypatch):
    from tests.harness_local_writer import start_writer

    with start_writer(tmp_path, monkeypatch) as writer:
        yield writer


async def settled(client, path, rid):
    last = None
    async with asyncio.timeout(900):
        while True:
            reply = (await asyncio.to_thread(client.get, path)).json()["messages"][-1]
            run = reply["context"]["production"]
            assert run["run_id"] == rid
            stamp = run["status"], run["event_sequence"]
            if stamp != last:
                print("Chat", stamp, [(t.get("tool"), t["status"]) for t in reply["progress"]],
                      flush=True)
                last = stamp
            if run["status"] not in {"running", "queued"}:
                print("Turn", reply["content"][:280], flush=True)
                return reply
            await asyncio.sleep(2)


@pytest.fixture
def writer(studio, local_writer, monkeypatch):
    from app.modules.harness import kernel, research

    infer = kernel.cloud

    def observed(config, packet, media):
        selected = kernel.system_for(packet, media)
        group = "RESEARCH_SYSTEM" if selected is research.SYSTEM else next(
            k for k, v in vars(kernel).items() if k.endswith("SYSTEM") and v is selected
        )
        print("Contract", group, [tool["name"] for tool in packet.get("tools", [])], flush=True)
        decision = infer(config, packet, media)
        action = decision.action
        keys = {"kind", "tool", "arguments", "name", "function", "type", "message", "artifacts"}
        print("Action", type(action).__name__,
              sorted(keys.intersection(action)) if isinstance(action, dict) else [], flush=True)
        if isinstance(action, dict) and action.get("kind") == "outline":
            from app.modules.harness import assembly, outline

            known = outline.DRAFTS | {
                outline.MEDIA, "media.models", assembly.CREATE, assembly.EXPORT,
            }
            if isinstance(action.get("tools"), list):
                print("Outline", [
                    name if isinstance(name, str) and name in known else "unknown"
                    for name in action["tools"][:16]
                ], flush=True)
        if isinstance(action, dict) and action.get("tool") in {
            "story.update_shots", "project.browse",
        }:
            args = action.get("arguments")
            if isinstance(args, dict):
                edits = args.get("edits")
                print("Selection", action["tool"], sorted(args),
                      len(edits) if isinstance(edits, list) else None, flush=True)
        return decision

    monkeypatch.setitem(kernel._KERNELS, "cloud_llm", observed)
    client, sessions, ids, path = api_conversation(studio)
    monkeypatch.setattr(settings, "production_orchestrator", "temporal")
    endpoint, token = local_writer
    root, channel = setup(client, ids["project"], endpoint=endpoint, token=token)
    writer = add(
        client, root, channel, name="离线验收", model="local-writer",
        modality="text", protocol="cloud_llm", is_default=True,
        input_capabilities={"modalities": ["text"]},
    )
    notes = root + "/production/memories"

    def send(chat, content, **extra):
        body = {
            "content": content, "request_key": str(uuid.uuid4()), "agent_options": {
                "profile": "extended", "use_memory": True,
            }, "model_provider": writer["provider_name"], **extra,
        }
        def deliver():
            return post_ok(client, chat + "/messages", body)["messages"][-1]["task_id"]
        rid = deliver()
        assert rid == deliver()
        return rid

    return client, sessions, ids, path, notes, send


@pytest.mark.asyncio
async def test_real_memory_proposal_and_fresh_chat(studio, writer, tmp_path):
    client, sessions, _, path, notes, send = writer
    async with await WorkflowEnvironment.start_local(
        dev_server_startup_timeout=timedelta(seconds=45),
        dev_server_existing_path=os.environ["TEMPORAL_TEST_CLI"],
        dev_server_database_filename=str(tmp_path / "temporal.db"),
    ) as env:
        rid = send(path, "请记住这个项目的声音设计偏好，船进港时用远处两声汽笛。保存前先让我确认。")
        assert await pump(env.client, sessions) == 1
        async with workers(env.client, sessions, enable_relay=False):
            reply = await settled(client, path, rid)
            assert client.get(notes).json() == []
            run = reply["context"]["production"]
            assert run["status"] == "needs_attention"
            (review,) = run["reviews"]
            assert review["tool"] == "memory.propose"
            assert "汽笛" in review["arguments"]["content"]
        # The model did not grant itself permission. Submit and repeat the
        # user's decision only after the first worker has shut down.
        assert rid == send(
            path, "确认保存这条偏好。", production={
                "run_id": rid, "action": "approve_tool", "expected_revision": run["revision"],
                "review_id": review["review_id"], "task_ids": [review["task_id"]],
            },
        )
        assert len(client.get(notes).json()) == 1
        assert await pump(env.client, sessions) == 1
        async with workers(env.client, sessions, enable_relay=False):
            result = await settled(client, path, rid)
            assert result["context"]["production"]["status"] == "succeeded"
            *_, other = api_conversation(studio)
            next_rid = send(other, "回忆我保存的声音设计偏好。只用一句话告诉我进港时要用什么声音。")
            assert next_rid != rid and await pump(env.client, sessions) == 1
            answer = await settled(client, other, next_rid)
            assert answer["context"]["production"]["status"] == "succeeded"
            assert "汽笛" in answer["content"] and "两" in answer["content"]
            assert len(client.get(notes).json()) == 1
            for ident in (rid, next_rid):
                key = uuid.UUID(ident)
                handle = env.client.get_workflow_handle(workflow_id(key))
                assert await asyncio.wait_for(handle.result(), timeout=60) == "succeeded"
                replay = await replay_run(key, client=env.client)
                print("Replayed real decision flow", replay["events"], flush=True)


@pytest.mark.asyncio
async def test_real_project_lookup_uses_actual_rows(writer, tmp_path):
    client, sessions, ids, path, _, send = writer
    expected = "港口试镜" + secrets.token_hex(3)
    with sessions() as db:
        db.add(Script(project_id=uuid.UUID(ids["project"]), code="SCR-2", title=expected))
        db.commit()

    async with await WorkflowEnvironment.start_local(
        dev_server_startup_timeout=timedelta(seconds=45),
        dev_server_existing_path=os.environ["TEMPORAL_TEST_CLI"],
        dev_server_database_filename=str(tmp_path / "temporal.db"),
    ) as env:
        rid = send(path, "请查一下当前项目有哪些剧本，列出每份剧本的实际标题。只查询，不修改。")
        assert await pump(env.client, sessions) == 1
        async with workers(env.client, sessions, enable_relay=False):
            answer = await settled(client, path, rid)
            assert answer["context"]["production"]["status"] == "succeeded"
            with sessions() as db:
                calls = db.execute(select(
                    ProductionAttempt.operation["tool"].astext, ProductionAttempt.status,
                ).order_by(ProductionAttempt.number)).all()
                print("Tool trace", calls, flush=True)
                assert ("project.browse", "succeeded") in calls
                assert all(tool in {
                    None, "capabilities.discover", "project.read", "project.browse",
                    "project.overview", "object.search",
                } for tool, _ in calls)
                assert len(list(db.scalars(select(Script)))) == 2
            assert expected in answer["content"] and "Test script" in answer["content"]
            key = uuid.UUID(rid)
            handle = env.client.get_workflow_handle(workflow_id(key))
            assert await asyncio.wait_for(handle.result(), timeout=60) == "succeeded"
            print("Replayed lookup", (await replay_run(key, client=env.client))["events"])


@pytest.mark.asyncio
async def test_real_middle_chapter_and_unpinned_followup(studio, writer, tmp_path):
    """Random facts outside the title, first page, and scripted examples."""
    from app.models.narrative import Chapter
    from tests.test_book_reading import book

    client, sessions, _, path, _, send = writer
    ref = book(studio, 90)
    code = "K" + secrets.token_hex(4).upper()
    with sessions.begin() as db:
        rows = db.scalars(select(Chapter).where(
            Chapter.novel_id == uuid.UUID(ref["id"]), Chapter.ordinal.in_([39, 82]),
        ))
        for row in rows:
            row.content = (
                f"在雾港，江雪接过一块木牌。木牌背面刻着暗号 {code}。她把木牌收起来。"
                if row.ordinal == 39 else
                "归航以后，江雪将木牌交给了守塔人陆予河。陆予河把它放进了灯塔里的保险箱。"
            )
    async with await WorkflowEnvironment.start_local(
        dev_server_startup_timeout=timedelta(seconds=45),
        dev_server_existing_path=os.environ["TEMPORAL_TEST_CLI"],
        dev_server_database_filename=str(tmp_path / "reading.db"),
    ) as env, workers(env.client, sessions, enable_relay=False):
        for question, expected, ordinal in (
            ("这本小说里江雪接到的木牌上刻着什么暗号？", code, 39),
            ("那她后来把木牌交给了谁？", "陆予河", 82),
        ):
            rid = send(path, question, project_files=[ref] if ordinal == 39 else [])
            assert await pump(env.client, sessions) == 1
            answer = await settled(client, path, rid)
            assert answer["status"] == "completed" and expected in answer["content"]
            reading = answer["context"]["production"]["reading"]
            assert reading["verified_versions"] and reading["passages"]
            assert any(row["ordinal"] == ordinal for row in reading["sources"])
            handle = env.client.get_workflow_handle(workflow_id(uuid.UUID(rid)))
            assert await asyncio.wait_for(handle.result(), timeout=60) == "succeeded"


@pytest.mark.asyncio
async def test_real_selected_shot_review_and_read_back(writer, tmp_path):
    from app.models.shot import Shot

    client, sessions, ids, path, _, send = writer
    target = uuid.UUID(ids["shot"])
    scope = [{"target_type": "shot", "target_id": ids["shot"]}]
    original = "渡轮" + secrets.token_hex(3)
    updated = original + "归港"
    with sessions.begin() as db:
        shot = db.get(Shot, target)
        shot.title = original
        other = Shot(
            project_id=shot.project_id, scene_id=shot.scene_id, code="SH-2",
            ordinal=2, title="渡轮经过海堤", description="不要覆盖",
        )
        db.add(other)
        db.flush()
        untouched = other.id

    def verify(title):
        with sessions() as db:
            assert db.get(Shot, target).title == title
            assert db.get(Shot, untouched).title == "渡轮经过海堤"
            assert db.get(Shot, untouched).description == "不要覆盖"

    async with await WorkflowEnvironment.start_local(
        dev_server_startup_timeout=timedelta(seconds=45),
        dev_server_existing_path=os.environ["TEMPORAL_TEST_CLI"],
        dev_server_database_filename=str(tmp_path / "temporal.db"),
    ) as env:
        rid = send(
            path, "请读一下我选中的镜头，只在镜头原有标题的末尾追加“归港”两个字，"
            "保留原名的全部字符，不加标点和空格。先给我看修改提案。", scope=scope,
        )
        assert await pump(env.client, sessions) == 1
        async with workers(env.client, sessions, enable_relay=False):
            reply = await settled(client, path, rid)
            verify(original)
            run = reply["context"]["production"]
            assert run["status"] == "needs_attention"
            (review,) = run["reviews"]
            assert review["tool"] == "object.propose_edit"
            args = review["arguments"]
            assert args["target_id"] == str(target) and args["target_type"] == "shot"
            assert args["ops"] == [{"op": "set_field", "field": "title", "value": updated}]
        assert rid == send(
            path, "确认修改。请告诉我保存后的完整标题。", production={
                "run_id": rid, "action": "approve_tool", "expected_revision": run["revision"],
                "review_id": review["review_id"], "task_ids": [review["task_id"]],
            },
        )
        verify(updated)
        assert await pump(env.client, sessions) == 1
        async with workers(env.client, sessions, enable_relay=False):
            result = await settled(client, path, rid)
            assert result["context"]["production"]["status"] == "succeeded"
            assert updated in result["content"]
            with sessions.begin() as db:
                db.get(Shot, target).title = updated + "校订"
            *_, fresh = api_conversation((client, sessions, ids))
            next_id = send(
                fresh, "请读出我选中的镜头当前实际保存的完整标题，只查询，不修改。",
                scope=scope,
            )
            assert next_id != rid and await pump(env.client, sessions) == 1
            read_back = await settled(client, fresh, next_id)
            assert read_back["context"]["production"]["status"] == "succeeded"
            assert updated + "校订" in read_back["content"]
            verify(updated + "校订")
            for ident in (rid, next_id):
                key = uuid.UUID(ident)
                handle = env.client.get_workflow_handle(workflow_id(key))
                assert await asyncio.wait_for(handle.result(), timeout=60) == "succeeded"
                print("Replayed edit", (await replay_run(key, client=env.client))["events"])


@pytest.mark.asyncio
async def test_real_authoring_respects_rejection(writer, tmp_path):
    from app.models.narrative import Chapter, Novel

    client, sessions, _, path, _, send = writer
    title = "潮汐簿" + secrets.token_hex(3)

    def unchanged():
        with sessions() as db:
            assert not db.scalar(select(Novel.id))
            assert not db.scalar(select(Chapter.id))

    async with await WorkflowEnvironment.start_local(
        dev_server_startup_timeout=timedelta(seconds=45),
        dev_server_existing_path=os.environ["TEMPORAL_TEST_CLI"],
        dev_server_database_filename=str(tmp_path / "temporal.db"),
    ) as env:
        unchanged()
        rid = send(
            path, f"请在项目中新建小说《{title}》，第一章标题为《夜航》。"
            "正文只有一句话“最后一班渡轮离开了码头。”请先让我审阅保存提案。",
        )
        assert await pump(env.client, sessions) == 1
        async with workers(env.client, sessions, enable_relay=False):
            reply = await settled(client, path, rid)
            unchanged()
            run = reply["context"]["production"]
            assert run["status"] == "needs_attention"
            (review,) = run["reviews"]
            assert review["tool"] == "story.create_novel"
            draft = review["arguments"]
            assert draft["title"] == title and draft["opening_title"] == "夜航"
            assert draft["opening_text"] == "最后一班渡轮离开了码头。"
        assert rid == send(
            path, "不保存，不要再提议。", production={
                "run_id": rid, "action": "reject_tool", "expected_revision": run["revision"],
                "review_id": review["review_id"], "task_ids": [review["task_id"]],
            },
        )
        assert await pump(env.client, sessions) == 1
        async with workers(env.client, sessions, enable_relay=False):
            result = await settled(client, path, rid)
            assert result["context"]["production"]["status"] == "succeeded"
            assert not result["context"]["production"]["reviews"]
            assert any(word in result["content"] for word in ("未", "没有", "不", "取消", "放弃"))
            unchanged()
            with sessions() as db:
                asks = list(db.scalars(select(ProductionAttempt.id).where(
                    ProductionAttempt.operation["tool"].astext == "story.create_novel",
                    ProductionAttempt.status == "succeeded",
                )))
                assert len(asks) == 1
            key = uuid.UUID(rid)
            handle = env.client.get_workflow_handle(workflow_id(key))
            assert await asyncio.wait_for(handle.result(), timeout=60) == "succeeded"
            print("Replayed rejection", (await replay_run(key, client=env.client))["events"])


@pytest.mark.asyncio
async def test_real_video_batch_quote_reconnect_and_delivery(studio, writer, tmp_path, monkeypatch):
    await _video_delivery(studio, writer, tmp_path, monkeypatch)


@pytest.mark.asyncio
async def test_real_connected_project_journey(studio, writer, tmp_path, monkeypatch):
    await _video_delivery(studio, writer, tmp_path, monkeypatch, journey=True)


@pytest.mark.asyncio
async def test_real_single_goal_creation(studio, writer, tmp_path, monkeypatch):
    await _video_delivery(studio, writer, tmp_path, monkeypatch, chain=True)


async def _video_delivery(studio, writer, tmp_path, monkeypatch, *, journey=False, chain=False):
    import io
    import urllib.request
    from decimal import Decimal

    from app.adapters.generation.provider_media import JsonMedia
    from app.models.generation import Generation, GenerationJob
    from app.models.harness import ProductionTask
    from app.modules.generation import jobs
    from tests.test_generation_billing import account
    from tests.test_generation_receipt_recovery import make_poll_due
    from tests.test_harness_story_timing import video_model
    from tests.test_harness_technical_validation import video

    client, sessions, ids, path, _, send = writer
    timed = journey or chain
    provider = video_model(studio, monkeypatch, timed=timed)
    budget, points, units = (8, "7.50", 750) if timed else (3, "2.50", 250)
    submitted, polled, ready = [], [], set()
    wire, sample = [], {}
    contents = {
        2: video(tmp_path / "first.mp4", seconds=2 if timed else 1),
        4: video(tmp_path / "second.mp4", audio=False, seconds=4 if timed else 1),
    }

    def upstream(_adapter, method, url, **kwargs):
        if method == "POST":
            handle = f"clip-{len(submitted) + 1}"
            submitted.append(handle)
            if timed:
                seconds = dict(kwargs["files"])["seconds"][1]
                wire.append(seconds)
                content = contents[int(seconds)]
            else:
                content = contents[len(submitted) * 2]
            sample[f"https://media.invalid/{handle}.mp4"] = content
            return {"id": handle}
        assert method == "GET"
        handle = url.split("/")[-1]
        assert handle in submitted
        polled.append(handle)
        if handle in ready:
            return {"status": "completed", "url": f"https://media.invalid/{handle}.mp4"}
        return {"status": "running"}

    def download(url, timeout):
        return io.BytesIO(sample[url])

    def poll(jid):
        with sessions() as db:
            make_poll_due(db, jid)
            jobs.execute(db, jid, receipt_only=True)

    def pending():
        with sessions() as db:
            tasks = list(db.scalars(select(ProductionTask)))
            assert all(t.status not in {"failed", "canceled", "uncertain"} for t in tasks)
            return [
                uuid.UUID(t.state["waiting_job_id"]) for t in tasks if t.status == "waiting_job"
            ]

    monkeypatch.setattr(JsonMedia, "_request", upstream)
    monkeypatch.setattr(urllib.request, "urlopen", download)
    async with await WorkflowEnvironment.start_local(
        dev_server_startup_timeout=timedelta(seconds=45),
        dev_server_existing_path=os.environ["TEMPORAL_TEST_CLI"],
        dev_server_database_filename=str(tmp_path / "temporal.db"),
    ) as env:
        scenes = "第一段是海边的灯塔亮起，第二段是渡轮驶入港口。各一段，不用参考图。"
        if journey:
            from tests.harness_project_journey import build_story

            colour = await build_story(env, writer, settled)
            scenes = (
                "按刚才保存的两条分镜，按顺序每镜独立生成一段，不用参考图。"
                "第一段写明灯塔的颜色，第二段写明船的类型。"
            )
        if chain:
            from tests.harness_project_chain import approve_story

            rid, colour = await approve_story(env, writer, settled)
        else:
            rid = send(
                path, "请用项目里的「潮声视频」模型，独立生成两段视频。"
                + scenes + "请先提交一份合计报价给我确认，制作完成后告诉我拿到了几段。",
            )
        assert await pump(env.client, sessions) == 1
        async with workers(env.client, sessions, enable_relay=False):
            reply = await settled(client, path, rid)
            run = reply["context"]["production"]
            assert run["status"] == "needs_plan_approval"
            quote = run["plan_estimate"]
            assert quote["minimum_budget"] == budget and Decimal(quote["points"]) == Decimal(points)
            first, second = [item["arguments"] for item in run["plan"]["tasks"]]
            assert "灯塔" in first["prompt"] and "渡轮" in second["prompt"]
            assert first["provider"] == second["provider"] == provider
            if timed:
                assert colour[0] in first["prompt"]
            if journey:
                assert run["outline"] == {"completed": 0, "tools": ["media.plan"]}
                assert quote["shot_names"] == ["灯塔亮起", "渡轮入港"]
            if chain:
                assert run["outline"]["completed"] == 3 and len(run["saved_resources"]) == 6
            if timed:
                assert quote["shot_seconds"] == [2, 4]
                assert [row["provider_params"]["duration"] for row in (first, second)] == [2, 4]
                assert [Decimal(row["points"]) for row in quote["items"]] == [
                    Decimal("2.50"), Decimal("5.00"),
                ]
            with sessions() as db:
                assert not db.scalar(select(GenerationJob.id))
                tools = db.scalars(select(ProductionAttempt.operation["tool"].astext))
                assert "media.plan" in tools
            assert not submitted and account(studio) == (1000, 0)

        async def offline(hold, phase):
            from app.core.security import create_access_token

            assert 0 < hold <= 7 * 86400
            handle = env.client.get_workflow_handle(workflow_id(uuid.UUID(rid)))
            execution = (await handle.describe()).run_id
            started = time.monotonic()
            print("Leaving", phase, "offline for", hold, "seconds", flush=True)
            await asyncio.sleep(hold)
            assert (await handle.describe()).run_id == execution
            previous = client.get(path)
            if hold >= 60 * settings.access_token_expire_minutes:
                assert previous.status_code == 401
            if previous.status_code == 401:
                token = create_access_token(str(ids["user"]))
                client.headers["Authorization"] = f"Bearer {token}"
            refreshed = client.get(path)
            assert refreshed.status_code == 200
            if chain:
                status = refreshed.json()["messages"][-1]["context"]["production"]
                assert status["run_id"] == rid and status["outline"]["completed"] == 3
                assert len(status["saved_resources"]) == 6
            print("Resumed", phase, "after", int(time.monotonic() - started),
                  "seconds, previous chat session", previous.status_code, flush=True)

        wait_case = os.getenv("HARNESS_WAIT_CASE", "video")
        wait = wait_case == ("chain" if chain else "journey" if journey else "video")
        review = int(os.getenv("HARNESS_APPROVAL_SECONDS", "0")) if wait else 0
        if review:
            from app.models.billing import CreditReservation
            from app.models.harness import ProductionRun
            from app.models.identity import Project

            # Another editor changes the effective prompts without changing the price.
            # The cached approval and its duplicate must only re-quote the batch.
            with sessions.begin() as db:
                project = db.get(Project, uuid.UUID(str(ids["project"])))
                project.settings = {
                    **project.settings,
                    "creative_preferences": {"generation_guidance": "Warm light"},
                }
            await offline(review, "unapproved quote")
            before = run["revision"]
            assert rid == send(
                path, "确认原方案。", production={
                    "run_id": rid, "action": "approve_plan", "expected_revision": before,
                    "budget_points": budget,
                },
            )
            run = client.get(path).json()["messages"][-1]["context"]["production"]
            assert run["status"] == "needs_plan_approval" and run["revision"] == before + 1
            assert "inputs" in run["plan_estimate"]["changes"]
            assert Decimal(run["plan_estimate"]["points"]) == Decimal(points)
            with sessions() as db:
                current = db.get(ProductionRun, uuid.UUID(rid))
                assert not current.context.get("plan_grants")
                assert not current.policy["budget_points"]
                assert not db.scalar(select(GenerationJob.id))
                assert not db.scalar(select(CreditReservation.job_id))
            assert not submitted and account(studio) == (1000, 0)
            print("Stale approval refreshed once without reserving points", flush=True)
        assert rid == send(
            path, "确认制作两段视频。", production={
                "run_id": rid, "action": "approve_plan", "expected_revision": run["revision"],
                "budget_points": budget,
            },
        )
        assert await pump(env.client, sessions) == 1
        async with workers(env.client, sessions, enable_relay=False), asyncio.timeout(180):
            while len(job_ids := await asyncio.to_thread(pending)) != 2:
                await asyncio.sleep(0.3)
        for jid in job_ids:
            with sessions() as db:
                jobs.execute(db, jid)
                assert db.get(GenerationJob, jid).external_job_id == submitted[-1]
            poll(jid)
        assert account(studio) == (1000 - units, units)
        assert submitted == polled == ["clip-1", "clip-2"]
        print("Both accepted without an active agent worker", submitted, flush=True)
        hold = int(os.getenv("HARNESS_ACCEPTED_SECONDS", "0")) if wait else 0
        if hold:
            await offline(hold, "two accepted jobs")
            assert set(pending()) == set(job_ids)
            assert account(studio) == (1000 - units, units)
            assert polled == submitted == ["clip-1", "clip-2"]
        ready.update(submitted)
        for jid in reversed(job_ids):
            poll(jid)
            with sessions() as db:
                jobs.execute(db, jid, receipt_only=True)
        assert await pump(env.client, sessions) == 1
        async with workers(env.client, sessions, enable_relay=False):
            answer = await settled(client, path, rid)
            assert answer["context"]["production"]["status"] == "succeeded"
            assert any(n in answer["content"] for n in ("两", "二", "2"))
            if chain:
                result = answer["context"]["production"]
                assert result["outline"]["completed"] == 4
                assert len(result["saved_resources"]) == 6
            key = uuid.UUID(rid)
            handle = env.client.get_workflow_handle(workflow_id(key))
            assert await asyncio.wait_for(handle.result(), timeout=60) == "succeeded"
            print("Replayed batch", (await replay_run(key, client=env.client))["events"])
        with sessions() as db:
            assert len(list(db.scalars(select(GenerationJob.id)))) == 2
            assert len(list(db.scalars(select(Generation.id)))) == 2
            if timed:
                assert sorted(wire) == ["2", "4"]
                durations = sorted(
                    item["actual"]
                    for child in db.scalars(select(ProductionTask))
                    for receipt in child.state.get("technical_checks", [])
                    for item in receipt["checks"] if item["name"] == "expected_duration_ms"
                    and item["status"] == "passed"
                )
                assert len(durations) == 2
                assert all(
                    abs(actual - expected) <= 250
                    for actual, expected in zip(durations, (2000, 4000), strict=True)
                )
                print("Video seconds", sorted(wire), "decoded ms", durations, "points", points)
            assert all(t.status == "succeeded" for t in db.scalars(select(ProductionTask)))
        if journey:
            from tests.harness_project_journey import follow_up_cut

            await follow_up_cut(env, writer, settled, answer["context"])
        assert submitted == ["clip-1", "clip-2"] and polled == submitted + submitted[::-1]
        assert account(studio) == (1000 - units, 0)


@pytest.mark.asyncio
async def test_real_read_only_quote_requires_prices_but_no_plan(writer, tmp_path):
    from decimal import Decimal

    from app.models.billing import CreditReservation
    from app.models.generation import GenerationJob
    from app.models.harness import ProductionRun
    from tests.test_creative_models import group
    from tests.test_platform_models import ROOT, admin

    client, sessions, ids, path, _, send = writer
    admin(sessions, ids)
    response = client.post(
        ROOT + "/model-channels",
        json={
            "name": "Offline pricing", "endpoint": "http://127.0.0.1:1/v1",
            "token": "offline", "provider_template_id": "muse",
        },
    )
    assert response.status_code == 200, response.text
    model = add(
        client, ROOT, response.json()["id"], name="内部计价", modality="video",
        protocol="muse_video", model="muse-video", price={"mode": "per_request", "amount": "1.37"},
    )
    provider = group(client, ROOT, [model], name="海风视频", modality="video")["provider_name"]
    async with await WorkflowEnvironment.start_local(
        dev_server_startup_timeout=timedelta(seconds=60),
        dev_server_existing_path=os.environ["TEMPORAL_TEST_CLI"],
        dev_server_database_filename=str(tmp_path / "temporal.db"),
    ) as env:
        rid = send(path, "用海风视频分别生成两段视频，一段日出，一段夜航。"
                         "一共需要多少积分？只询价，不要生成。")
        assert await pump(env.client, sessions) == 1
        async with workers(env.client, sessions, enable_relay=False):
            answer = await settled(client, path, rid)
            item = answer["context"]["production"]
            assert item["status"] == "succeeded" and item["plan"] is None
            quote = item["media_quote"]
            assert not quote["submitted"] and quote["requests"] == 2
            assert Decimal(quote["points"]) == Decimal("2.74")
            assert all(i["provider"] == provider for i in quote["items"])
            assert "2.74" in answer["content"]
            key = uuid.UUID(rid)
            with sessions() as db:
                run = db.get(ProductionRun, key)
                assert run.context["quote_only"] and not run.context.get("plan_grants")
                assert not db.scalar(select(CreditReservation.job_id))
                assert not db.scalar(select(GenerationJob.id))
                tools = db.scalars(select(
                    ProductionAttempt.operation["tool"].astext
                ).order_by(ProductionAttempt.number)).all()
                assert "media.models" in tools and "media.quote" in tools
                assert not {"media.plan", "media.generate"}.intersection(tools)
            handle = env.client.get_workflow_handle(workflow_id(key))
            assert await asyncio.wait_for(handle.result(), timeout=60) == "succeeded"
            print("Replayed price enquiry", (await replay_run(key, client=env.client))["events"])


@pytest.mark.asyncio
async def test_real_storyboard_batch_from_live_directory(writer, tmp_path):
    from app.models.shot import Shot

    client, sessions, ids, path, _, send = writer
    with sessions.begin() as db:
        one = db.get(Shot, uuid.UUID(ids["shot"]))
        one.title = "栈桥远景"
        one.storyboard = {"duration_sec": 7, "dialogue": "海风还在。"}
        two, three = [
            Shot(
                project_id=one.project_id, scene_id=one.scene_id, code=f"SH-{i}", ordinal=i,
                title=title, storyboard={"duration_sec": 6, "camera_move": "static"},
            )
            for i, title in [(2, "归航特写"), (3, "归航远景")]
        ]
        db.add_all([two, three])
        db.flush()
        expected = {str(one.id): 2, str(two.id): 4}
        keys = one.id, two.id, three.id

    def verify(approved):
        with sessions() as db:
            a, b, c = [db.get(Shot, ident) for ident in keys]
            assert [a.title, b.title, c.title] == ["栈桥远景", "归航特写", "归航远景"]
            assert a.storyboard == {"duration_sec": 2 if approved else 7, "dialogue": "海风还在。"}
            assert b.storyboard == {"duration_sec": 4 if approved else 6, "camera_move": "static"}
            assert c.storyboard == {"duration_sec": 6, "camera_move": "static"}

    async with await WorkflowEnvironment.start_local(
        dev_server_startup_timeout=timedelta(seconds=60),
        dev_server_existing_path=os.environ["TEMPORAL_TEST_CLI"],
        dev_server_database_filename=str(tmp_path / "temporal.db"),
    ) as env:
        rid = send(
            path,
            "请查看项目已有分镜，把「栈桥远景」的时长改成 2 秒，把「归航特写」的时长改成 4 秒。"
            "只改这两个镜头的时长，放在同一份修改提案里等我确认。",
        )
        assert await pump(env.client, sessions) == 1
        async with workers(env.client, sessions, enable_relay=False):
            reply = await settled(client, path, rid)
            verify(False)
            run = reply["context"]["production"]
            assert run["status"] == "needs_attention"
            (review,) = run["reviews"]
            assert review["tool"] == "story.update_shots"
            edits = review["arguments"]["edits"]
            assert len(edits) == 2
            assert {e["shot_id"]: e["storyboard"]["duration_sec"] for e in edits} == expected
            assert all(len(row["fields"]) == 1 and not row["references"]
                       for row in review["proposal"]["changes"])

        assert rid == send(
            path, "确认保存。如果已经保存就告诉我结果。", production={
                "run_id": rid, "action": "approve_tool", "expected_revision": run["revision"],
                "review_id": review["review_id"], "task_ids": [review["task_id"]],
            },
        )
        verify(True)
        assert await pump(env.client, sessions) == 1
        async with workers(env.client, sessions, enable_relay=False):
            result = await settled(client, path, rid)
            assert result["context"]["production"]["status"] == "succeeded"
            assert result["content"].strip()
            verify(True)
            key = uuid.UUID(rid)
            handle = env.client.get_workflow_handle(workflow_id(key))
            assert await asyncio.wait_for(handle.result(), timeout=90) == "succeeded"
            print("Replayed storyboard", (await replay_run(key, client=env.client))["events"])
