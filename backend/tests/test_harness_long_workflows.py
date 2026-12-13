# ruff: noqa: F811
import uuid
from collections import Counter

from sqlalchemy import select

from app.core.config import settings
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionRun
from app.modules.generation import jobs
from app.modules.harness import kernel, runtime, service
from tests.test_harness_credit_retry import claim
from tests.test_harness_runtime import plan, seeded
from tests.test_media_workflow import studio  # noqa: F401


def test_nine_shots_join(studio, monkeypatch):
    monkeypatch.setattr(settings, "celery_eager", False)
    finals = []

    def join(config, packet, media):
        assert packet["task"]["key"] == "join"
        assert len(packet["dependencies"]) == 9
        assert all(dep["result"]["data"]["technical_validated"] for dep in packet["dependencies"])
        finals.append(True)
        return {"kind": "finish", "message": "All nine shots technically verified."}

    monkeypatch.setitem(kernel._KERNELS, "fixture", join)
    keys = [f"shot{i:02d}" for i in range(1, 10)]
    specs = [
        (
            key,
            {
                "kind": "tool",
                "tool": "media.generate",
                "arguments": {
                    "prompt": f"Scene {key}",
                    "provider": "mock",
                    "request_type": "video",
                },
                "expected_output": "artifact",
            },
        )
        for key in keys
    ]
    specs.append(("join", {"dependencies": keys}))
    sessions, ids, rid = seeded(
        studio, plan(*specs), max_parallel=2, budget_points=1000, effects=["read", "generate"]
    )

    def tick():
        ticket = claim(sessions, rid)
        assert ticket is not None
        runtime.execute(ticket, sessions)

    for _ in keys:
        tick()
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        rows = service.tasks(db, run)
        by = {t.key: t for t in rows}
        states = Counter(t.status for t in rows)
        found = list(db.scalars(select(GenerationJob).order_by(GenerationJob.created_at)))
        assert states == {"waiting_job": 8, "queued": 2}
        assert len(found) == 8 and all(j.status == "pending" for j in found)
        assert by["shot09"].state["waiting_capacity"]
        original_ids = [job.id for job in found]
    assert claim(sessions, rid) is None
    for jid in reversed(original_ids):
        with sessions() as db:
            jobs.execute(db, jid)
        ticket = claim(sessions, rid)
        while ticket:
            runtime.execute(ticket, sessions)
            ticket = claim(sessions, rid)
    with sessions() as db:
        job = db.scalar(select(GenerationJob).where(GenerationJob.id.not_in(original_ids)))
        assert job and job.status == "pending"
        jobs.execute(db, job.id)
    tick()
    tick()
    with sessions() as db:
        assert db.get(ProductionRun, rid).status == "succeeded"
        assert finals == [True] and len(list(db.scalars(select(Generation)))) == 9


def test_three_day_downtime_is_bounded_by_the_expired_lease(studio):
    from datetime import timedelta

    from app.models.harness import ProductionAttempt, ProductionTask
    from app.modules.harness.resources import active_seconds

    sessions, _, rid = seeded(studio)
    original = claim(sessions, rid)
    with sessions() as db:
        attempt = db.get(ProductionAttempt, uuid.UUID(original["attempt_id"]))
        attempt.created_at = service.now() - timedelta(days=3)
        task = db.get(ProductionTask, attempt.task_id)
        task.lease_expires_at = attempt.created_at + timedelta(minutes=3)
        db.commit()
    assert claim(sessions, rid) is None
    new = claim(sessions, rid)
    assert new and new["task_id"] == original["task_id"]
    with sessions() as db:
        assert 180 <= active_seconds(db, db.get(ProductionRun, rid)) < 185


def test_invalid_decision_is_corrected_before_tool_execution(studio, monkeypatch):
    packets = []

    def model(_, packet, media):
        packets.append(packet)
        if len(packets) == 1:
            return {"kind": "tool", "arguments": {}}
        assert "tool" in packet["decision_feedback"]
        return {"kind": "finish", "message": "ok"}

    monkeypatch.setitem(kernel._KERNELS, "fixture", model)
    sessions, _, rid = seeded(studio)
    for _ in range(2):
        runtime.execute(claim(sessions, rid), sessions)
    with sessions() as db:
        assert db.get(ProductionRun, rid).status == "succeeded"
        assert not list(db.scalars(select(GenerationJob)))


