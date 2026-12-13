"""Exercise multi-day video receipts with the Temporal SDK test clock and real SQL."""

# ruff: noqa: F811
import asyncio
import io
import os
import urllib.request
import uuid
from datetime import timedelta

import pytest
from sqlalchemy import func, select

from app.adapters.generation.provider_media import JsonMedia
from app.core.config import settings
from app.models.billing import BillingSettings, CreditEntry
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask, ProductionWake
from app.modules.billing import wallet
from app.modules.generation import jobs
from app.modules.harness import kernel, service, wake
from app.modules.harness.temporal_activities import dispatch_run, inspect_run
from app.modules.harness.temporal_flow import ProductionFlow
from app.modules.harness.temporal_worker import pump, workers, workflow_id
from tests.test_creative_models import group
from tests.test_generation_billing import account
from tests.test_generation_receipt_recovery import make_poll_due, non_eager
from tests.test_harness_runtime import plan, seeded
from tests.test_harness_technical_validation import video
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_model_channels import add
from tests.test_platform_models import ROOT, admin


def provision(studio, monkeypatch, *, build_plan=None):
    client, sessions, ids = non_eager(studio, monkeypatch)
    admin(sessions, ids)
    response = client.post(
        ROOT + "/model-channels",
        json={
            "name": "Test clock", "endpoint": "https://models.invalid/v1",
            "token": "offline", "provider_template_id": "muse",
        },
    )
    assert response.status_code == 200, response.text
    model = add(
        client, ROOT, response.json()["id"], modality="video", protocol="muse_video",
        model="muse-video", price={"mode": "per_request", "amount": "1.25"},
    )
    provider = group(client, ROOT, [model], name="Clock video", modality="video")
    action = {
        "kind": "tool", "tool": "media.generate", "expected_output": "artifact",
        "arguments": {
            "prompt": "Private scene", "request_type": "video",
            "provider": provider["provider_name"],
        },
    }
    _, _, rid = seeded(
        studio,
        build_plan(action) if build_plan else plan(
            ("scene", action), ("delivery", {"dependencies": ["scene"]})
        ),
        effects=["read", "generate"],
        max_active_seconds=360 if build_plan else 60,
        budget_points=10,
    )
    with sessions.begin() as db:
        db.add(BillingSettings(id=1, payment_required=True))
        wallet.change(db, ids["user"], "test_funding", uuid.uuid4(), available=1000)
        run = db.get(ProductionRun, rid)
        run.orchestrator = "temporal"
        run.temporal_target = settings.temporal_target
        run.context = {**run.context, "profile": "extended"}
        wake.enqueue(db, run)
    return sessions, rid


def test_long_media_delay_is_only_a_fallback_for_a_stable_known_job(studio, monkeypatch):
    from tests.test_harness_job_wait import prepared

    sessions, _, rid, tid, jid, _ = prepared(studio, status="running")
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        run.orchestrator = "temporal"
        run.temporal_target = settings.temporal_target
        run.policy = {**run.policy, "max_parallel": 3}
        task = db.get(ProductionTask, tid)
        task.state = {**task.state, "waiting_tool": "media.generate"}
        wake.enqueue(db, run)
    assert inspect_run(sessions, rid)["delay"] == 60
    future = service.now() + timedelta(minutes=6)
    monkeypatch.setattr(service, "now", lambda: future)
    assert inspect_run(sessions, rid)["delay"] == 300
    with sessions.begin() as db:
        job = db.get(GenerationJob, jid)
        job.status = "submitted"
    assert inspect_run(sessions, rid)["delay"] == 60
    with sessions.begin() as db:
        task = db.get(ProductionTask, tid)
        task.state = {**task.state, "waiting_tool": "engineering.preview"}
        db.get(GenerationJob, jid).status = "running"
    assert inspect_run(sessions, rid)["delay"] == 60
    monkeypatch.setattr(service, "now", lambda: future + timedelta(days=2))
    assert inspect_run(sessions, rid)["delay"] == 60


