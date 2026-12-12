"""Stable HTTP identities, source authorization, and release of all locks on health I/O."""

# ruff: noqa: F811
import uuid
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from sqlalchemy import func, select

from app.models.identity import Membership
from app.models.library import LibraryMedia
from app.models.transcription import TranscriptionRequest, TranscriptionRun
from app.modules.transcription import service, worker
from tests import test_harness_transcription_tools as protocol
from tests.test_harness_transcription_tools import register  # noqa: F401
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def key():
    return str(uuid.uuid4())


def test_replay_does_not_repeat_cancel_retry_save_or_superseded_publication(studio, monkeypatch):
    client, sessions, ids = studio
    *_, args = protocol.setup(studio)
    url = f"/api/v1/projects/{ids['project']}/transcriptions"
    held = []

    def health(path):
        assert path == "/health"
        held.append(sessions.kw["bind"].pool.checkedout())
        with sessions() as db:
            db.execute(select(LibraryMedia.id).with_for_update(nowait=True))
            db.execute(select(TranscriptionRun.id).with_for_update(nowait=True))
        return {"model_key": "asr-v1"}

    monkeypatch.setattr(service, "inference", health)
    start = {"version_id": args["version_id"], "new_run": True, "request_key": key()}
    created = post_ok(client, url, start)
    path = url + "/" + created["id"]
    cancel = {"action": "cancel", "request_key": key()}
    retry = {"action": "retry", "request_key": key()}
    assert post_ok(client, path + "/control", cancel)["status"] == "canceled"
    assert post_ok(client, path + "/control", cancel)["status"] == "canceled"
    assert post_ok(client, path + "/control", retry)["status"] == "queued"
    assert post_ok(client, path + "/control", cancel)["status"] == "queued"
    with sessions.begin() as db:
        db.get(TranscriptionRun, uuid.UUID(created["id"])).status = "failed"
    assert post_ok(client, path + "/control", retry)["status"] == "failed"
    with sessions.begin() as db:
        db.get(TranscriptionRun, uuid.UUID(created["id"])).status = "ready"
    save = {
        "revision": 0, "request_key": key(),
        "cues": [{"id": key(), "start_ms": 0, "end_ms": 900, "text": "码头"}],
    }
    for _ in range(2):
        response = client.put(path, json=save)
        assert response.status_code == 200 and response.json()["revision"] == 1
    assert client.put(path, json={**save, "cues": []}).status_code == 409
    publish = {"request_key": key(), "revision": 1}
    for _ in range(2):
        assert post_ok(client, path + "/publish", publish) == {"published": 1, "revision": 1}

    assert post_ok(client, url, start)["id"] == created["id"]
    assert client.post(url, json={**start, "language": "ja"}).status_code == 409
    assert client.post(url, json={**start, "request_key": retry["request_key"]}).status_code == 409
    other = post_ok(client, url, {**start, "request_key": key()})
    assert created["id"] != other["id"]
    assert held == [0, 0, 0]
    with sessions.begin() as db:
        db.get(TranscriptionRun, uuid.UUID(other["id"])).status = "ready"
    post_ok(client, url + "/" + other["id"] + "/publish", {"revision": 0})
    assert client.post(path + "/publish", json=publish).status_code == 409
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(TranscriptionRequest)) == 6
        assert db.scalar(select(func.count()).select_from(TranscriptionRun)) == 2
        assert db.get(TranscriptionRun, uuid.UUID(other["id"])).published_revision == 0
        assert db.get(TranscriptionRun, uuid.UUID(created["id"])).published_revision is None


def test_create_rechecks_the_request_after_unlocked_concurrent_probes(studio, monkeypatch):
    client, sessions, ids = studio
    *_, args = protocol.setup(studio)
    barrier = Barrier(2, timeout=90)

    def health(_):
        barrier.wait()
        return {"model_key": "v1"}

    monkeypatch.setattr(service, "inference", health)
    url = f"/api/v1/projects/{ids['project']}/transcriptions"
    start = {"version_id": args["version_id"], "new_run": True, "request_key": key()}
    with ThreadPoolExecutor(max_workers=2) as pool:
        calls = [pool.submit(post_ok, client, url, start) for _ in range(2)]
        results = [call.result() for call in calls]
    assert results[0]["id"] == results[1]["id"]
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(TranscriptionRequest)) == 1
        assert db.scalar(select(func.count()).select_from(TranscriptionRun)) == 1


def test_removed_editor_cannot_start_after_a_delayed_model_probe(studio, monkeypatch):
    client, sessions, ids = studio
    *_, args = protocol.setup(studio)

    def revoke(_):
        with sessions.begin() as db:
            db.delete(db.scalars(select(Membership)).one())
        return {"model_key": "v1"}

    monkeypatch.setattr(service, "inference", revoke)
    url = f"/api/v1/projects/{ids['project']}/transcriptions"
    start = {"version_id": args["version_id"], "request_key": key()}
    assert client.post(url, json=start).status_code == 403
    with sessions() as db:
        assert not db.scalar(select(TranscriptionRequest))
        assert not db.scalar(select(TranscriptionRun))


def test_initially_offline_recognizer_can_recover_without_losing_its_pin(studio, monkeypatch):
    client, _, _ = studio
    sessions, ids, run_id, _, _, _, tid = protocol.start(studio, monkeypatch)
    monkeypatch.setattr(worker, "SessionLocal", sessions)
    monkeypatch.setattr(service, "inference", lambda path: {})
    worker.process(tid)
    with sessions() as db:
        failed = db.get(TranscriptionRun, tid)
        assert failed.status == "failed" and failed.model_key == service.DEFERRED_MODEL_KEY
        grant = failed.execution_snapshot
    calls = protocol.simulated_protocol(monkeypatch, sessions, run_id)
    url = f"/api/v1/projects/{ids['project']}/transcriptions/{tid}/control"
    retry = {"action": "retry", "request_key": key()}
    assert post_ok(client, url, retry)["status"] == "queued"
    assert not calls
    worker.process(tid)
    assert post_ok(client, url, retry)["status"] == "ready"
    assert calls == ["health", 1000]
    with sessions() as db:
        ready = db.get(TranscriptionRun, tid)
        assert ready.model_key == "simulated-asr-protocol-v1"
        assert ready.execution_snapshot == grant and ready.completed == 1