def test_file_discovery_is_not_project_evidence(studio, monkeypatch):
    packets = []

    def model(_, packet, media):
        packets.append(packet)
        if len(packets) == 1:
            return {
                "kind": "tool", "tool": "capabilities.discover",
                "arguments": {"names": ["project.browse"]},
            }
        if len(packets) == 2:
            return {"kind": "finish", "message": "invented draft"}
        if len(packets) == 3:
            assert packet.get("decision_feedback")
            assert "invented draft" not in str(packet)
            return {"kind": "tool", "tool": "project.browse", "arguments": {"kind": "script"}}
        rows = packet["steps"][-1]["receipt"]["data"]["items"]
        return {"kind": "finish", "message": rows[0]["name"]}

    monkeypatch.setitem(kernel._KERNELS, "fixture", model)
    sessions, _, rid = seeded(studio)
    for _ in range(4):
        runtime.execute(claim(sessions, rid), sessions)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        assert run.status == "succeeded" and len(packets) == 4
        assert service.tasks(db, run)[0].result["message"] == "Test script"
        assert "invented draft" not in str(service.out(db, run))


def test_unloaded_tool_is_corrected_before_it_can_run(studio, monkeypatch):
    from app.models.harness import ProductionTask

    packets = []

    def model(_, packet, media):
        packets.append(packet)
        if len(packets) == 1:
            assert packet["decision_feedback"]
            return {
                "kind": "tool", "tool": "capabilities.discover",
                "arguments": {"names": ["project.overview"]},
            }
        if len(packets) == 2:
            assert not packet.get("decision_feedback")
            assert packet["steps"][-1]["receipt"]["loaded"] == ["project.overview"]
            return {"kind": "tool", "tool": "project.overview", "arguments": {}}
        assert packet["steps"][-1]["receipt"]["status"] == "succeeded"
        return {"kind": "finish", "message": "ok"}

    monkeypatch.setitem(kernel._KERNELS, "fixture", model)
    sessions, _, rid = seeded(studio)
    with sessions() as db:
        task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == rid))
        task.state = {
            "pending_action": {"kind": "tool", "tool": "media.generate", "arguments": {}},
            "pending_memory_versions": {},
        }
        db.commit()
    for _ in range(4):
        runtime.execute(claim(sessions, rid), sessions)
    with sessions() as db:
        assert db.get(ProductionRun, rid).status == "succeeded"
        assert len(packets) == 3
        assert not list(db.scalars(select(GenerationJob)))


def test_bad_discovery_is_bounded_and_grants_are_not_retried(studio, monkeypatch):
    calls = []

    def broken(_, packet, media):
        calls.append(packet.get("decision_feedback"))
        return {"kind": "tool", "tool": "capabilities.discover", "arguments": {"group": []}}

    monkeypatch.setitem(kernel._KERNELS, "fixture", broken)
    sessions, _, rid = seeded(studio, max_retries=1)
    for _ in range(2):
        runtime.execute(claim(sessions, rid), sessions)
    assert len(calls) == 2 and calls[1] and claim(sessions, rid) is None
    with sessions() as db:
        assert db.get(ProductionRun, rid).status == "failed"

    monkeypatch.setitem(
        kernel._KERNELS, "fixture",
        lambda *_: {"kind": "tool", "tool": "media.generate", "arguments": {}},
    )
    sessions, _, rid = seeded(studio, specs=plan(("restricted", {"allowed_tools": []})))
    runtime.execute(claim(sessions, rid), sessions)
    assert claim(sessions, rid) is None
    with sessions() as db:
        assert db.get(ProductionRun, rid).status == "failed"
        assert not list(db.scalars(select(GenerationJob)))


def test_transient_text_model_error_retries_after_backoff(studio, monkeypatch):
    from datetime import timedelta

    from app.adapters.model_sdk import _chat_failure

    calls = []

    def model(*_):
        calls.append(1)
        if len(calls) == 1:
            error = RuntimeError()
            error.status_code = 429
            raise _chat_failure(error, receiving=False)
        return {"kind": "finish", "message": "ok"}

    monkeypatch.setitem(kernel._KERNELS, "fixture", model)
    sessions, _, rid = seeded(studio)
    now = service.now()
    monkeypatch.setattr(service, "now", lambda: now)
    runtime.execute(claim(sessions, rid), sessions)
    assert claim(sessions, rid) is None
    now += timedelta(seconds=3)
    runtime.execute(claim(sessions, rid), sessions)
    with sessions() as db:
        assert db.get(ProductionRun, rid).status == "succeeded" and len(calls) == 2


