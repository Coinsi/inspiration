"""Operator redrive is a signal only, never a user approval or a generation retry."""

# ruff: noqa: F811
import json
import sys
import uuid
from datetime import timedelta
from types import SimpleNamespace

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


def test_cli_replay_checks_identity_and_releases_connection_before_network(
    studio, monkeypatch, capsys
):
    from app.modules.harness import replay, temporal_status

    sessions, _, rid = create_temporal(studio, monkeypatch)
    monkeypatch.setattr(maintenance, "SessionLocal", sessions)
    attempts = []
    checked_out = []

    @event.listens_for(sessions.kw["bind"], "checkout")
    def taken(_conn, record, *_):
        checked_out.append(record)

    @event.listens_for(sessions.kw["bind"], "checkin")
    def released(_conn, record):
        checked_out.remove(record)

    async def check(run_id, *, limit):
        assert not checked_out
        attempts.append((run_id, limit))
        return {"replayed": 2}

    monkeypatch.setattr(replay, "replay_run", check)
    args = ["maintenance", "agent-replay", str(rid), "--max-histories", "4"]
    monkeypatch.setattr(sys, "argv", args)
    maintenance.main()
    assert json.loads(capsys.readouterr().out) == {"replayed": 2}
    assert attempts == [(rid, 4)]

    inspections = []

    async def inspect(run_id):
        assert not checked_out
        inspections.append(run_id)
        return {"status": "running"}

    monkeypatch.setattr(temporal_status, "inspect_pending", inspect)
    monkeypatch.setattr(sys, "argv", ["maintenance", "agent-status", "--temporal"])
    with pytest.raises(SystemExit):
        maintenance.main()
    assert "requires --run-id" in capsys.readouterr().err
    monkeypatch.setattr(
        sys, "argv", ["maintenance", "agent-status", "--run-id", str(rid), "--temporal"]
    )
    maintenance.main()
    assert json.loads(capsys.readouterr().out)["execution"] == {"status": "running"}
    monkeypatch.setattr(settings, "temporal_task_queue", "foreign")
    with pytest.raises(SystemExit):
        maintenance.main()
    assert "configured cluster" in capsys.readouterr().err
    assert inspections == [rid]
    monkeypatch.setattr(sys, "argv", args)
    with pytest.raises(SystemExit) as failure:
        maintenance.main()
    assert failure.value.code == 2
    assert "Temporal destination" in capsys.readouterr().err
    assert attempts == [(rid, 4)]
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(ProductionAttempt)) == 0


@pytest.mark.asyncio
async def test_replay_errors_hide_untrusted_diagnostics(monkeypatch):
    from app.modules.harness import replay

    async def unavailable():
        raise RuntimeError("endpoint private payload")

    monkeypatch.setattr(replay, "connect", unavailable)
    for invalid in (0, -2, 257):
        with pytest.raises(replay.ReplayError, match="limit"):
            await replay.replay_run(uuid.uuid4(), limit=invalid)
    with pytest.raises(replay.ReplayError, match=r"^Temporal replay failed \(RuntimeError\)$"):
        await replay.replay_run(uuid.uuid4())


def test_replay_timing_distinguishes_slow_queue_from_coordinator_timeout():
    from temporalio.api.enums.v1 import EventType
    from temporalio.api.history.v1 import HistoryEvent

    from app.modules.harness.replay import CoordinatorStats

    def item(ms, name):
        event = HistoryEvent(event_type=EventType.Value("EVENT_TYPE_" + name))
        event.event_time.FromMilliseconds(ms)
        return event

    stats = CoordinatorStats()
    stats.observe([
        item(0, "WORKFLOW_TASK_SCHEDULED"),
        item(125, "WORKFLOW_TASK_STARTED"),
        item(30125, "WORKFLOW_TASK_TIMED_OUT"),
        item(30126, "WORKFLOW_TASK_SCHEDULED"),
        item(31500, "WORKFLOW_TASK_STARTED"),
        item(31503, "WORKFLOW_TASK_COMPLETED"),
        item(41648, "ACTIVITY_TASK_TIMED_OUT"),
        item(42000, "WORKFLOW_TASK_SCHEDULED"),
    ])
    stats.observe([
        item(99321, "WORKFLOW_TASK_STARTED"),
        item(99330, "WORKFLOW_TASK_FAILED"),
        item(99331, "WORKFLOW_TASK_SCHEDULED"),
        item(99332, "WORKFLOW_TASK_TIMED_OUT"),
        item(99400, "WORKFLOW_TASK_SCHEDULED"),
        item(99991, "WORKFLOW_TASK_STARTED"),
    ])
    assert (stats.started, stats.completed, stats.failed, stats.timed_out) == (4, 1, 1, 2)
    assert stats.longest_queue_ms == 1374 and stats.longest_execution_ms == 30000
    assert stats.longest_completed_ms == 3
    assert stats.queue_timeouts == stats.execution_timeouts == 1
    assert stats.unclassified_timeouts == 0

    from temporalio.api.enums.v1 import TimeoutType

    def timeout(ms, kind):
        event = item(ms, "WORKFLOW_TASK_TIMED_OUT")
        event.workflow_task_timed_out_event_attributes.timeout_type = kind
        return event

    stats.observe([
        item(0, "WORKFLOW_TASK_SCHEDULED"),
        timeout(5000, TimeoutType.TIMEOUT_TYPE_SCHEDULE_TO_START),
        timeout(15000, TimeoutType.TIMEOUT_TYPE_START_TO_CLOSE),
        item(20000, "WORKFLOW_TASK_TIMED_OUT"),
    ])
    assert stats.longest_queue_ms == 5000
    assert stats.longest_execution_ms == 30000 and stats.longest_completed_ms == 3
    assert stats.queue_timeouts == stats.execution_timeouts == 2
    assert stats.unclassified_timeouts == 1 and stats.timed_out == 5


