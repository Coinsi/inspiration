# ruff: noqa: F811
import uuid
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import event, func, select

from app.adapters.contracts import GenerationResult
from app.adapters.generation.mock import MockProvider
from app.models.engineering import EngineeringDelivery
from app.models.generation import Generation, GenerationJob
from app.modules.engineering import delivery
from app.modules.generation import jobs, workbench
from tests.test_generation_billing import account, configure
from tests.test_generation_receipt_recovery import make_poll_due, non_eager
from tests.test_harness_context import context as project_context
from tests.test_media_workflow import changing_video, studio  # noqa: F401


@contextmanager
def count_reads(db):
    statements = []
    engine = db.get_bind()

    def record(_conn, _cursor, statement, *_args):
        if statement.lstrip().upper().startswith("SELECT"):
            statements.append(statement)

    event.listen(engine, "before_cursor_execute", record)
    try:
        yield statements
    finally:
        event.remove(engine, "before_cursor_execute", record)


def paid_job(studio, monkeypatch):
    model = configure(studio)
    _, sessions, ids = non_eager(studio, monkeypatch)
    body = workbench.Create(
        request_key=uuid.uuid4(), provider=model["provider_name"], prompt_override="paid"
    )
    with sessions() as db:
        jid = workbench.create_job(db, project_context(db, ids), body).id
        db.commit()
    return sessions, jid


def test_stale_delivery_cannot_overwrite_completed_paid_job(studio, monkeypatch):
    sessions, jid = paid_job(studio, monkeypatch)
    with sessions() as stale, sessions() as winner:
        pending = stale.get(GenerationJob, jid)
        assert pending.status == "pending"
        jobs.execute(winner, jid)
        assert winner.get(GenerationJob, jid).status == "succeeded"
        jobs.execute(stale, jid)
    with sessions() as db:
        assert db.get(GenerationJob, jid).status == "succeeded"
        assert db.scalar(select(func.count()).select_from(Generation)) == 1
    assert account(studio) == (875, 0)


def test_stale_receipt_cannot_bypass_poll_delay(studio, monkeypatch):
    sessions, jid = paid_job(studio, monkeypatch)
    calls = []

    def queued(*_):
        calls.append("poll")
        return GenerationResult.in_progress("queued")

    monkeypatch.setattr(MockProvider, "poll", queued)
    with sessions() as db, sessions() as stale:
        jobs.execute(db, jid)
        make_poll_due(db, jid)
        due = stale.get(EngineeringDelivery, jid)
        assert due.poll_not_before < datetime.now(UTC)
        with count_reads(db) as reads:
            jobs.execute(db, jid, receipt_only=True)
        jobs.execute(stale, jid, receipt_only=True)
    assert len(reads) <= 12, len(reads)
    assert calls == ["poll", "poll"]
    assert account(studio) == (875, 125)


def test_recover_expired_in_one_batch_without_waiting_for_locked_jobs(studio, monkeypatch):
    _, sessions, ids = non_eager(studio, monkeypatch)
    jids = [uuid.uuid4() for _ in range(32)]
    now = datetime.now(UTC)
    with sessions() as db:
        for jid in jids:
            db.add(
                GenerationJob(
                    id=jid,
                    project_id=ids["project"],
                    target_id=uuid.uuid4(),
                    provider="paid",
                    request_type="video",
                    status="running",
                    external_job_id=str(jid),
                    routing_state={"poll_receipt": {"started_at": now.timestamp()}},
                )
            )
        db.flush()
        for jid in jids:
            db.add(
                EngineeringDelivery(
                    job_id=jid,
                    state="polling",
                    lease_token=uuid.uuid4(),
                    lease_expires_at=now - timedelta(seconds=3),
                    next_attempt_at=now,
                )
            )
        db.commit()
        db.get(GenerationJob, jids[0], with_for_update=True)
        with count_reads(db) as reads:
            assert delivery.recover_expired(limit=32) == 31
        db.rollback()
        assert delivery.recover_expired() == 1
        assert set(db.scalars(select(EngineeringDelivery.state))) == {"awaiting_poll"}
        assert len(reads) == 2


def test_preparation_failure_is_unbilled(studio, monkeypatch):
    sessions, jid = paid_job(studio, monkeypatch)
    calls = []

    def fail_before_submit(*_):
        raise RuntimeError("source is unavailable")

    monkeypatch.setattr(jobs, "validate_target", fail_before_submit)
    monkeypatch.setattr(MockProvider, "submit", lambda *_: calls.append("submit"))
    with sessions() as db:
        jobs.execute(db, jid)
        job = db.get(GenerationJob, jid)
        assert job.status == "failed"
        assert job.actual_cost == 0 and job.cost_raw["billing"]["phase"] == "released"
    assert not calls and account(studio) == (1000, 0)


