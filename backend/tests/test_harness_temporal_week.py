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


def provision(studio, monkeypatch):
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
        studio, plan(("scene", action), ("delivery", {"dependencies": ["scene"]})),
        effects=["read", "generate"], max_active_seconds=60, budget_points=10,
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
