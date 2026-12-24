"""Optional full-stack browser checks against an isolated studio, never a live provider.

Build frontend/dist, set TEST_DATABASE_URL to the local test database and set
TEST_WRITING_BROWSER=1, then run pytest tests/test_writing_browser.py. The
browser scripts use Chrome and Playwright (or PLAYWRIGHT_MODULE).
"""

# ruff: noqa: F811
import json
import os
import socket
import subprocess
import threading
import time
from pathlib import Path

import pytest
import uvicorn
from starlette.exceptions import HTTPException
from starlette.responses import FileResponse, Response
from starlette.staticfiles import StaticFiles

from app.adapters import model_sdk
from app.adapters.assist import cloud_llm, streaming
from app.main import app
from app.modules.narrative import book_import_worker, tool_tasks
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_model_channels import add, setup

FRONTEND = Path(__file__).resolve().parents[2] / "frontend"
pytestmark = pytest.mark.skipif(
    os.getenv("TEST_WRITING_BROWSER") != "1",
    reason="Set TEST_WRITING_BROWSER=1 after building frontend",
)


def preview():
    dist = FRONTEND / "dist"
    static = StaticFiles(directory=dist)

    async def serve(scope, receive, send):
        if scope["path"].startswith(("/api/", "/health", "/ready")):
            return await app(scope, receive, send)
        if "." not in scope["path"].split("/")[-1]:
            return await FileResponse(dist / "index.html")(scope, receive, send)
        try:
            await static(scope, receive, send)
        except HTTPException as exc:
            await Response(status_code=exc.status_code)(scope, receive, send)

    return serve


@pytest.mark.parametrize("suite", ["writing-assistant-live", "writing-stream-live"])
def test_writing_browser(studio, monkeypatch, tmp_path, suite):
    client, sessions, ids = studio
    root, cid = setup(client, ids["project"], name="文字服务")
    add(
        client,
        root,
        cid,
        name="写作模型",
        model="project-writer",
        modality="text",
        protocol="cloud_llm",
        is_default=True,
    )
    add(
        client,
        root,
        cid,
        name="创意编辑",
        model="creative-writer",
        modality="text",
        protocol="cloud_llm",
    )
    monkeypatch.setattr(tool_tasks, "SessionLocal", sessions)

    def fake_chat(system, user, *args, **kwargs):
        context = json.loads(
            user.split("【正文、范围与参考资料(JSON)】\n", 1)[1].split("\n\n【最近对话】", 1)[0]
        )
        issue = user.rsplit("【用户本次指令】", 1)[-1]
        selection = context.get("selected")
        is_selection = bool(selection)
        text = "薄雾掠过码头。" if is_selection else "灯塔熄灭后的第三秒，海面传来一声汽笛。"
        title = "润色选段" if is_selection else "灯塔熄灭之后"
        answer = (
            "保留原来的**叙事视角**，把这一刻交给声音和画面。"
            if is_selection
            else "让汽笛声先打破沉默，给**守塔人**一个回头的理由。"
        )
        ops = [{"op": "write_passage", "text": text}] if selection is not None else []
        if "fields" in context:
            title = "补充人物设定"
            ops = [
                {
                    "op": "set_field",
                    "field": "summary",
                    "value": "白天看守灯塔，夜里修理停在港口的小船。",
                }
            ]
            answer = "补充了守塔人和**港口**的联系。"
        if "长回复" in issue or "停止这条" in issue or "断线" in issue or "说明理由" in issue:
            answer = (
                "这是**第一版建议**，先把冲突落在人物的动作里。\n\n"
                + "\n\n".join(
                    "第"
                    + str(i + 1)
                    + "段，灯塔的守夜人望向雾里。新来的渡船没有鸣笛，他却听见船上有人叫自己的名字。"
                    for i in range(11)
                )
                + "\n\n最后一段已经核对。"
            )
            ops = []
        if "不要发结果" in issue:
            raise ValueError("synthetic-failure")
        payload = json.dumps(
            dict(reply=answer, summary=title, ops=ops, needs_clarification=False),
            ensure_ascii=False,
        )

        def chunks():
            step = 18 if len(answer) > 200 else 12
            if "停止这条" in issue:
                time.sleep(0.8)  # Keep the pre-token waiting state observable.
            for i in range(0, len(payload), step):
                time.sleep(0.16 if len(answer) > 200 else 0.058)
                yield {"choices": [{"delta": {"content": payload[i : i + step]}}]}
            yield {"choices": [{"delta": {}, "finish_reason": "stop"}]}

        return streaming.read_sdk_completion(chunks())[0]

    monkeypatch.setattr(cloud_llm, "_chat", fake_chat)

    def no_external_model(*args, **kwargs):
        raise AssertionError("Only the local test provider may be used.")

    monkeypatch.setattr(model_sdk, "sdk", no_external_model)
    # On Windows the system ephemeral range may contain ports Chrome blocks,
    # such as 1720. Hold the chosen high loopback port until uvicorn takes it.
    sock = socket.socket()
    for port in range(42100, 42200):
        try:
            sock.bind(("127.0.0.1", port))
            break
        except OSError:
            continue
    else:
        sock.close()
        pytest.fail("No free local writing preview port")
    config = uvicorn.Config(
        preview(), lifespan="off", ws="none", log_level="error", access_log=False
    )
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    done = threading.Event()

    def work():
        while not done.wait(0.1):
            tool_tasks.run_once()
            book_import_worker.run_once(sessions)

    worker = threading.Thread(target=work, daemon=True)
    worker.start()
    try:
        for _ in range(100):
            if server.started:
                break
            time.sleep(0.05)
        assert server.started, "Local test server did not start"
        session = tmp_path / "session.json"
        session.write_text(
            json.dumps(
                dict(
                    base=f"http://127.0.0.1:{port}",
                    project=ids["project"],
                    token=client.headers["Authorization"].split()[-1],
                )
            ),
            encoding="utf8",
        )
        env = {**os.environ, "TEST_ISOLATED_PREVIEW": "1", "WRITING_TEST_SESSION": str(session)}
        subprocess.run(
            ["node", "tests/" + suite + ".mjs"],
            env=env,
            cwd=FRONTEND,
            timeout=220,
            check=True,
        )
    finally:
        (tmp_path / "session.json").unlink(missing_ok=True)
        done.set()
        worker.join(timeout=12)
        server.should_exit = True
        thread.join(timeout=8)
        sock.close()
