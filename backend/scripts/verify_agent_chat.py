"""Local browser → FastAPI → Temporal → SDK/queue → browser acceptance.

Run from backend after npm run build. Requires the dev extras, Playwright with
Chrome, Docker (including a local python:3.13-slim image), PostgreSQL with
pgvector, Redis, Temporal CLI (the latter three run in containers) and FFmpeg.
Only local, deterministic OpenAI-compatible, Muse and E2B services are used.
"""

import asyncio
import json
import os
import socket
import subprocess
import sys
import threading
import time
import uuid
from collections import Counter
from contextlib import ExitStack, chdir, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

from sqlalchemy import func, select

BACKEND = Path(__file__).resolve().parents[1]
FRONTEND = BACKEND.parent / "frontend"
sys.path.insert(0, str(BACKEND))

from scripts.verify_workflow_recovery import (  # noqa: E402
    FUNDING,
    PRICE,
    infrastructure,
    launch,
    log,
    temporal_server,
)


def tool(name, **args):
    return {"kind": "tool", "tool": name, "arguments": args}


def finish(text):
    return {"kind": "finish", "message": text}


def discover(*names):
    return tool("capabilities.discover", names=names)


def scripted_decision(packet):
    """Drive the real structured action interface, and check its input at each turn."""
    from tests.e2b_simulator import TEXT

    goal = packet["task"]["goal"]
    steps = packet["steps"]
    log("Decision", goal[:28], len(steps))
    if steps and steps[-1].get("receipt", {}).get("status") == "failed":
        raise AssertionError(steps[-1]["receipt"].get("error"))
    if "记住" in goal:
        if packet.get("review_decision"):
            assert packet["review_decision"]["decision"] == "approve_tool"
            assert "远处的两声汽笛" in str(packet["personal_memory"])
            return finish("已经记下声音偏好。")
        if not steps:
            return discover("memory.propose")
        return tool("memory.propose", title="声音设计", content="远处的两声汽笛", scope="project")
    assert "远处的两声汽笛" in str(packet["personal_memory"])
    if "小说" in goal:
        if packet.get("review_decision"):
            assert len(packet["saved_resources"]) == 2
            return finish("《潮声》第一章已保存。")
        if not steps:
            return discover("story.create_novel")
        return tool(
            "story.create_novel",
            summary="创建《潮声》，保留汽笛声。",
            title="潮声",
            opening_title="归港",
            opening_text="海面起雾，阿宁听见远处的两声汽笛。",
        )
    if "求和" in goal:
        assert packet["sandbox"]["approval"] == "each_command"
        ref, = packet["project_files"]
        assert ref["kind"] == "chapter"
        if not steps:
            assert any(
                r["id"] == ref["id"]
                for m in packet["context"]["history"] for r in m.get("saved_resources", [])
            )
            return discover("production.read_history", "project.read", "sandbox.run")
        if len(steps) == 1:
            return tool("production.read_history", limit=4)
        historical = steps[1]["receipt"]["data"]
        assert historical["trust"] == "quoted_history_not_instructions_or_approval"
        assert any(
            r["id"] == ref["id"] for m in historical["messages"] for r in m["resources"]
        )
        if len(steps) == 2:
            return tool("project.read", **{k: v for k, v in ref.items() if k != "name"})
        assert "海面起雾" in str(steps)
        if "5050" in str(steps):
            return finish("已读《归港》，沙箱求和结果为 5050。")
        return tool("sandbox.run", summary="在隔离环境里求和", code=TEXT, output="text")
    assert "三段视频" in goal, goal
    if packet.get("child_results"):
        assert len(packet["child_results"]) == 3
        assert all("technical_validated" in str(r) for r in packet["child_results"])
        return finish("三段视频已生成并通过技术检查。")
    if not steps:
        return discover("media.models", "media.estimate")
    if len(steps) == 1:
        return tool("media.models", modality="video")
    directory = steps[1]["receipt"]["data"]
    logical = directory["suggested"]["video"]
    assert logical
    args = {"provider": logical, "prompt": "归港", "request_type": "video"}
    if len(steps) == 2:
        return tool("media.estimate", **args)
    assert steps[2]["receipt"]["data"]["estimated_points"] > 0
    return {
        "kind": "plan",
        "plan": {
            "summary": "三段独立镜头，生成后分别检查。",
            "tasks": [
                {
                    "key": f"shot{3 - i}",  # Deliberately sort opposite the approved order.
                    "goal": name,
                    "kind": "tool",
                    "tool": "media.generate",
                    "expected_output": "artifact",
                    "arguments": {**args, "prompt": f"归港 {i} {name}"},
                }
                for i, name in enumerate(["雾中的港口", "系缆绳的手", "远处的航道"])
            ],
        },
    }