def test_core_diagnostics_cannot_dump_event_payloads_to_text_or_structured_logs(caplog):
    import logging
    from types import SimpleNamespace

    from app.modules.harness.temporal_logs import sdk_runtime

    assert sdk_runtime() is sdk_runtime()
    logger = logging.getLogger("app.modules.harness.temporal_logs.core")
    entry = SimpleNamespace(target="sdk_core::history_update", fields={"events": "SECRET" * 10000})
    with caplog.at_level(logging.WARNING, logger=logger.name):
        logger.error(
            "We expected to be able to fetch more events SECRET", extra={"temporal_log": entry}
        )
        logger.warning("[TMPRL1104] Workflow task duration exceeded 5 seconds. id=SECRET",
                       extra={"temporal_log": entry})
        logger.warning("https://SECRET", extra={"temporal_log": entry})
    assert "SECRET" not in caplog.text
    assert "incomplete history page" in caplog.text
    assert "TMPRL1104 slow workflow task" in caplog.text
    assert all("temporal_log" not in vars(record) for record in caplog.records)


def test_batch_redrive_is_explicit_bounded_and_replaces_stale_tokens(studio, monkeypatch):
    sessions, _, rid = create_temporal(studio, monkeypatch)
    original = uuid.UUID(str(rid))
    with sessions.begin() as db:
        first = db.get(ProductionRun, original)
        new = [uuid.uuid4() for _ in range(127)]
        for n, other in enumerate(new):
            db.add(ProductionRun(
                id=other, project_id=first.project_id, created_by=first.created_by,
                request_key=uuid.uuid4(), goal="Private", status=service.ACTIVE[n % 5],
                orchestrator="temporal", temporal_target=first.temporal_target,
            ))
        seq = first.event_sequence

    old, = wake.take(sessions)
    ids = sorted([*new, original], reverse=True)
    with sessions.begin() as db:
        sql = []

        @event.listens_for(db.connection(), "before_cursor_execute")
        def capture(_conn, _cursor, statement, *_):
            sql.append(statement)

        preview = operations.redrive_many(db, ids)
        assert len(sql) == 1 and "FOR UPDATE" not in sql[0]
        assert all(v["signal"] == "dry_run" for v in preview)
        assert [v["run_id"] for v in preview] == list(map(str, ids))
        sql.clear()
        sent = operations.redrive_many(db, ids, apply=True)
        assert len(sql) == 2 and "FOR UPDATE" in sql[0] and "ON CONFLICT" in sql[1]
        assert all(".goal" not in s and ".context" not in s for s in sql)
        assert all(v["signal"] == "queued" for v in sent)
    wake.settle(sessions, [(old, None)])
    pending = wake.take(sessions, limit=128)
    assert {r.run_id for r in pending} == set(ids)
    assert len({r.token for r in pending} - {old.token}) == 128
    mismatched = SimpleNamespace(
        run_id=pending[0].run_id, token=pending[1].token, attempts=pending[0].attempts,
    )
    wake.settle(sessions, [(mismatched, "Stale"), (pending[1], None)])
    with sessions() as db:
        first = db.get(ProductionWake, pending[0].run_id)
        assert first.attempts == 1 and first.last_error is None
        assert db.get(ProductionWake, pending[1].run_id).attempts == 0
        assert db.get(ProductionRun, original).event_sequence == seq
        assert db.scalar(select(func.count()).select_from(ProductionAttempt)) == 0
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == 0


def test_batch_rejects_mixed_destinations_unknown_and_terminal_before_writing(
    studio, monkeypatch, capsys
):
    sessions, _, first = create_temporal(studio, monkeypatch)
    _, _, second = create_temporal(studio, monkeypatch)
    monkeypatch.setattr(maintenance, "SessionLocal", sessions)

    def invoke(*args):
        monkeypatch.setattr(sys, "argv", [
            "maintenance", "agent-wake", str(first), str(second), str(first), *args
        ])
        maintenance.main()
        return json.loads(capsys.readouterr().out)["runs"]

    taken = {r.run_id: r.token for r in wake.take(sessions)}
    assert [r["run_id"] for r in invoke()] == [str(first), str(second)]
    assert not wake.take(sessions)
    with sessions.begin() as db:
        run = db.get(ProductionRun, second)
        for ids in ([], [first] * 129, [first, uuid.uuid4()]):
            with pytest.raises(ValueError):
                operations.redrive_many(db, ids, apply=True)
        target = run.temporal_target
        for status, dest in (("queued", "1" * 64), ("succeeded", target)):
            run.status, run.temporal_target = status, dest
            db.flush()
            with pytest.raises(ValueError):
                operations.redrive_many(db, [first, second], apply=True)
            assert dict(db.execute(select(ProductionWake.run_id, ProductionWake.token)).all()) == (
                taken
            )
        run.status = "paused"
    result = invoke("--apply")
    assert [r["signal"] for r in result] == ["queued", "queued"]
    assert result[1]["status"] == "paused"
    assert len(wake.take(sessions)) == 2
