"""Batch delivery never needs model payloads or one Redis connection per message."""

# ruff: noqa: F811
import uuid
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from kombu.exceptions import OperationalError
from sqlalchemy import event, select, update

from app.core.config import settings
from app.models.engineering import EngineeringDelivery as Row
from app.models.generation import GenerationJob as Job
from app.modules.engineering import delivery
from app.tasks.generation_tasks import run_generation_job
from tests.test_media_workflow import studio  # noqa: F401


def make_jobs(studio, monkeypatch, *, count=40):
    _, sessions, ids = studio
    monkeypatch.setattr(delivery, "SessionLocal", sessions)
    monkeypatch.setattr(settings, "generation_executor", "celery")
    jobs = {}
    with sessions.begin() as db:
        for i in range(count):
            jid = uuid.uuid4()
            receipt = bool(i % 2)
            jobs[jid] = receipt
            db.add(Job(
                id=jid, project_id=ids["project"], created_by=ids["user"], target_id=ids["shot"],
                provider="sample", request_type="video", status="running" if receipt else "pending",
                external_job_id="private handle" if receipt else None,
                input_snapshot={"notes": "字" * 32000}, params={"private": "x" * 32000},
                routing_state={"private": "r" * 32000},
            ))
        db.flush()
        for jid, receipt in jobs.items():
            db.add(Row(
                job_id=jid, state="awaiting_poll" if receipt else "pending",
                image_receipt={"data": "z" * 64000},
            ))
    return sessions, jobs


def test_one_post_commit_writer_per_batch_while_preserving_receipt_flags(studio, monkeypatch):
    sessions, expected = make_jobs(studio, monkeypatch)
    active, writers, sent, loaded = [], [], {}, []
    engine = sessions.kw["bind"]

    @contextmanager
    def connection():
        assert not active
        current = object()
        writers.append(current)
        active.append(current)
        try:
            yield current
        finally:
            assert active.pop() is current

    def send(*, args, kwargs, retry, connection):
        assert not retry and active == [connection]
        assert kwargs in ({}, {"receipt_only": True})
        jid = uuid.UUID(args[0])
        assert jid not in sent
        sent[jid] = bool(kwargs)
        if len(sent) == 1:
            # The delivery transaction and locks must already be gone.
            with sessions() as db:
                row = db.scalar(select(Row).where(Row.job_id == jid).with_for_update(nowait=True))
                assert row.attempts == 1

    def track(_conn, cursor, sql, *_):
        if sql.startswith("SELECT"):
            loaded.append({col.name for col in cursor.description})

    monkeypatch.setattr(delivery, "_new_connection", connection)
    monkeypatch.setattr(run_generation_job, "apply_async", send)
    event.listen(engine, "after_cursor_execute", track)
    try:
        assert delivery._pump_batch(32) == (32, False)
        assert not active and len(writers) == 1
        assert delivery._pump_batch(32) == (8, False)
        assert delivery.pump() == 0
    finally:
        event.remove(engine, "after_cursor_execute", track)
    assert not active and len(writers) == 2 and sent == expected
    with sessions() as db:
        assert not db.scalar(select(Row.job_id).where(Row.last_error.is_not(None)))
    assert len(loaded) == 4
    forbidden = {"routing_state", "cost_raw", "external_job_id", "params", "image_receipt"}
    assert all(not fields.intersection(forbidden) for fields in loaded)
    # A one-off publication outside the pump must own a new connection.
    delivery.publish(SimpleNamespace(id=uuid.uuid4()))
    assert len(writers) == 3 and not active