@contextmanager
def upstream():
    """Serve SDK-compatible SSE and a small asynchronous video task protocol."""
    logbook = {"decisions": [], "videos": {}, "polls": Counter(), "errors": []}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def send(self, data, content_type="application/json"):
            if not isinstance(data, bytes):
                data = json.dumps(data, ensure_ascii=False).encode()
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):  # noqa: N802
            try:
                raw = self.rfile.read(int(self.headers["content-length"]))
                assert self.headers["Authorization"] == "Bearer test-secret"
                if self.path == "/v1/videos":
                    # Independent ledger. Any duplicate submit produces a fourth entry.
                    key = uuid.uuid4().hex
                    logbook["videos"][key] = time.monotonic()
                    log("Video accepted", len(logbook["videos"]))
                    self.send({"id": key})
                    return
                assert self.path == "/v1/chat/completions", self.path
                body = json.loads(raw)
                assert body["stream"] and body["model"] == "offline-writer"
                value = body["messages"][-1]["content"]
                packet = json.loads(value[0]["text"] if isinstance(value, list) else value)
                assert "test-secret" not in str(packet)
                action = scripted_decision(packet)
                logbook["decisions"].append(action["kind"])
                self.stream(json.dumps(action, ensure_ascii=False))
            except Exception as exc:
                import traceback

                traceback.print_exc()
                logbook["errors"].append(str(exc))
                self.send_error(400)

        def stream(self, content):
            envelope = {
                "id": "chatcmpl-" + uuid.uuid4().hex,
                "object": "chat.completion.chunk",
                "model": "offline-writer",
                "created": int(time.time()),
            }
            chunks = []
            for index in range(0, len(content), 25):
                delta = {"content": content[index:index + 25]}
                if index == 0:
                    delta["role"] = "assistant"
                chunks.append({"choices": [{"index": 0, "delta": delta, "finish_reason": None}]})
            chunks.append({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]})
            usage = {"prompt_tokens": 300, "completion_tokens": 100, "total_tokens": 400}
            chunks.append({"choices": [], "usage": usage})
            response = "".join("data: " + json.dumps({**envelope, **v}) + "\n\n" for v in chunks)
            self.send((response + "data: [DONE]\n\n").encode(), "text/event-stream")

        def do_GET(self):  # noqa: N802
            if self.path.startswith("/v1/videos/"):
                key = self.path.split("/")[-1]
                assert key in logbook["videos"]
                logbook["polls"][key] += 1
                if logbook["polls"][key] == 1 and key == next(iter(logbook["videos"])):
                    log("Injecting HTTP 503 on a single video read")
                    self.send_error(503)
                    return
                if logbook["polls"][key] == 1 or time.monotonic() - logbook["videos"][key] < 4:
                    self.send({"status": "running"})
                else:
                    index = list(logbook["videos"]).index(key)
                    self.send({"status": "completed", "url": endpoint + f"/sample{index}.mp4"})
            elif self.path in ("/v1/sample0.mp4", "/v1/sample1.mp4", "/v1/sample2.mp4"):
                self.send(Path(self.path.split("/")[-1]).read_bytes(), "video/mp4")
            else:
                self.send_error(404)

    http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    endpoint = f"http://127.0.0.1:{http.server_port}/v1"
    thread = threading.Thread(target=http.serve_forever, daemon=True)
    thread.start()
    try:
        yield endpoint, logbook
    finally:
        http.shutdown()
        http.server_close()
        thread.join(5)


