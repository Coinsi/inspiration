"""Offline speech model identity across process restarts and delayed requests."""

import base64
import hashlib
import importlib.util
import io
import sys
import wave
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient


@pytest.fixture
def asr(monkeypatch, tmp_path):
    monkeypatch.setenv("ASR_TOKEN", "")
    monkeypatch.setenv("ASR_MODEL", str(tmp_path))
    monkeypatch.delenv("ASR_MODEL_REVISION", raising=False)
    path = Path(__file__).parents[2] / "services/transcriber/app.py"
    spec = importlib.util.spec_from_file_location("isolated_transcriber", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    for name in module.SMALL:
        (tmp_path / name).write_bytes(name.encode())
    return module


def test_only_verified_small_bundle_retains_old_key(asr, tmp_path, monkeypatch):
    key = asr.identity()[1]
    assert key.startswith("faster-whisper@sha256-") and str(tmp_path) not in key
    (tmp_path / "tokenizer.json").write_bytes(b"updated tokenizer")
    with TestClient(asr.app) as client:
        failure = client.get("/health")
        assert failure.status_code == 503 and str(tmp_path) not in failure.text
    asr.snapshot = None
    assert asr.identity()[1] != key
    monkeypatch.setattr(asr, "SMALL", {
        name: hashlib.sha256((tmp_path / name).read_bytes()).hexdigest() for name in asr.SMALL
    })
    asr.snapshot = None
    assert asr.identity()[1] == "whisper-small@" + asr.DEFAULT_REVISION + ":int8:v1"


def test_missing_tokenizer_never_uses_vendor_fallback(asr, tmp_path):
    (tmp_path / "tokenizer.json").unlink()
    with TestClient(asr.app) as client:
        assert client.get("/health").status_code == 503
    assert asr.model is None


def test_only_resolve_offline_revision_for_model_id(asr, tmp_path, monkeypatch):
    lookups = []

    def resolve(model, **options):
        lookups.append((model, options))
        return tmp_path

    monkeypatch.setattr(asr, "MODEL", "example/synthetic")
    monkeypatch.setattr(asr, "REVISION", "frozen")
    monkeypatch.setitem(
        sys.modules, "faster_whisper.utils", SimpleNamespace(download_model=resolve)
    )
    asr.identity()
    asr.identity()
    assert lookups == [("example/synthetic", {"revision": "frozen", "local_files_only": True})]


def test_late_audio_for_old_model_never_reaches_decoder(asr):
    audio = io.BytesIO()
    with wave.open(audio, "wb") as wav:
        wav.setparams((1, 2, 16000, 0, "NONE", "none"))
        wav.writeframes(bytes(3200))
    with TestClient(asr.app) as client:
        body = {"audio": base64.b64encode(audio.getvalue()).decode(), "language": "zh"}
        result = client.post("/transcribe", json=body, headers={"X-Inspiration-ASR-Model": "old"})
        assert result.status_code == 409
        assert asr.model is None


def test_redirect_does_not_resolve_a_different_recognizer_or_forward_credentials(monkeypatch):
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread

    from app.core.config import settings
    from app.core.errors import ProviderError
    from app.modules.transcription import service

    visits = []

    class Listener(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):  # noqa: N802
            visits.append(self.path)
            self.send_response(302 if self.path == "/health" else 204)
            self.send_header("Location", "/replaced")
            self.end_headers()

    with ThreadingHTTPServer(("127.0.0.1", 0), Listener) as server:
        endpoint = f"http://127.0.0.1:{server.server_port}"
        monkeypatch.setattr(settings, "transcriber_url", endpoint)
        monkeypatch.setattr(settings, "transcriber_token", "synthetic")
        monkeypatch.setenv("no_proxy", "127.0.0.1")
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with pytest.raises(ProviderError):
                service.inference("/health")
            assert visits == ["/health"]
        finally:
            server.shutdown()
            thread.join(timeout=3)
