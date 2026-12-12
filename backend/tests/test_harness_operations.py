"""Operator redrive is a signal only, never a user approval or a generation retry."""

# ruff: noqa: F811
import json
import sys
import uuid
from datetime import timedelta

import pytest
from sqlalchemy import event, func, select

from app import maintenance
from app.core.config import settings
from app.models.engineering import EngineeringDelivery
from app.models.generation import GenerationJob
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask, ProductionWake
from app.modules.harness import operations, service, wake
from app.modules.harness.temporal_activities import inspect_run
from tests.test_harness_runtime import command, seeded
from tests.test_harness_temporal import create_temporal
from tests.test_media_workflow import studio  # noqa: F401


def test_cli_repairs_missing_signal_without_approving_or_replaying(
    studio, monkeypatch, capsys
):
    sessions, ids, rid = create_temporal(studio, monkeypatch)
    monkeypatch.setattr(maintenance, "SessionLocal", sessions)

    def invoke(*args):
        monkeypatch.setattr(sys, "argv", ["maintenance", *args])
        maintenance.main()
        text = capsys.readouterr().out
        assert "私密的" not in text and "do-not-print" not in text
        return json.loads(text)

    with sessions() as db:
        command(db, ids, rid, "pause")
        db.flush()
        wake.retire(db, rid)
        run = db.get(ProductionRun, rid)
        sequence = run.event_sequence
        job = GenerationJob(
            project_id=run.project_id, created_by=run.created_by, target_id=uuid.uuid4(),
            provider="do-not-print", status="running", external_job_id="do-not-print",
            input_snapshot={"harness_origin": {"run_id": str(rid)}},
        )
        db.add(job)
        db.flush()
        db.add(EngineeringDelivery(
            job_id=job.id, state="acknowledged", last_error="ReceiptPaused",
            image_receipt={"private": "do-not-print"},
        ))
        job_id = job.id
        db.commit()

    info = invoke("agent-status")
    assert info["temporal"][0]["missing"] == 1
    assert info["check_signals"] == [{"run_id": str(rid), "issue": "missing"}]
    assert invoke("agent-wake", str(rid))["signal"] == "dry_run"
    assert not wake.take(sessions)
    details = invoke("agent-status", "--run-id", str(rid))
    assert details["tasks"] == {"queued": 1}
    assert details["wake"] is None and not details["worker_ready"]
    assert details["media"] == [
        {"status": "running", "state": "acknowledged", "total": 1, "manual": 1}
    ]
    assert invoke("agent-wake", str(rid), "--apply")["signal"] == "queued"
    (first,) = wake.take(sessions)
    invoke("agent-wake", str(rid), "--apply")
    wake.settle(sessions, [(first, None)])
    (second,) = wake.take(sessions)
    assert first.token != second.token
    wake.settle(sessions, [(second, "do-not-print")])
    details = invoke("agent-status", "--run-id", str(rid))
    assert details["wake"]["retrying"]
    assert invoke("agent-status")["temporal"][0]["retrying"] == 1
    assert inspect_run(sessions, rid)["status"] == "paused"
    with sessions() as db:
        assert db.get(ProductionRun, rid).event_sequence == sequence
        assert db.scalar(select(func.count()).select_from(ProductionAttempt)) == 0
        assert db.get(EngineeringDelivery, job_id).last_error == "ReceiptPaused"
        assert db.get(GenerationJob, job_id).status == "running"


def test_redrive_respects_scheduler_terminal_and_destination(studio, monkeypatch):
    sessions, ids, rid = create_temporal(studio, monkeypatch)
    _, _, local = seeded(studio)
    wake.mark_healthy(sessions)
    with sessions() as db:
        with pytest.raises(ValueError, match="Unknown"):
            operations.redrive(db, uuid.uuid4(), apply=True)
        with pytest.raises(ValueError, match="destination"):
            operations.redrive(db, local, apply=True)
        with monkeypatch.context() as new:
            new.setattr(settings, "temporal_task_queue", "different")
            with pytest.raises(ValueError, match="destination"):
                operations.redrive(db, rid, apply=True)
            report = operations.overview(db)
            assert report["local_active"] == {"queued": 1}
            assert len(report["temporal"]) == 2
            for target in report["temporal"]:
                assert target["worker_ready"] != target["configured_here"]
        command(db, ids, rid, "cancel")
        db.commit()
        with pytest.raises(ValueError, match="Terminal"):
            operations.redrive(db, rid, apply=True)
        later = service.now() + timedelta(seconds=60)
        group, = operations.overview(db, now=later)["temporal"]
        assert not group["worker_ready"] and group["closing"] == group["due"] == 1
        assert not group["active"] and group["oldest_due_seconds"] >= 60
    assert inspect_run(sessions, rid)["terminal"]
    with sessions() as db:
        assert operations.overview(db)["temporal"][0]["closing"] == 0


def test_status_queries_are_bounded_do_not_read_content(studio, monkeypatch):
    sessions, ids, rid = create_temporal(studio, monkeypatch)
    with sessions() as db:
        first = db.get(ProductionRun, rid)
        now = service.now()
        for _ in range(128):
            db.add(ProductionRun(
                project_id=first.project_id, created_by=first.created_by,
                request_key=uuid.uuid4(), goal="Private", status="needs_attention",
                orchestrator="temporal", temporal_target=first.temporal_target,
            ))
        task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == rid))
        task.status = "running"
        task.lease_expires_at = now - timedelta(days=1)
        db.get(ProductionWake, rid).target = "0" * 64
        db.commit()
        statements = []

        @event.listens_for(db.connection(), "before_cursor_execute")
        def record(_conn, _cursor, statement, *_):
            statements.append(statement)

        report = operations.overview(db)
        assert len(statements) == 3
        assert report["temporal"][0]["misrouted"] == 1
        assert report["temporal"][0]["missing"] == 128
        assert len(report["check_signals"]) == 20
        details = operations.describe(db, rid)
        assert not details["wake"]["target_matches"] and details["expired_leases"] == 1
        assert len(statements) == 8
        for sql in statements:
            for name in (".goal", ".context", ".token", ".image_receipt", ".external_job_id"):
                assert name not in sql
