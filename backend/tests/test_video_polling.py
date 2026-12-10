"""Multiple videos share a single worker slot without sharing a provider submission."""
import io
import urllib.request
import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import func, select

from app.adapters.generation.provider_media import JsonMedia
from app.core.config import settings
from app.core.errors import ProviderError
from app.models.engineering import EngineeringDelivery
from app.models.generation import Generation, GenerationJob
from app.modules.engineering import delivery
from app.modules.generation import jobs
from tests.test_generation_receipt_recovery import make_poll_due
from tests.test_media_workflow import changing_video, studio  # noqa: F401
from tests.test_model_channels import add, setup


def test_single_worker_submits_all_videos_before_polling(studio, changing_video, monkeypatch):  # noqa: F811
    client, sessions, ids = studio
    monkeypatch.setattr(settings, "celery_eager", False)
    monkeypatch.setattr(delivery, "SessionLocal", sessions)
    messages, submissions, polls = [], [], []
    states = {}

    def publish(job, *, receipt_only=False):
        messages.append((job.id, receipt_only))

    def upstream(adapter, method, path, **kwargs):
        if method == "POST":
            task = str(len(submissions) + 1)
            submissions.append(task)
            return {"id": task}
        task = path.rsplit("/", 1)[-1]
        polls.append(task)
        if states.get(task) == "offline":
            raise ProviderError("temporary network failure")
        if states.get(task) == "done":
            return {"status": "completed", "url": "https://media.example/video.mp4"}
        return {"status": states.get(task, "in_progress")}

    monkeypatch.setattr(delivery, "publish", publish)
    monkeypatch.setattr(JsonMedia, "_request", upstream)
    monkeypatch.setattr(urllib.request, "urlopen", lambda url, timeout: io.BytesIO(changing_video))
    root, cid = setup(client, ids["project"], provider_template_id="muse")
    model = add(client, root, cid, model="muse-video", modality="video", protocol="muse_video")
    job_ids = []
    for index in range(3):
        response = client.post(root + "/workbench/generate", json={
            "request_key": str(uuid.uuid4()), "provider": model["provider_name"],
            "request_type": "video", "prompt_override": f"镜头 {index + 1}",
        })
        assert response.status_code == 200, response.text
        assert response.json()["status"] == "pending"
        job_ids.append(uuid.UUID(response.json()["id"]))

    def execute(jid, receipt_only):
        with sessions() as db:
            jobs.execute(db, jid, receipt_only=receipt_only)

    assert delivery.pump() == 3
    for jid, receipt_only in messages:
        assert not receipt_only
        execute(jid, receipt_only)
        execute(jid, False)  # Broker duplicated the initial delivery.
    assert len(submissions) == 3 and not polls
    messages.clear()
    assert delivery.pump() == 3 and all(receipt for _, receipt in messages)
    early, later, canceled = job_ids
    with sessions() as db:
        handles = {jid: db.get(GenerationJob, jid).external_job_id for jid in job_ids}
        assert len(set(handles.values())) == 3
        assert all(db.get(GenerationJob, jid).status == "running" for jid in job_ids)
    # Already accepted by the provider for three days, including a legacy 20-minute deadline.
    with sessions() as db:
        job = db.get(GenerationJob, early)
        past = (datetime.now(UTC) - timedelta(days=3)).timestamp()
        receipt = {**job.routing_state["poll_receipt"], "deadline": past + 1200, "started_at": past}
        job.routing_state = {**job.routing_state, "poll_receipt": receipt}
        db.commit()
    from app.modules.conversation import media_progress

    states[handles[early]] = "queued"
    execute(early, True)
    with sessions() as db:
        assert (
            media_progress.project("video", job=db.get(GenerationJob, early))["phase"] == "queued"
        )
    with sessions() as db:
        make_poll_due(db, early)
    states[handles[early]] = "in_progress"
    execute(early, True)
    with sessions() as db:
        assert (
            media_progress.project("video", job=db.get(GenerationJob, early))["phase"]
            == "generating"
        )
    with sessions() as db:
        make_poll_due(db, early)
    states[handles[early]] = "offline"
    execute(early, True)
    states[handles[later]] = "done"
    execute(later, True)
    execute(later, True)  # A late receipt message after finalization.
    assert client.post(root + f"/jobs/{canceled}/cancel").status_code == 200
    execute(canceled, True)
    with sessions() as db:
        assert db.get(GenerationJob, later).status == "succeeded"
        assert db.get(GenerationJob, early).status == "running"
        assert db.get(GenerationJob, canceled).status == "canceled"
        job = db.get(GenerationJob, early)
        make_poll_due(db, early)
        assert delivery.claim(db, job, receipt_only=True)
        row = db.get(EngineeringDelivery, early)
        row.lease_expires_at = datetime.now(UTC) - timedelta(seconds=1)
        db.commit()

    assert delivery.recover_expired() == 1
    messages.clear()
    assert delivery.pump() == 1 and messages == [(early, True)]
    states[handles[early]] = "done"
    execute(*messages[0])
    with sessions() as db:
        assert db.get(GenerationJob, early).status == "succeeded"
        assert db.scalar(select(func.count()).select_from(Generation)) == 2
    assert len(submissions) == 3
    assert polls.count(handles[later]) == 1 and handles[canceled] not in polls
