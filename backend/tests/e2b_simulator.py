"""Loopback-only E2B protocol probe. Only the hardcoded programs may run in Docker."""

import base64
import json
import os
import subprocess
import threading
from contextlib import contextmanager
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

from app.adapters import e2b_runner
from app.core.config import settings

TEXT = "from pathlib import Path\nPath('result.txt').write_text(str(sum(range(101))))"
IMAGE = "from pathlib import Path\nPath('result.png').write_bytes(Path('input_1.png').read_bytes())"


PASSAGE = (
    "from pathlib import Path\n"
    "n = Path('input_1.txt').read_text(encoding='utf-8').count('信物')\n"
    "Path('result.txt').write_text(str(n))"
)


def run_sample(files):
    program = files["agent.py"].decode()
    if program not in {TEXT, IMAGE, PASSAGE}:
        raise AssertionError("Not a fixed sandbox fixture")
    if os.environ.get("INSPIRATION_TEST_E2B_DOCKER") != "1":
        if program == PASSAGE:
            return str(files["input_1.txt"].decode("utf-8").count("信物")).encode()
        return b"5050" if program == TEXT else files["input_1.png"]
    name = "input_1.txt" if program == PASSAGE else "input_1.png"
    # No host mounts, network, elevated permissions or persistent writes.
    script = (
        "import pathlib,sys,base64\n"
        "source=sys.stdin.buffer.read()\n"
        f"pathlib.Path('{name}').write_bytes(base64.b64decode(source))\n"
        + program
        + "\nsys.stdout.buffer.write(pathlib.Path('"
        + ("result.png" if program == IMAGE else "result.txt")
        + "').read_bytes())"
    )
    return subprocess.run(
        [
            "docker",
            "run",
            "--pull=never",
            "--rm",
            "-i",
            "--network=none",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--user=65534:65534",
            "--memory=128m",
            "--cpus=1",
            "--pids-limit=32",
            "--read-only",
            "--tmpfs=/tmp:rw,nosuid,noexec,nodev,size=32m,mode=1777",
            "-w",
            "/tmp",
            "python:3.13-slim",
            "python3",
            "-I",
            "-B",
            "-c",
            script,
        ],
        input=base64.b64encode(files.get(name, b"")),
        capture_output=True,
        check=True,
        timeout=25,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ).stdout


def frame(value, flags=0):
    raw = json.dumps(value).encode()
    return bytes([flags]) + len(raw).to_bytes(4, "big") + raw


@contextmanager
def server(monkeypatch):
    from e2b import Sandbox

    requests = []
    files = {}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def body(self):
            if self.headers.get("Transfer-Encoding") == "chunked":
                data = bytearray()
                while size := int(self.rfile.readline(), 16):
                    data.extend(self.rfile.read(size))
                    self.rfile.read(2)
                self.rfile.read(2)
                return bytes(data)
            return self.rfile.read(int(self.headers.get("Content-Length", 0)))

        def reply(self, code, data=b"", mime="application/json"):
            raw = data if isinstance(data, bytes) else json.dumps(data).encode()
            self.send_response(code)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def respond(self):
            parsed = urlsplit(self.path)
            body = self.body()
            requests.append((self.command, parsed.path, dict(self.headers), body))
            if (self.command, parsed.path) == ("POST", "/v2/sandboxes"):
                self.reply(
                    201,
                    {
                        "sandboxID": "test-only",
                        "templateID": "local",
                        "clientID": "test",
                        "envdVersion": "0.5.9",
                        "envdAccessToken": "envd-local",
                        "trafficAccessToken": "traffic-local",
                    },
                )
            elif (self.command, parsed.path) == ("DELETE", "/sandboxes/test-only"):
                self.reply(204)
            elif parsed.path == "/files":
                path = parse_qs(parsed.query)["path"][0]
                filename = path.split("/")[-1]
                if self.command == "GET":
                    self.reply(200, files[filename], "application/octet-stream")
                    return
                mime = self.headers["Content-Type"]
                if "multipart/form-data" in mime:
                    message = BytesParser(policy=policy.default).parsebytes(
                        f"Content-Type: {mime}\r\n\r\n".encode() + body
                    )
                    body = next(message.iter_parts()).get_payload(decode=True)
                files[filename] = body
                self.reply(200, [{"name": filename, "type": "file", "path": path}])
            elif parsed.path == "/process.Process/Start":
                assert e2b_runner.COMMAND.encode() in body, body[:300]
                name = "result.png" if files["agent.py"] == IMAGE.encode() else "result.txt"
                files[name] = run_sample(files)
                self.reply(
                    200,
                    frame({"event": {"start": {"pid": 21}}})
                    + frame({"event": {"end": {"exitCode": 0, "exited": True}}})
                    + frame({}, 2),
                    "application/connect+json",
                )
            else:
                self.reply(400, {"message": "Unexpected SDK route"})

        do_POST = do_DELETE = do_GET = respond

    http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    endpoint = "http://127.0.0.1:" + str(http.server_port)
    thread = threading.Thread(target=http.serve_forever, daemon=True)
    thread.start()
    real = Sandbox.create

    def create(**kwargs):
        assert kwargs["api_key"] == "loopback-test-only"
        assert kwargs["debug"] is False and kwargs["secure"] is True
        return real(**kwargs, api_url=endpoint, sandbox_url=endpoint, http_version="1.1")

    try:
        with monkeypatch.context() as local:
            local.setattr(settings, "e2b_enabled", True)
            local.setattr(settings, "e2b_api_key", "loopback-test-only")
            local.setattr(settings, "e2b_daily_limit", 10)
            local.setattr(Sandbox, "create", staticmethod(create))
            local.setenv("E2B_API_URL", endpoint)
            local.setenv("E2B_SANDBOX_URL", endpoint)
            local.setenv("NO_PROXY", "127.0.0.1,localhost")
            yield requests, files
    finally:
        http.shutdown()
        http.server_close()
        thread.join(timeout=2)
