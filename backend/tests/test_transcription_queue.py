"""Real checkpoint fan-out and SQL budget for the self-hosted audio worker."""

# ruff: noqa: F811
import base64
import io
import math
import time
import uuid
import wave
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from threading import Barrier, Event

import pytest
from sqlalchemy import event, select

from app.core.config import settings
from app.models.harness import ProductionRun, ProductionWake
from app.models.identity import Membership
from app.models.library import MediaVersion
from app.models.transcription import TranscriptionRun
from app.modules.harness import transcription_tools, wake
from app.modules.library import worker as ingest
from app.modules.media import work_queue
from app.modules.transcription import service, worker
from tests import test_harness_transcription_tools as protocol
from tests.test_harness_context import context
from tests.test_harness_editing_tools import png, source
from tests.test_harness_transcription_tools import register  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401


def silent(seconds):
    output = io.BytesIO()
    with wave.open(output, "wb") as pcm:
        pcm.setparams((1, 2, 48000, 0, "NONE", "PCM"))
        pcm.writeframes(bytes(seconds * 96000))
    return output.getvalue()


def test_fixed_audio_sql_is_bounded_per_chunk_without_an_open_session(studio, monkeypatch):
    monkeypatch.setattr(protocol, "sound", silent)
    sessions, _, _, _, _, _, tid = protocol.start(studio, monkeypatch, seconds=121)
    engine = sessions.kw["bind"]
    monkeypatch.setattr(worker, "SessionLocal", sessions)
    statements, held, samples = Counter(), [], []

    def count(_conn, _cursor, query, *_):
        statements[query.split()[0].upper()] += 1

    def inference(path, payload=None):
        held.append(engine.pool.checkedout())
        if path == "/health":
            return {"model_key": "fixture-v1"}
        with wave.open(io.BytesIO(base64.b64decode(payload["audio"]))) as pcm:
            samples.append(pcm.getnframes())
        return {
            "model_key": "fixture-v1",
            "segments": [{"start_ms": 0, "end_ms": 700, "text": "离线协议"}],
        }

    monkeypatch.setattr(service, "inference", inference)
    started = time.monotonic()
    event.listen(engine, "before_cursor_execute", count)
    try:
        worker.process(tid)
    finally:
        event.remove(engine, "before_cursor_execute", count)
    # Includes one cancellation read per second during slow local decoding.
    assert statements["SELECT"] <= 29 + math.ceil(time.monotonic() - started), statements
    assert statements["UPDATE"] <= 8 + int((time.monotonic() - started) / 45), statements
    assert held == [0] * 6  # /health plus five /transcribe calls
    with sessions() as db:
        run = db.get(TranscriptionRun, tid)
        assert run.status == "ready" and run.completed == len(run.cues) == 5
    assert samples == [480000] * 4 + [16000]


def image_version(studio, color):
    _, sessions, ids = studio
    ref = source(sessions, ids, png(color), "image", library=True)
    ident = uuid.UUID(ref["id"])
    with sessions.begin() as db:
        row = db.get(MediaVersion, ident)
        row.proxy_hash, row.status = None, "queued"
    return ident


def test_two_ingesters_claim_distinct_items_and_skip_live_work(studio, monkeypatch):
    _, sessions, _ = studio
    monkeypatch.setattr(ingest, "SessionLocal", sessions)
    ids = [image_version(studio, color) for color in ("blue", "orange")]
    gate, release = Barrier(3), Event()
    original = ingest.build_preview

    def hold(*args):
        gate.wait(timeout=90)
        assert release.wait(timeout=90)
        return original(*args)

    monkeypatch.setattr(ingest, "build_preview", hold)
    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = [pool.submit(ingest.run_once) for _ in ids]
        try:
            gate.wait(timeout=90)
            assert not ingest.run_once()
            assert not ingest.process(ids[0])
            with sessions() as db:
                rows = db.scalars(select(MediaVersion)).all()
                assert all(r.status == "processing" for r in rows)
                assert len({r.work_token for r in rows}) == 2
            assert not sessions.kw["bind"].pool.checkedout()
        finally:
            release.set()
        assert all(job.result(timeout=90) for job in jobs)
    with sessions() as db:
        results = db.scalars(select(MediaVersion)).all()
        assert len(results) == 2
        for item in results:
            assert item.status == "ready" and item.proxy_hash and not item.work_token


def test_expiry_renewal_and_crash_recovery_do_not_share_a_global_lock(studio):
    _, sessions, _ = studio
    ident = image_version(studio, "pink")
    with sessions() as db:
        _, old = work_queue.take(db, MediaVersion, ingest.QUEUE_LOCK, ident)
    with sessions.begin() as db:
        row = db.get(MediaVersion, ident)
        soon = datetime.now(UTC) + timedelta(seconds=30)
        row.work_expires_at = soon
    assert old.renew(sessions)
    with sessions.begin() as db:
        row = db.get(MediaVersion, ident)
        assert row.work_expires_at > soon
        row.work_expires_at = datetime.now(UTC) - timedelta(seconds=1)
    assert not old.renew(sessions)
    with sessions() as db:
        _, new = work_queue.take(db, MediaVersion, ingest.QUEUE_LOCK, ident)
        assert new.id == old.id and new.token != old.token
        with pytest.raises(work_queue.Reassigned):
            old.lock(db)
    assert not old.renew(sessions)