def test_download_retry_does_not_accumulate_generated_events(studio, monkeypatch):
    import urllib.request

    from app.adapters.contracts import Output

    sessions, jid = paid_job(studio, monkeypatch)
    calls = []
    original = MockProvider.poll

    def output(*_):
        return GenerationResult(
            status="succeeded", outputs=[Output(url="https://fixture.invalid/result.png")]
        )

    def download(*_args, **_kwargs):
        calls.append("download")
        raise TimeoutError("temporary download failure")

    monkeypatch.setattr(urllib.request, "urlopen", download)
    monkeypatch.setattr(MockProvider, "poll", output)
    with sessions() as db:
        jobs.execute(db, jid)
        for _ in range(3):
            make_poll_due(db, jid)
            jobs.execute(db, jid, receipt_only=True)
        state = db.get(GenerationJob, jid).routing_state
        assert state["poll_receipt"]["download_errors"] == len(calls) == 4
        assert [a["phase"] for a in state["attempts"]].count("generated") == 1
        monkeypatch.setattr(MockProvider, "poll", original)
        make_poll_due(db, jid)
        jobs.execute(db, jid, receipt_only=True)
        assert db.get(GenerationJob, jid).status == "succeeded"
    assert account(studio) == (875, 0)


def test_video_derivative_uses_durable_delivery_once(studio, monkeypatch, changing_video):
    client, sessions, ids = non_eager(studio, monkeypatch)
    base = f"/api/v1/projects/{ids['project']}"
    upstream = client.post(
        f"{base}/media/shot/{ids['shot']}/upload",
        files={"file": ("source.mp4", changing_video, "video/mp4")},
    ).json()
    url = f"{base}/generations/{upstream['id']}/video-tools"
    body = {"operation": "frames", "times_ms": [200, 1200]}
    created = client.post(url, json=body)
    assert created.status_code == 200, created.text
    jid = uuid.UUID(created.json()["id"])
    assert client.post(url, json=body).json()["id"] == str(jid)
    messages = []
    monkeypatch.setattr(delivery, "publish", lambda job: messages.append(job.id))
    assert delivery.pump() == 1 and messages == [jid]
    with sessions() as db:
        jobs.execute(db, jid)
        jobs.execute(db, jid)
        assert db.get(GenerationJob, jid).status == "succeeded"
        assert db.scalar(select(func.count()).where(Generation.job_id == jid)) == 2


@pytest.mark.parametrize("poll_in_progress", [False, True])
def test_resume_owns_parked_receipt_and_late_cancel_is_ignored(
    studio, monkeypatch, poll_in_progress
):
    from app.adapters.generation.provider_media import JsonMedia
    from app.core.errors import Conflict
    from tests.test_model_channels import add, setup

    client, sessions, ids = non_eager(studio, monkeypatch)
    root, cid = setup(client, ids["project"], provider_template_id="muse")
    model = add(client, root, cid, model="muse-video", modality="video", protocol="muse_video")
    requests = []

    def upstream(_adapter, method, path, **kwargs):
        requests.append(method)
        return {"id": "original"} if method == "POST" else {"status": "in_progress"}

    monkeypatch.setattr(JsonMedia, "_request", upstream)
    response = client.post(
        root + "/workbench/generate",
        json={
            "request_key": str(uuid.uuid4()),
            "provider": model["provider_name"],
            "request_type": "video",
            "prompt_override": "movie",
        },
    )
    assert response.status_code == 200, response.text
    jid = uuid.UUID(response.json()["id"])
    with sessions() as db:
        jobs.execute(db, jid)
        jobs.execute(db, jid, receipt_only=True)
        assert db.get(EngineeringDelivery, jid).next_attempt_at > datetime.now(UTC)
        jobs.cancel(db, project_context(db, ids), jid)
        db.commit()
        assert db.get(EngineeringDelivery, jid).next_attempt_at <= datetime.now(UTC)
        if poll_in_progress:
            job = db.get(GenerationJob, jid, with_for_update=True)
            assert delivery.claim(db, job, receipt_only=True)
            db.commit()
            with pytest.raises(Conflict):
                jobs.retry(db, project_context(db, ids), jid)
            db.rollback()
            db.get(EngineeringDelivery, jid).lease_expires_at = datetime.now(UTC) - timedelta(1)
            db.commit()
        child = jobs.retry(db, project_context(db, ids), jid)
        assert db.get(EngineeringDelivery, jid).state == "acknowledged"
        child_id = child.id
        jobs.execute(db, jid, receipt_only=True)
        jobs.execute(db, child_id)
        assert db.get(GenerationJob, child_id).external_job_id == "original"
        assert db.get(EngineeringDelivery, child_id).state == "awaiting_poll"
    assert requests == ["POST", "GET"]


