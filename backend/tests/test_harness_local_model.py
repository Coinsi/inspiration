"""Opt in to real CPU inference against a local GGUF, without a configured provider."""
# ruff: noqa: F811

import asyncio
import os
import secrets
import socket
import subprocess
import time
import uuid
from datetime import timedelta
from pathlib import Path

import httpx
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
    executable = Path(os.environ["HARNESS_LLAMA_SERVER"]).resolve(strict=True)
    model = Path(os.environ["HARNESS_GGUF"]).resolve(strict=True)
    assert executable.is_file() and model.is_file()
    assert model.suffix.lower() == ".gguf"
    for name in ("http_proxy", "https_proxy", "all_proxy"):
        monkeypatch.delenv(name, raising=False)
        monkeypatch.delenv(name.upper(), raising=False)
    monkeypatch.setenv("LITELLM_LOCAL_MODEL_COST_MAP", "True")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    key = secrets.token_hex(24)
    command = [
        str(executable), "--model", str(model), "--host", "127.0.0.1", "--port", str(port),
        "--offline", "--alias", "local-writer", "--api-key", key, "--no-webui", "--no-mmproj",
        "--device", "none", "--n-gpu-layers", "0", "--no-op-offload", "--parallel", "1",
        "--threads", "3", "--threads-batch", "4", "--poll", "0", "--ctx-size", "16384",
        "--cache-ram", "0", "--seed", "123", "--temp", "0", "--reasoning", "off",
    ]
    env = {
        k: v for k, v in os.environ.items()
        if k.upper() in {"PATH", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE", "LANG"}
    }
    with (tmp_path / "local-inference.log").open("wb") as log:
        process = subprocess.Popen(
            command, env=env, cwd=tmp_path, stdout=log, stderr=subprocess.STDOUT,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        try:
            deadline = time.monotonic() + 150
            with httpx.Client(timeout=4, trust_env=False) as api:
                while True:
                    assert process.poll() is None, "Local model failed to start"
                    assert time.monotonic() < deadline, "Local model did not become ready"
                    try:
                        if api.get(origin + "/health").is_success:
                            break
                    except httpx.TransportError:
                        pass
                    time.sleep(0.5)
            print("Local CPU model ready", model.name, model.stat().st_size, flush=True)
            yield origin + "/v1", key
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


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
    from app.modules.harness import kernel

    infer = kernel.cloud

    def observed(config, packet, media):
        selected = kernel.system_for(packet, media)
        group = next((k for k, v in vars(kernel).items() if k.endswith("SYSTEM") and v is selected))
        print("Contract", group, [tool["name"] for tool in packet.get("tools", [])], flush=True)
        decision = infer(config, packet, media)
        action = decision.action
        keys = {"kind", "tool", "arguments", "name", "function", "type", "message", "artifacts"}
        print("Action", type(action).__name__,
              sorted(keys.intersection(action)) if isinstance(action, dict) else [], flush=True)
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