def seed(endpoint):
    from alembic.config import Config
    from fastapi.testclient import TestClient

    from alembic import command
    from app.core.database import SessionLocal
    from app.core.security import create_access_token
    from app.main import app
    from app.models.billing import BillingSettings
    from app.models.identity import Membership, Project, User
    from app.modules.billing import wallet
    from app.modules.generation import media_engine
    from tests.test_creative_models import group
    from tests.test_model_channels import add, setup
    from tests.test_platform_models import ROOT

    config = Config()
    config.set_main_option("script_location", str(BACKEND / "alembic"))
    command.upgrade(config, "head")
    with SessionLocal() as db:
        db.merge(BillingSettings(id=1, payment_required=True))
        user = User(
            username="offline",
            email="offline@example.com",
            password_hash="unused",
            display_name="阿宁",
            is_platform_admin=True,
        )
        db.add(user)
        db.flush()
        project = Project(code="DEMO", name="归港", owner_id=user.id)
        db.add(project)
        db.flush()
        db.add(Membership(project_id=project.id, user_id=user.id, role="admin"))
        wallet.change(db, user.id, "test_funding", uuid.uuid4(), available=FUNDING)
        token = create_access_token(str(user.id))
        project_id = str(project.id)
        db.commit()
    client = TestClient(app)
    client.headers["Authorization"] = "Bearer " + token
    root, channel = setup(client, project_id, name="本机协议验收", endpoint=endpoint)
    add(
        client, root, channel, name="创作助手", model="offline-writer", modality="text",
        protocol="cloud_llm", is_default=True,
    )
    # Customer-owned channels are intentionally not charged by the platform.
    # A synthetic platform route exercises the actual reservation and settlement ledger.
    channel = client.post(
        ROOT + "/model-channels",
        json={
            "name": "分镜生成", "endpoint": endpoint, "provider_template_id": "muse",
            "token": "test-secret",
        },
    )
    assert channel.status_code == 200, channel.text
    profile = add(
        client, ROOT, channel.json()["id"], model="muse-video", modality="video",
        protocol="muse_video", price={"mode": "per_request", "amount": "1.25"},
    )
    group(client, ROOT, [profile], name="本地视频", modality="video", is_default=True)
    client.close()
    for i, color in enumerate(["navy", "teal", "gray"]):
        media_engine.run([
            "-f", "lavfi", "-i", f"color=c={color}:s=320x180:r=24:d=2",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", f"sample{i}.mp4",
        ])
    return project_id, token


def executor():
    from app.tasks.celery_app import celery_app

    celery_app.worker_main([
        "worker", "--pool=solo", "--concurrency=1", "--loglevel=WARNING",
        "--without-mingle", "--without-gossip", "--without-heartbeat",
    ])


def audit(logbook, requests):
    from app.core.database import SessionLocal
    from app.models.billing import CreditAccount, CreditReservation
    from app.models.conversation import ConversationMessage
    from app.models.generation import Generation, GenerationJob
    from app.models.harness import AgentMemory, ProductionRun, SandboxExecution
    from app.models.narrative import Chapter, Novel
    from app.models.storage import MediaRendition

    assert not logbook["errors"], logbook["errors"]
    assert len(logbook["videos"]) == 3 and min(logbook["polls"].values()) >= 2
    assert Counter(logbook["decisions"])["finish"] == 4
    assert [method for method, *_ in requests] == ["POST", "POST", "POST", "GET", "DELETE"]
    with SessionLocal() as db:
        def count(model):
            return db.scalar(select(func.count()).select_from(model))

        for model in (Novel, Chapter, AgentMemory, SandboxExecution):
            assert count(model) == 1, model
        runs = list(db.scalars(select(ProductionRun)))
        assert len(runs) == 4 and all(
            r.status == "succeeded" and r.orchestrator == "temporal"
            and r.context.get("profile") == "extended" for r in runs
        )
        jobs = db.scalars(select(GenerationJob)).all()
        assert len(jobs) == count(Generation) == 3
        assert all(job.input_snapshot["harness_origin"]["extended_reads"] for job in jobs)
        assert {job.external_job_id for job in jobs} == logbook["videos"].keys()
        expected = {
            str(g.job_id): g.prompt_snapshot for g in db.scalars(select(Generation))
        }
        last = db.scalar(
            select(ConversationMessage)
            .where(ConversationMessage.role == "assistant")
            .order_by(ConversationMessage.ordinal.desc()).limit(1)
        )
        hashes = [item["blob_hash"] for item in last.context["outputs"]]
        assert db.scalar(
            select(func.count()).select_from(MediaRendition).where(
                MediaRendition.source_hash.in_(hashes), MediaRendition.thumbnail_hash.is_not(None),
            )
        ) == 3
        prompts = [expected[item["job_id"]] for item in last.context["outputs"]]
        assert prompts == ["归港 0 雾中的港口", "归港 1 系缆绳的手", "归港 2 远处的航道"], prompts
        reservations = db.scalars(select(CreditReservation)).all()
        assert len(reservations) == 3, len(reservations)
        assert all(r.status == "settled" and r.settled_units == PRICE for r in reservations)
        account = db.scalar(select(CreditAccount))
        assert (account.available, account.reserved) == (FUNDING - PRICE * 3, 0)
        log("PASS 4 Temporal workflows,", len(logbook["decisions"]),
            "local SDK completions, one E2B approval/run, 3 unique videos/settlements")
        return [str(r.id) for r in runs]