def test_broker_error_closes_writer_stops_tail_and_keeps_first_ack(studio, monkeypatch):
    sessions, _ = make_jobs(studio, monkeypatch, count=8)
    closed, calls = [], []

    @contextmanager
    def connection():
        try:
            yield object()
        finally:
            closed.append(True)

    def send(*, args, **_):
        calls.append(uuid.UUID(args[0]))
        if len(calls) == 2:
            raise OperationalError("private address")

    monkeypatch.setattr(delivery, "_new_connection", connection)
    monkeypatch.setattr(run_generation_job, "apply_async", send)
    assert delivery._pump_batch(8) == (8, True)
    assert closed == [True] and len(calls) == 2
    with sessions.begin() as db:
        rows = db.scalars(select(Row)).all()
        for row in rows:
            assert row.last_error == (None if row.job_id == calls[0] else "OperationalError")
        db.execute(update(Row).where(Row.last_error.is_not(None)).values(
            next_attempt_at=datetime.now(UTC) - timedelta(seconds=1),
        ))
    assert delivery._pump_batch(8) == (7, False)
    assert closed == [True, True] and len(set(calls)) == 8


def test_projection_preserves_policy_for_local_remote_and_malformed_jobs(studio):
    _, sessions, ids = studio
    expected = {}
    origin = {key: str(uuid.uuid4()) for key in ("task_id", "run_id", "request_key")}
    cases = [
        ("remote", "video", {}, "video_receipt"),
        ("remote", "video", {"operation": None}, None),
        ("remote", "image", {"operation": None}, "image_receipt"),
        ("remote", "video", {"operation": ["generate"]}, None),
        ("remote", "video", {"harness_origin": "broken"}, None),
        ("remote", "image", {"operation": "inpaint", "harness_origin": origin}, "remote_receipt"),
        ("remote", "image", {"harness_origin": {}}, None),
        ("local", "video", {"operation": "engineering_render", "engineering_change_id": "x"},
         "local_replay"),
        ("local", "video", {"operation": "render", "harness_origin": {
            **origin, "tool": "media.export_timeline",
        }}, "local_replay"),
        ("local", "video", {"operation": "generate"}, None),
        ("mock", "audio", {}, None),
    ]
    with sessions.begin() as db:
        for provider, kind, snapshot, result in cases:
            job = Job(
                id=uuid.uuid4(), project_id=ids["project"], created_by=ids["user"],
                target_id=ids["shot"], provider=provider, request_type=kind,
                input_snapshot={**snapshot, "notes": "never project"},
            )
            assert delivery.policy(job) == result
            expected[job.id] = result
            db.add(job)
        db.flush()
        db.add_all(Row(job_id=jid) for jid in expected)
    with sessions() as db:
        rows = delivery._ready_batch(db, datetime.now(UTC), len(expected))
        assert len(rows) == len(expected)
        assert not any(isinstance(obj, Job) for obj in db.identity_map.values())
        for row, job in rows:
            assert "notes" not in job.input_snapshot
            assert "image_receipt" not in vars(row)
            assert delivery.policy(job) == expected[job.id]


@pytest.mark.parametrize("offline", [True, False])
def test_drain_delay_applies_only_to_a_healthy_full_page(monkeypatch, offline):
    ticks, checks = [], []

    def pump(limit):
        assert limit == delivery.BATCH_SIZE
        return [(limit, offline), (1, False), (0, False)][len(ticks)]

    class Stop:
        def is_set(self):
            return len(ticks) >= 3

        def wait(self, timeout):
            ticks.append(timeout)

    class Thread:
        def __init__(self, *, target, **_):
            self.start = target

        def is_alive(self):
            return False

    monkeypatch.setattr(delivery, "threading", SimpleNamespace(Event=Stop, Thread=Thread))
    monkeypatch.setattr(delivery, "monotonic", lambda: 1.0)
    monkeypatch.setattr(delivery, "recover_expired", lambda limit: checks.append(limit))
    monkeypatch.setattr(delivery, "_pump_batch", pump)
    delivery.start()
    first = delivery.SWEEP_SECONDS if offline else delivery.DRAIN_SECONDS
    assert ticks == [first, delivery.SWEEP_SECONDS, delivery.SWEEP_SECONDS]
    assert checks == [delivery.BATCH_SIZE]