def test_large_timeline_uses_bounded_queries_for_save_and_render(studio):
    from app.modules.timeline import editing, schemas
    from tests.test_engineering_timeline import prepared

    _, sessions, ids, _, timeline, _ = prepared(studio)
    tid = uuid.UUID(timeline)
    with sessions() as db:
        original = db.scalar(select(Generation))
        generation_ids = [uuid.uuid4() for _ in range(100)]
        db.add_all(
            [
                Generation(
                    id=gid,
                    project_id=original.project_id,
                    job_id=original.job_id,
                    target_type="shot",
                    target_id=original.target_id,
                    provider="mock",
                    output_blob_hash=original.output_blob_hash,
                    output_type="image",
                )
                for gid in generation_ids
            ]
        )
        db.commit()
    data = schemas.TimelineDocumentIn(
        revision=0,
        items=[
            {"generation_id": gid, "shot_id": ids["shot"], "duration_ms": 1000}
            for gid in generation_ids
        ],
        subtitles=[
            {"start_ms": index * 100, "end_ms": (index + 1) * 100, "text": str(index)}
            for index in range(1000)
        ],
    )
    with sessions() as db:
        ctx = project_context(db, ids)
        with count_reads(db) as reads:
            saved = editing.save_document(db, ctx, tid, data)
        assert len(reads) < 35
        db.commit()
    with sessions() as db:
        ctx = project_context(db, ids)
        with count_reads(db) as reads:
            snap = jobs.timeline_render_snapshot(db, ctx, tid, 1)
        assert len(reads) < 12
        assert [clip["generation_id"] for clip in snap["clips"]] == list(map(str, generation_ids))
        restored, *_ = editing.prepare_document(db, ctx, tid, data)
        assert [str(item.id) for item in restored.subtitles] == [
            cue["id"] for cue in saved["subtitles"]
        ]


@pytest.mark.parametrize("harness", [False, True])
def test_network_outage_pauses_receipt_for_explicit_recovery(studio, monkeypatch, harness):
    from app.core.errors import ProviderError
    from app.modules.generation.model_routing import retry_allowed
    from app.modules.harness import recovery_tools
    from app.modules.tools.invocation import invoke
    from tests.test_harness_media_tools import args, context, ctx, setup_run
    from tests.test_harness_recovery_tools import receive

    if harness:
        recovery_tools.register_tools()
        model = configure(studio)
        _, sessions, ids = non_eager(studio, monkeypatch)
        rid, tasks = setup_run(sessions, ids)
        tid = tasks[0]
        with sessions() as db:
            result = invoke(
                db,
                ctx(db, ids),
                context(rid, tid),
                "media.generate",
                args(provider=model["provider_name"]),
                allow_charges=True,
            )
            assert result.status == "succeeded", result.model_dump()
            jid = uuid.UUID(result.data["job_id"])
    else:
        sessions, jid = paid_job(studio, monkeypatch)
        ids = studio[2]
    original_submit, original_poll = MockProvider.submit, MockProvider.poll
    submissions = []

    def submit(provider, req):
        submissions.append(req.prompt)
        return original_submit(provider, req)

    def interrupted(*_):
        raise ProviderError("private network details")

    monkeypatch.setattr(MockProvider, "submit", submit)
    monkeypatch.setattr(MockProvider, "poll", interrupted)
    with sessions() as db:
        jobs.execute(db, jid)
        for _ in range(8):
            make_poll_due(db, jid)
            jobs.execute(db, jid, receipt_only=True)
        job = db.get(GenerationJob, jid)
        row = db.get(EngineeringDelivery, jid)
        upstream = job.external_job_id
        assert upstream and row.state == "acknowledged" and row.image_receipt
        assert job.status == "failed" and account(studio) == (875, 125)
        assert job.routing_state["manual_receipt"] and not row.lease_token
        assert "private network details" not in str(job.routing_state)
        assert delivery.pump() == 0
        monkeypatch.setattr(MockProvider, "poll", original_poll)
        if harness:
            assert recovery_tools.resume_problem(job) is None
            result = receive(db, ids, rid, tid, jid)
            assert result.status == "succeeded", result.model_dump()
            # Simulate a crash after the explicit receiver acquired its lease.
            assert delivery.claim(db, db.get(GenerationJob, jid), receipt_only=True)
            db.get(EngineeringDelivery, jid).lease_expires_at = datetime.now(UTC) - timedelta(1)
            db.commit()
            assert delivery.recover_expired() == 1
            assert delivery.pump() == 0
            result = receive(db, ids, rid, tid, jid)
            assert result.status == "succeeded", result.model_dump()
            receiver_id = jid
        else:
            assert retry_allowed(job)
            key = uuid.uuid4()
            child = jobs.retry(db, project_context(db, ids), jid, request_key=key)
            receiver_id = child.id
            assert jobs.retry(db, project_context(db, ids), jid, request_key=key).id == receiver_id
            assert db.get(EngineeringDelivery, jid).image_receipt is None
        assert db.get(GenerationJob, receiver_id).external_job_id == upstream
        assert db.get(EngineeringDelivery, receiver_id).state == "awaiting_poll"
        jobs.execute(db, receiver_id)
        jobs.execute(db, receiver_id, receipt_only=True)
        assert db.get(GenerationJob, receiver_id).status == "succeeded"
        assert db.get(EngineeringDelivery, receiver_id).image_receipt is None
        assert db.scalar(select(func.count()).select_from(Generation)) == 1
    assert len(submissions) == 1 and account(studio) == (875, 0)