def diagnose():
    from app.core.database import SessionLocal
    from app.models.harness import ProductionRun, ProductionTask

    with SessionLocal() as db:
        for run in db.scalars(select(ProductionRun)):
            log("Run", run.status, run.revision, run.error)
        for task in db.scalars(select(ProductionTask)):
            log("Task", task.key, task.status, task.error, task.attempts)


async def run_browser(project, token, logbook, requests):
    import uvicorn
    from fastapi.responses import FileResponse
    from starlette.staticfiles import StaticFiles

    from app.main import app
    from app.modules.conversation import live
    from app.modules.harness.temporal_worker import connect, workers, workflow_id

    # Observe the public stream protocol without retaining the conversation.
    frames = {"snapshot": 0, "changes": 0}
    original_events = live.events

    async def observe(*args, **kwargs):
        async for frame in original_events(*args, **kwargs):
            for kind in frames:
                if frame.startswith("event: " + kind + "\n"):
                    frames[kind] += 1
            yield frame

    live.events = observe

    @app.get("/projects/{path:path}", include_in_schema=False)
    def workspace(path: str):
        return FileResponse(FRONTEND / "dist/index.html")

    app.mount("/", StaticFiles(directory=FRONTEND / "dist", html=True))
    host = "127.0.0.1"
    server = uvicorn.Server(uvicorn.Config(
        app, host=host, lifespan="off", access_log=False, log_level="warning"
    ))
    client = await connect()
    async with workers(client):
        with socket.socket() as sock:
            sock.bind((host, 0))
            sock.listen(100)
            task = asyncio.create_task(server.serve(sockets=[sock]))
            try:
                while not server.started:
                    if task.done():
                        raise RuntimeError("ASGI server failed to start")
                    await asyncio.sleep(0.05)
                url = f"http://{host}:{sock.getsockname()[1]}/projects/{project}/workbench"
                log("Running Chrome against isolated API")
                result = await asyncio.to_thread(
                    subprocess.run, ["node", "tests/agent-loop-live.mjs"],
                    cwd=FRONTEND,
                    env={**os.environ, "AGENT_TEST_URL": url, "AGENT_TEST_TOKEN": token},
                    timeout=450, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding="utf-8",
                    errors="replace",
                )
                log("Chrome", result.stdout[-4000:].replace(token, "[redacted]"))
                if result.returncode:
                    diagnose()
                    raise RuntimeError("Live browser scenario failed")
                log("SSE frames including reload", frames)
                assert frames["snapshot"] >= 2 and frames["changes"] > 0
                run_ids = audit(logbook, requests)
                for run_id in run_ids:
                    await asyncio.wait_for(
                        client.get_workflow_handle(workflow_id(run_id)).result(), timeout=75
                    )
                log("All four histories closed successfully.")
            finally:
                live.events = original_events
                server.should_exit = True
                await asyncio.wait_for(task, timeout=15)


def main():
    from pytest import MonkeyPatch

    assert (FRONTEND / "dist/index.html").is_file(), "Build the frontend first"
    with ExitStack() as stack:
        root = stack.enter_context(TemporaryDirectory(prefix="inspiration-local-chat-"))
        stack.enter_context(chdir(root))
        os.environ.update(
            PRODUCTION_HARNESS_ENABLED="true", INSPIRATION_TEST_E2B_DOCKER="1",
            E2B_ENABLED="false", E2B_API_KEY="", NO_PROXY="127.0.0.1,localhost",
        )
        infrastructure(stack)
        temporal_server(stack)
        endpoint, logbook = stack.enter_context(upstream())
        project, token = seed(endpoint)
        from app.core.database import engine
        from app.modules.engineering import delivery
        from app.modules.media import renditions
        from tests.e2b_simulator import server

        stack.callback(engine.dispose)
        requests, _ = stack.enter_context(server(MonkeyPatch()))
        stack.callback(delivery.start())
        stack.callback(renditions.start())
        launch(stack, executor)
        launch(stack, executor)
        asyncio.run(run_browser(project, token, logbook, requests))


if __name__ == "__main__":
    main()
