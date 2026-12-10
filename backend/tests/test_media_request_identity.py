# ruff: noqa: F811
import uuid
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from sqlalchemy import func, select

from app.adapters.generation.mock import MockProvider
from app.models.generation import Generation, GenerationJob
from app.modules.generation import media_engine
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def test_concurrent_asset_requests_share_one_job(studio, monkeypatch):
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    asset = post_ok(client, root + "/assets", {"name": "prop", "type": "prop"})
    payload = {
        "provider": "mock",
        "prompt_override": "same object",
        "request_key": str(uuid.uuid4()),
    }
    calls = []
    original = MockProvider.submit

    def submit(self, req):
        calls.append(req.request_type)
        return original(self, req)

    monkeypatch.setattr(MockProvider, "submit", submit)
    sync = Barrier(2)

    def send(_):
        sync.wait(timeout=8)
        return post_ok(client, root + f"/assets/{asset['id']}/generate", payload)

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = pool.map(send, range(2))
    assert "succeeded" in (first["status"], second["status"])
    assert first["id"] == second["id"] and len(calls) == 1
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == 1
        assert db.scalar(select(func.count()).select_from(Generation)) == 1
    path = root + f"/shots/{ids['shot']}/generate"
    first, second = post_ok(client, path, payload), post_ok(client, path, payload)
    assert first["id"] == second["id"] and len(calls) == 2


def test_duplicate_upload_refinement_and_render_reuse_the_output(studio, monkeypatch):
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    file = {"file": ("source.png", media_engine.mock_image(), "image/png")}
    url = root + f"/media/shot/{ids['shot']}/upload"
    first, second = [client.post(url, files=file).json() for _ in range(2)]
    assert first["output_blob_hash"] == second["output_blob_hash"] and first["id"] == second["id"]
    url = root + f"/generations/{first['id']}/refine"
    a, b = [post_ok(client, url, {"crop": [0, 0, 0.5, 1], "rotate": 90}) for _ in range(2)]
    assert a["status"] == b["status"] == "succeeded" and a["id"] == b["id"]
    timeline = post_ok(client, root + "/timelines", {"name": "Replay check"})
    base = root + f"/timelines/{timeline['id']}"
    assert (
        client.put(
            base + "/items",
            json={
                "items": [
                    {"shot_id": ids["shot"], "generation_id": first["id"], "duration_ms": 1000}
                ]
            },
        ).status_code
        == 200
    )
    a, b = [post_ok(client, base + "/render", {"height": 720}) for _ in range(2)]
    assert a["status"] == b["status"] == "succeeded" and a["id"] == b["id"]


def test_redelivered_retry_after_quick_child_failure(studio, monkeypatch):
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    calls = []

    def reject(self, req):
        calls.append(1)
        raise ValueError("mock rejection")

    monkeypatch.setattr(MockProvider, "submit", reject)
    body = {"provider": "mock", "request_key": str(uuid.uuid4()), "prompt_override": "original"}
    job = post_ok(client, root + "/workbench/generate", body)
    assert job["status"] == "failed"
    path = root + f"/jobs/{job['id']}/retry"
    key = {"request_key": str(uuid.uuid4())}
    a, b = post_ok(client, path, key), post_ok(client, path, key)
    assert a["status"] == b["status"] == "failed" and a["id"] == b["id"]
    assert a["input_snapshot"]["retry_of"] == b["input_snapshot"]["retry_of"] == job["id"]
    assert len(calls) == 2