@pytest.mark.parametrize("superseded", [True, False])
def test_late_draft_cannot_publish_after_ownership_or_permission_loss(
    studio, monkeypatch, superseded
):
    sessions, ids, _, _, _, _, tid = protocol.start(studio, monkeypatch)
    monkeypatch.setattr(worker, "SessionLocal", sessions)
    entered, release = Event(), Event()
    packets = []

    def respond(path, payload=None):
        if path == "/health":
            return {"model_key": "fixture"}
        late = not packets
        packets.append("late" if late else "current")
        if late:
            entered.set()
            assert release.wait(timeout=90)
        return {
            "model_key": "fixture",
            "segments": [{"start_ms": 0, "end_ms": 500, "text": "过期" if late else "确认"}],
        }

    monkeypatch.setattr(service, "inference", respond)
    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(worker.process, tid)
        try:
            assert entered.wait(timeout=90)
            assert not worker.process(tid)
            with sessions.begin() as db:
                if superseded:
                    row = db.get(TranscriptionRun, tid)
                    row.work_expires_at = datetime.now(UTC) - timedelta(seconds=1)
                else:
                    member = db.scalar(select(Membership).where(
                        Membership.user_id == ids["user"],
                        Membership.project_id == uuid.UUID(ids["project"]),
                    ))
                    member.role = "viewer"
            if superseded:
                assert worker.process(tid)
        finally:
            release.set()
        assert first.result(timeout=90)
    with sessions() as db:
        row = db.get(TranscriptionRun, tid)
        if superseded:
            assert row.status == "ready" and row.completed == 1
            assert row.raw_cues == row.cues and [c["text"] for c in row.cues] == ["确认"]
            assert packets == ["late", "current"]
        else:
            assert row.status == "failed" and row.completed == 0 and not row.cues
        assert row.work_expires_at is None and row.work_token is None


@pytest.mark.parametrize("fail_chunk", [1, None])
def test_recorded_draft_wakes_its_temporal_waiter_on_success_or_failure(
    studio, monkeypatch, fail_chunk
):
    sessions, _, rid, task_id, _, _, tid = protocol.start(studio, monkeypatch)
    protocol.waiting(sessions, task_id, tid)
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        run.orchestrator = "temporal"
        run.temporal_target = settings.temporal_target
        wake.enqueue(db, run)
        token = db.get(ProductionWake, rid).token
        wake.transcription_finished(db, uuid.uuid4())
        assert db.get(ProductionWake, rid, populate_existing=True).token == token
    protocol.simulated_protocol(monkeypatch, sessions, rid, failed_chunk=fail_chunk)
    assert worker.run_once()
    with sessions() as db:
        assert db.get(ProductionWake, rid).token != token
        assert db.get(TranscriptionRun, tid).status == ("failed" if fail_chunk else "ready")
    assert not worker.run_once()


def test_draft_list_counts_and_model_pages_do_not_transfer_whole_arrays(studio, monkeypatch):
    client, _, _ = studio
    sessions, ids, _, _, _, _, tid = protocol.start(studio, monkeypatch)
    cues = [
        {"id": str(uuid.uuid4()), "text": str(i), "start_ms": 0, "end_ms": 250}
        for i in range(600)
    ]
    with sessions.begin() as db:
        row = db.get(TranscriptionRun, tid)
        row.raw_cues = row.cues = cues
        row.status, row.completed = "ready", 1
    engine = sessions.kw["bind"]
    queries = []

    def capture(_conn, _cursor, sql, *_):
        if "transcription_run" in sql:
            queries.append(sql.lower())

    event.listen(engine, "before_cursor_execute", capture)
    try:
        listing = client.get(f"/api/v1/projects/{ids['project']}/transcriptions")
        assert listing.status_code == 200
        item, = listing.json()
        assert item["cue_count"] == len(cues) and "cues" not in item and "raw_cues" not in item
        assert len(queries) == 1 and "jsonb_array_length" in queries[0]
        assert "jsonb_path_query_array" not in queries[0]
        with sessions() as db:
            ctx = context(db, ids)
            page = transcription_tools.observe(db, ctx, tid, offset=317, limit=5)
            assert page["cues"] == cues[317:322] and page["next_offset"] == 322
            assert page["cue_count"] == page["coverage"]["sentence_segments"] == len(cues)
            tail = transcription_tools.observe(db, ctx, tid, offset=599, limit=20)
            assert tail["cues"] == cues[-1:] and tail["next_offset"] is None
            empty = transcription_tools.observe(db, ctx, tid, offset=600, limit=20)
            assert not empty["cues"] and empty["next_offset"] is None
        assert len(queries) == 4
        assert all("jsonb_path_query_array" in q for q in queries[1:])
        assert all("raw_cues" not in q and "execution_snapshot" not in q for q in queries)
    finally:
        event.remove(engine, "before_cursor_execute", capture)