@pytest.mark.asyncio
@pytest.mark.skipif(not os.getenv("TEMPORAL_TEST_SERVER"), reason="Needs Temporal's test clock")
async def test_one_week_accepted_video_uses_one_submit_and_one_charge(
    studio, tmp_path, monkeypatch
):
    from temporalio.testing import WorkflowEnvironment

    sessions, rid = provision(studio, monkeypatch)
    data = video(tmp_path / "scene.mp4")
    calls, collected = [], []
    published = False

    def upstream(_adapter, method, path, **kwargs):
        calls.append(method)
        if method == "POST":
            assert calls == ["POST"]
            return {"id": "accepted-handle"}
        assert method == "GET" and path.endswith("/accepted-handle")
        if published:
            return {"status": "completed", "url": "https://media.invalid/scene.mp4"}
        return {"status": "running"}

    def download(url, timeout):
        assert url == "https://media.invalid/scene.mp4"
        return io.BytesIO(data)

    def decision(_config, packet, _media):
        assert packet["task"]["key"] == "delivery"
        collected.append(packet["dependencies"][0]["result"])
        return {"kind": "finish", "message": "Scene received"}

    monkeypatch.setattr(JsonMedia, "_request", upstream)
    monkeypatch.setattr(urllib.request, "urlopen", download)
    monkeypatch.setitem(kernel._KERNELS, "fixture", decision)
    assert dispatch_run(sessions, rid)
    with sessions() as db:
        jid = db.scalar(select(GenerationJob.id))
        assert jid
        jobs.execute(db, jid)
        assert db.get(GenerationJob, jid).external_job_id == "accepted-handle"
    # Submission only records acceptance. Polling starts on a separate delivery.
    assert calls == ["POST"]
    with sessions() as db:
        make_poll_due(db, jid)
        jobs.execute(db, jid, receipt_only=True)
    assert calls == ["POST", "GET"]
    assert inspect_run(sessions, rid)["delay"] == 60
    assert account(studio) == (875, 125)
    with sessions() as db:
        elapsed = db.get(ProductionRun, rid).active_elapsed_ms
        assert elapsed is not None and 0 <= elapsed < 60_000
        assert db.scalar(select(func.count()).select_from(ProductionAttempt)) == 1
    async with await WorkflowEnvironment.start_time_skipping(
        test_server_startup_timeout=timedelta(seconds=45),
        test_server_existing_path=os.environ["TEMPORAL_TEST_SERVER"]
    ) as env:
        client = env.client
        async with workers(client, sessions, enable_relay=False):
            # Age the unchanged receipt past the initial quick-check period. Only the
            # server clock skips days. Database/host time and real lease TTLs stay intact.
            with monkeypatch.context() as aged:
                clock = service.now() + timedelta(minutes=6)
                aged.setattr(service, "now", lambda: clock)
                assert inspect_run(sessions, rid)["delay"] == 300
                assert await pump(client, sessions) == 1
                handle = client.get_workflow_handle(workflow_id(rid))
                histories = {(await handle.describe()).run_id}
                started = await env.get_current_time()
                async with asyncio.timeout(600):
                    for _ in range(7):
                        await env.sleep(timedelta(days=1))
                        clock += timedelta(days=1)
                        state = await handle.query(ProductionFlow.progress)
                        histories.add((await handle.describe()).run_id)
                        assert state["status"] == "running" and state["in_flight"] == 0
                assert await env.get_current_time() - started >= timedelta(days=7)
                assert len(histories) >= 7
            with sessions() as db:
                run = db.get(ProductionRun, rid)
                assert run.active_elapsed_ms == elapsed and run.status == "running"
                assert db.scalar(select(func.count()).select_from(ProductionAttempt)) == 1
                assert db.get(GenerationJob, jid).status == "running"
            assert calls == ["POST", "GET"] and account(studio) == (875, 125)
            assert not collected
            published = True
            with sessions() as db:
                make_poll_due(db, jid)
                jobs.execute(db, jid, receipt_only=True)
                jobs.execute(db, jid, receipt_only=True)
            # A committed result wakes the workflow before the next sweep. Deliver
            # another signal and the same broker message to exercise both fences.
            assert await pump(client, sessions) == 1
            await handle.signal(ProductionFlow.wake)
            with env.auto_time_skipping_disabled():
                async with asyncio.timeout(50):
                    while (await handle.describe()).status.name == "RUNNING":
                        await asyncio.sleep(0.1)
                    current = (await handle.describe()).run_id
                    closed = client.get_workflow_handle(handle.id, run_id=current)
                    assert await closed.result() == "succeeded"
                    history = await closed.fetch_history()
                    assert "Private scene" not in history.to_json()
                    assert "accepted-handle" not in history.to_json()
    assert calls == ["POST", "GET", "GET"]
    assert account(studio) == (875, 0)
    assert len(collected) == 1 and collected[0]["data"]["technical_validated"]
    with sessions() as db:
        scene = db.scalar(select(ProductionTask).where(ProductionTask.key == "scene"))
        output = scene.result["data"]["outputs"][0]
        assert output["technical_validation"]["coverage"]["full_decode"]
        handoff = collected[0]
        if handoff.get("truncated"):
            assert handoff["more"] == "production.read_result"
            handoff = handoff["receipts"][0]
        assert handoff["data"]["outputs"][0]["reference"] == output["reference"]
        assert db.scalar(select(func.count()).select_from(Generation)) == 1
        assert db.scalar(select(func.count()).select_from(CreditEntry).where(
            CreditEntry.kind == "generation_settle"
        )) == 1
        assert db.get(ProductionRun, rid).status == "succeeded"
        assert db.get(ProductionWake, rid) is None