def test_repeated_discovery_cannot_hide_behind_changing_explanations(studio, monkeypatch):
    calls = []

    def model(*_):
        calls.append(1)
        return {
            "kind": "tool",
            "tool": "capabilities.discover",
            "arguments": {},
            "message": str(len(calls)),
        }

    monkeypatch.setitem(kernel._KERNELS, "fixture", model)
    sessions, _, rid = seeded(studio)
    for _ in range(4):
        runtime.execute(claim(sessions, rid), sessions)
    with sessions() as db:
        (task,) = service.tasks(db, db.get(ProductionRun, rid))
        assert task.error["code"] == "NO_PROGRESS"
        assert len(task.state["steps"]) == 3


def test_missing_outputs_escalate_and_repair_without_new_generation(studio, monkeypatch):
    from datetime import timedelta

    from app.models.harness import ProductionTask
    from app.modules.harness.job_wait import poll_waiting
    from tests.test_harness_job_wait import complete, prepared

    sessions, _, rid, tid, jid, _ = prepared(studio)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        complete(db, jid, materialize=False)
        poll_waiting(db, run)
        later = service.now() + timedelta(hours=1)
        monkeypatch.setattr(service, "now", lambda: later)
        assert poll_waiting(db, run)[0]["kind"] == "task.output_repair_required"
        assert db.get(ProductionTask, tid).status == "uncertain"
        assert not poll_waiting(db, run)
        complete(db, jid)
        assert poll_waiting(db, run)[0]["kind"] == "task.job_completed"
        assert db.get(ProductionTask, tid).status == "validating_job"


def test_replaced_worker_returning_days_later_counts_only_its_recorded_activity():
    from datetime import UTC, datetime, timedelta
    from types import SimpleNamespace

    from app.modules.harness.resources import record_elapsed

    start = datetime.now(UTC) - timedelta(days=3)
    attempt = SimpleNamespace(
        created_at=start, updated_at=start + timedelta(seconds=4), operation={}
    )
    record_elapsed(attempt)
    assert attempt.operation["elapsed_ms"] == 4000


def test_preflight_discovery_drops_unloaded_read_arguments_and_asks_again(studio, monkeypatch):
    """A missing schema is a request to learn the contract, never a read with guessed args."""
    from app.models.harness import ProductionAttempt, ProductionTask

    packets = []

    def model(_, packet, media):
        packets.append(packet)
        if len(packets) == 1:
            return {
                "kind": "tool", "tool": "project.overview",
                "arguments": {"unexpected": "private-guess"},
            }
        if len(packets) == 2:
            return {"kind": "tool", "tool": "project.overview", "arguments": {}}
        return {"kind": "finish", "message": "ok"}

    monkeypatch.setitem(kernel._KERNELS, "fixture", model)
    sessions, _, rid = seeded(studio)
    runtime.execute(claim(sessions, rid), sessions)
    with sessions() as db:
        task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == rid))
        attempt = db.scalars(select(ProductionAttempt).filter_by(task_id=task.id)).one()
        assert task.status == "queued" and task.state.get("loaded_tools") == ["project.overview"]
        assert attempt.operation["tool"] == "capabilities.discover"
        assert attempt.operation["arguments"] == {"names": ["project.overview"]}
        assert attempt.operation["requested_tool"] == "project.overview"
        assert attempt.result["loaded"] == ["project.overview"]
        assert not task.state.get("decision_retries") and not task.state.get("pending_action")
        assert "private-guess" not in str((task.state, attempt.result, attempt.operation))
        assert not db.scalar(select(GenerationJob.id))
    for _ in range(2):
        runtime.execute(claim(sessions, rid), sessions)
    with sessions() as db:
        assert db.get(ProductionRun, rid).status == "succeeded"
        assert len(packets) == 3
        assert "private-guess" not in str(packets)
        assert "project.overview" in {t["name"] for t in packets[1]["tools"]}
        receipt = packets[2]["steps"][-1]["receipt"]
        assert receipt["status"] == "succeeded" and receipt["tool"] == "project.overview"


def test_preflight_discovery_never_relaxes_a_task_tool_allowlist(studio, monkeypatch):
    from app.models.harness import ProductionAttempt, ProductionTask

    def model(*args):
        return {"kind": "tool", "tool": "project.read", "arguments": {}}

    monkeypatch.setitem(kernel._KERNELS, "fixture", model)
    specs = plan(("first", {"allowed_tools": ["project.overview"]}))
    sessions, _, rid = seeded(studio, specs)
    runtime.execute(claim(sessions, rid), sessions)
    with sessions() as db:
        task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == rid))
        attempt = db.scalars(select(ProductionAttempt).filter_by(task_id=task.id)).one()
        assert task.status == "failed"
        assert not task.state.get("loaded_tools") and not attempt.operation.get("requested_tool")
        assert attempt.operation.get("tool") != "capabilities.discover"
