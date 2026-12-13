"""Loopback-only llama.cpp fixture shared by API and Chrome acceptance."""

import os
import secrets
import socket
import subprocess
import time
from contextlib import contextmanager
from pathlib import Path

import httpx


@contextmanager
def start_writer(tmp_path, monkeypatch, *, port=None, key=None):
    executable = Path(os.environ["HARNESS_LLAMA_SERVER"]).resolve(strict=True)
    model = Path(os.environ["HARNESS_GGUF"]).resolve(strict=True)
    assert executable.is_file() and model.is_file()
    assert model.suffix.lower() == ".gguf"
    for name in ("http_proxy", "https_proxy", "all_proxy"):
        monkeypatch.delenv(name, raising=False)
        monkeypatch.delenv(name.upper(), raising=False)
    monkeypatch.setenv("LITELLM_LOCAL_MODEL_COST_MAP", "True")
    if port is None:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    key = key or secrets.token_hex(24)
    command = [
        str(executable), "--model", str(model), "--host", "127.0.0.1", "--port", str(port),
        "--offline", "--alias", "local-writer", "--api-key", key, "--no-webui", "--no-mmproj",
        "--device", "none", "--n-gpu-layers", "0", "--no-op-offload", "--parallel", "1",
        "--threads", "3", "--threads-batch", "4", "--poll", "0", "--ctx-size", "16384",
        "--cache-ram", "0", "--seed", "123", "--temp", "0", "--reasoning", "off",
    ]
    if any(int(os.getenv(name, "0")) > 120 for name in (
        "HARNESS_APPROVAL_SECONDS", "HARNESS_ACCEPTED_SECONDS",
    )):
        # Release the model during long waits. The last turn must
        # reconstruct its context entirely from persisted production receipts.
        command.extend(["--sleep-idle-seconds", "90"])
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