@pytest.mark.asyncio
@pytest.mark.skipif(not os.getenv("TEMPORAL_TEST_SERVER"), reason="Needs Temporal's test clock")
@pytest.mark.parametrize("days", [3, 7], ids=["three-days", "week"])
async def test_agent_reenters_model_after_each_video_and_resumes_an_answer(
    studio, tmp_path, monkeypatch, days
):
    """One actual agent task alternates model, provider, decode and human waits."""
    from functools import partial

    from temporalio.api.testservice.v1 import SleepRequest
    from temporalio.testing import WorkflowEnvironment

    from app.modules.harness import schemas, temporal_worker
    from tests.test_harness_context import context

    template = {}

    def build_plan(action):
        template.update(action["arguments"])
        return plan(("director", {"tools": ["media.generate", "production.read_result"]}))

    sessions, rid = provision(studio, monkeypatch, build_plan=build_plan)
    data = video(tmp_path / "stages.mp4")
    submitted, seen, polled = [], [], []
    available = set()

    def upstream(_adapter, method, path, **kwargs):
        if method == "POST":
            handle = f"day-{len(submitted) + 1}"
            submitted.append(handle)
            return {"id": handle}
        assert method == "GET"
        handle = path.split("/")[-1]
        assert handle in submitted
        polled.append(handle)
        if handle in available:
            return {"status": "completed", "url": "https://media.invalid/stages.mp4"}
        return {"status": "running"}

    def download(url, timeout):
        assert url == "https://media.invalid/stages.mp4"
        return io.BytesIO(data)

    def decision(_config, packet, _media):
        receipts = [
            s["receipt"]["data"] for s in packet["steps"]
            if s["receipt"]["tool"] == "media.job_observe"
        ]
        assert all(r["technical_validated"] and r["materialized"] for r in receipts)
        ids = [r["job_id"] for r in receipts]
        # On a long run the first videos have rolled out of the model window.
        # Reconstruct progress only from the new worker's packet.
        if handoff := packet.get("checkpoint"):
            assert handoff["more"] == "production.read_result"
            links = handoff["latest_links"]
            assert all(link["tool"] == "media.job_observe" for link in links)
            complete = [link["id"] for link in links]
            assert complete[-len(ids):] == ids
            assert len(complete) == handoff["total_links"]
            ids = complete
        answer = packet["answer"]
        seen.append((ids, answer))
        if len(ids) == 2 and not answer:
            return {"kind": "question", "message": "Which ending?"}
        if len(ids) == days:
            if days > 5:
                assert handoff and len(receipts) < days
                last = packet["steps"][-1]["receipt"]
                if last["tool"] != handoff["more"]:
                    return {"kind": "tool", "tool": handoff["more"], "arguments": {}}
                assert last["status"] == "succeeded"
                assert [link["id"] for link in last["data"]["links"]] == ids
            return {"kind": "finish", "message": f"{days} checked videos"}
        return {
            "kind": "tool", "tool": "media.generate",
            "arguments": {**template, "prompt": f"Private scene {len(ids) + 1} {answer or ''}"},
        }

    monkeypatch.setattr(JsonMedia, "_request", upstream)
    monkeypatch.setattr(urllib.request, "urlopen", download)
    monkeypatch.setitem(kernel._KERNELS, "fixture", decision)
    # Disable sticky tasks to force history reconstruction after stopping the worker.
    monkeypatch.setattr(
        temporal_worker, "Worker", partial(temporal_worker.Worker, max_cached_workflows=0)
    )

    def state():
        with sessions() as db:
            run = db.get(ProductionRun, rid)
            task, = service.tasks(db, run)
            return (
                task.status, task.state.get("waiting_job_id"), run.active_elapsed_ms, task.attempts
            )

    async def ready(status, previous=None):
        async with asyncio.timeout(120):
            while True:
                result = await asyncio.to_thread(state)
                if result[0] == status and (not previous or result[1] != previous):
                    return result
                assert result[0] not in {"uncertain", "failed", "canceled"}, result
                await asyncio.sleep(0.1)

    def poll(jid):
        with sessions() as db:
            make_poll_due(db, jid)
            jobs.execute(db, jid, receipt_only=True)

    async with await WorkflowEnvironment.start_time_skipping(
        test_server_startup_timeout=timedelta(seconds=45),
        test_server_existing_path=os.environ["TEMPORAL_TEST_SERVER"]
    ) as env, asyncio.timeout(500 * days):
        client = env.client
        # Bound cold replays in this restart drill. The week-long test above
        # exercises the default production threshold on the regular worker.
        handle = await client.start_workflow(
            ProductionFlow.run, args=[str(rid), 24], id=workflow_id(rid),
            task_queue=settings.temporal_task_queue, task_timeout=timedelta(seconds=30),
        )
        histories, ids = set(), []
        started = await env.get_current_time()

        async def park(hours, status):
            # Record the first observation at the live application time. The
            # first scheduler sweep can still be reading the submit receipt.
            assert inspect_run(sessions, rid)["status"] == status
            before = state()
            histories.add((await handle.describe()).run_id)
            # Only skip the Temporal clock during quiescent periods. No SQL
            # lease, app worker or paid call is kept open across this jump.
            with monkeypatch.context() as aged:
                clock = service.now() + timedelta(minutes=6)
                aged.setattr(service, "now", lambda: clock)
                if status == "running":
                    assert inspect_run(sessions, rid)["delay"] == 300
                # A cold replay per inspection can outlast the test service's
                # default RPC deadline when skipping an entire day in one call.
                request = SleepRequest()
                request.duration.FromTimedelta(timedelta(hours=1))
                for _ in range(hours):
                    await client.test_service.unlock_time_skipping_with_sleep(
                        request, timeout=timedelta(seconds=180)
                    )
                progress = await handle.query(ProductionFlow.progress)
                assert progress["status"] == status and progress["in_flight"] == 0
            histories.add((await handle.describe()).run_id)
            assert state() == before

        async def receive(index):
            _, job_id, *_ = await ready("waiting_job", ids[-1] if ids else None)
            assert job_id and job_id not in ids and len(seen) == index + int(index >= 3)
            ids.append(job_id)
            jid = uuid.UUID(job_id)
            with sessions() as db:
                jobs.execute(db, jid)
                expected = f"day-{index}"
                assert db.get(GenerationJob, jid).external_job_id == expected
            poll(jid)
            assert account(studio) == (1000 - index * 125, 125)
            assert submitted == [f"day-{i}" for i in range(1, index + 1)]
            await park(24, "running")
            assert polled.count(expected) == 1
            available.add(expected)
            poll(jid)
            # Redeliver the same broker message and duplicate the coordinator
            # wake. Neither may charge for or select another video.
            with sessions() as db:
                jobs.execute(db, jid, receipt_only=True)
            assert account(studio) == (1000 - index * 125, 0)
            assert await pump(client, sessions) == 1
            await handle.signal(ProductionFlow.wake)

        async with workers(client, sessions, enable_relay=False):
            assert await pump(client, sessions) == 1
            await receive(1)
            await receive(2)
            await ready("waiting_input")
            await park(8, "needs_attention")
        assert len(seen) == 3
        # The scheduler is offline. Repeat the same answer after losing the
        # HTTP acknowledgement, then start a replacement worker.
        with sessions() as db:
            revision = db.get(ProductionRun, rid).revision
        reply = schemas.Control(
            action="reply", message="dawn", request_key=uuid.uuid4(), expected_revision=revision
        )
        for _ in range(2):
            with sessions.begin() as db:
                service.control(db, context(db, studio[2]), rid, reply)
        assert len(submitted) == 2 and len(seen) == 3
        assert await pump(client, sessions) == 1
        async with workers(client, sessions, enable_relay=False):
            for index in range(3, min(days, 5) + 1):
                await receive(index)
        # Rebuild again at the edge of the ten-step decision window.
        async with workers(client, sessions, enable_relay=False):
            for index in range(6, days + 1):
                await receive(index)
            await ready("succeeded")
            with env.auto_time_skipping_disabled():
                async with asyncio.timeout(120):
                    while (desc := await handle.describe()).status.name == "RUNNING":
                        await asyncio.sleep(0.2)
                    latest = client.get_workflow_handle(handle.id, run_id=desc.run_id)
                    assert await latest.result() == "succeeded"
                    serialized = (await latest.fetch_history()).to_json()
                    assert "Private scene" not in serialized and "dawn" not in serialized
        elapsed = await env.get_current_time() - started
        assert elapsed >= timedelta(hours=24 * days + 8)
        assert len(histories) >= days + 1
        print("Clock", elapsed, "sampled histories", len(histories), "decisions", len(seen))

    assert submitted == [f"day-{index}" for index in range(1, days + 1)]
    assert polled == [handle for handle in submitted for _ in range(2)]
    expected = [ids[:n] for n in range(days + 1)]
    expected.insert(2, ids[:2])
    if days > 5:
        expected.append(ids)
    assert [chain for chain, _ in seen] == expected
    assert seen[3][1] == "dawn"
    assert account(studio) == (1000 - 125 * days, 0)
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == days
        assert db.scalar(select(func.count()).select_from(Generation)) == days
        assert db.scalar(select(func.count()).select_from(CreditEntry).where(
            CreditEntry.kind == "generation_settle"
        )) == days
        assert db.get(ProductionRun, rid).status == "succeeded"
        assert db.get(ProductionWake, rid) is None
