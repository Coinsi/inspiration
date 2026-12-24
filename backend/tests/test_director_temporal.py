"""A real scheduler restart between verified design receipts and storyboards."""
# ruff: noqa: F811

import asyncio
import os
from datetime import timedelta
from functools import partial

import pytest
from sqlalchemy import select

from app.core.config import settings
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.modules.harness import kernel, temporal_worker, wake
from app.modules.harness.temporal_flow import ProductionFlow
from app.modules.harness.temporal_worker import pump, workers, workflow_id
from tests import test_director_workflow as film
from tests.test_media_workflow import studio  # noqa: F401


@pytest.mark.asyncio
@pytest.mark.parametrize("clock", ["TEMPORAL_TEST_SERVER", "TEMPORAL_TEST_CLI"])
async def test_studio_break_between_design_and_boards(studio, monkeypatch, tmp_path, clock):
    if not os.getenv(clock):
        pytest.skip(f"Set {clock} to exercise worker restarts")
    from temporalio.testing import WorkflowEnvironment

    submitted = film.inspect_requests(monkeypatch)
    author, key, assets, scenes = film.start(studio, monkeypatch)
    film.image_plan(author)
    film.control(author, "pause_after_stage", stage=5)
    sessions, rid = author.sessions, author.run_id
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        run.orchestrator = "temporal"
        run.temporal_target = settings.temporal_target
        wake.enqueue(db, run)
    film.approve(author)
    decisions = []

    def storyboard(config, packet, media):
        decisions.append(packet)
        return {"kind": "tool", "tool": film.SHOTS, "arguments": {
            "summary": "蓝调分镜", "scene_id": scenes[0]["id"], "shots": [{
                "title": "阿宁", "description": "阿宁举灯", "duration_sec": 2,
                "subjects": [{"type": "character", "name": "阿宁", "evidence": "阿宁举灯"}],
            }],
        }}

    monkeypatch.setitem(kernel._KERNELS, "mock", storyboard)

    async def wait_for(status):
        until = asyncio.get_running_loop().time() + 70
        while True:
            with sessions() as db:
                run = db.get(ProductionRun, rid)
                task = db.get(ProductionTask, key)
                if (run.status, task.status) == status:
                    return task.state["outline"]
                if (task.status not in ("running", "queued", "waiting_children")
                        or asyncio.get_running_loop().time() > until or len(decisions) > 1):
                    pytest.fail(str((
                        run.status, task.status, task.error, len(decisions),
                        task.state.get("decision_feedback"), task.state.get("steps", [{}])[-1],
                    ))[:800])
            await asyncio.sleep(0.15)

    accelerated = clock == "TEMPORAL_TEST_SERVER"
    if accelerated:
        # The Java time-skipping server cannot expire sticky tasks on worker shutdown.
        # Exercise a cold replay here, and the stock cache on the real dev server below.
        monkeypatch.setattr(
            temporal_worker, "Worker", partial(temporal_worker.Worker, max_cached_workflows=0)
        )
        environment = await WorkflowEnvironment.start_time_skipping(
            test_server_startup_timeout=timedelta(seconds=45),
            test_server_existing_path=os.environ[clock],
        )
    else:
        environment = await WorkflowEnvironment.start_local(
            dev_server_startup_timeout=timedelta(seconds=45),
            dev_server_existing_path=os.environ[clock],
            dev_server_database_filename=str(tmp_path / "director.db"),
        )
    async with environment as env, asyncio.timeout(300):
        async with workers(env.client, sessions, enable_relay=False):
            assert await pump(env.client, sessions) == 1
            handle = env.client.get_workflow_handle(workflow_id(rid))
            paused = await wait_for(("paused", "queued"))
            assert paused["index"] == 5 and set(paused["studio"]["designs"]) == {
                asset["id"] for asset in assets
            }
            assert len(submitted) == 2 and not decisions
            if accelerated:
                started = await env.get_current_time()
                for _ in range(3):
                    await env.sleep(timedelta(days=1))
                    assert (await handle.query(ProductionFlow.progress))["status"] == "paused"
                assert await env.get_current_time() - started >= timedelta(days=3)
            assert paused == await wait_for(("paused", "queued"))

        film.control(author, "revise_stage", stage=6, message="后续镜头使用蓝调")
        film.control(author, "resume")
        assert await pump(env.client, sessions) == 1
        async with workers(env.client, sessions, enable_relay=False):
            resumed = await wait_for(("needs_attention", "waiting_review"))
            assert resumed["studio"]["designs"] == paused["studio"]["designs"]
            serialized = (await handle.fetch_history()).to_json()
            assert "蓝调" not in serialized and "阿宁" not in serialized
            assert len(decisions) == 1 and decisions[0]["answer"] == "后续镜头使用蓝调"
            assert scenes[0]["id"] in str(decisions[0]["outline"])
            assert len(submitted) == 2
            with sessions() as db:
                assert len(db.scalars(select(GenerationJob.id)).all()) == 2
