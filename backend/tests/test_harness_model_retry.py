"""Use the production dispatcher and persisted PostgreSQL state with a controlled clock."""

# ruff: noqa: F811
from datetime import datetime, timedelta

import pytest
from sqlalchemy import select

from app.core.errors import ProviderError
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.modules.harness import kernel, runtime, schemas, service
from app.modules.harness.temporal_activities import inspect_run
from tests.test_harness_credit_retry import claim
from tests.test_harness_runtime import command, plan, seeded
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_temporal_admission import dispatch, temporal


def unavailable(seconds=0):
    return ProviderError("unavailable", {
        "retryable": True, "model_service": True, "retry_after_seconds": seconds,
    })


def test_service_errors_keep_existing_retry_control_and_do_not_change_saved_request():
    assert "max_model_service_retries" not in schemas.Policy().model_dump(mode="json")
    assert schemas.Policy().max_retries == 2


def test_extended_retries_release_slots_respect_timers_and_preserve_feedback(studio, monkeypatch):
    now = service.now()
    monkeypatch.setattr(service, "now", lambda: now)
    calls = []

    def model(_, packet, __):
        nonlocal now
        now += timedelta(milliseconds=100)
        calls.append(packet.get("decision_feedback"))
        if len(calls) <= 6:
            raise unavailable(317 if len(calls) == 1 else 0)
        return {"kind": "finish", "message": "模型已恢复"}

    monkeypatch.setitem(kernel._KERNELS, "fixture", model)
    sessions, _, rid = seeded(studio, max_model_service_retries=6, max_retries=1)
    with sessions.begin() as db:
        run = temporal(db, rid)
        (task,) = service.tasks(db, run)
        task.state = {
            **task.state, "decision_feedback": "保留用户的原始约束", "decision_retries": 1,
        }
        task_id = task.id
    for index, minimum in enumerate([317, 60, 300, 900, 3600, 10800], 1):
        ticket = dispatch(sessions, rid)
        assert ticket
        with sessions() as db:
            assert not db.get(ProductionTask, task_id).error
        runtime.execute(ticket, sessions)
        runtime.execute(ticket, sessions)  # Late activity delivery cannot start another call.
        assert not dispatch(sessions, rid)
        scan = inspect_run(sessions, rid)
        assert scan["ready"] == 0 and scan["delay"] >= min(minimum, 3600)
        with sessions() as db:
            task = db.get(ProductionTask, task_id)
            assert task.status == "queued" and not task.lease_token and not task.model_preview
            assert task.attempts == index and task.state["decision_retries"] == 1
            assert task.state["model_service_retries"] == index
            info = task.error["model_retry"]
            assert info["number"] == index and info["limit"] == 6
            due = datetime.fromisoformat(info["at"])
            assert due.timestamp() == task.state["retry_after"]
            assert minimum <= (due - now).total_seconds() <= minimum + 60
            assert not db.scalar(select(GenerationJob))
        now = due - timedelta(microseconds=1)
        assert not dispatch(sessions, rid)
        assert len(calls) == index
        now = due
    runtime.execute(dispatch(sessions, rid), sessions)
    assert inspect_run(sessions, rid)["status"] == "succeeded"
    assert calls == ["保留用户的原始约束"] * 7
    with sessions() as db:
        task = db.get(ProductionTask, task_id)
        assert db.get(ProductionRun, rid).active_elapsed_ms == 700
        assert not task.error and not task.state.keys() & {
            "retry_after", "decision_feedback", "decision_retries", "model_service_retries",
        }
        assert not db.scalar(select(GenerationJob))


@pytest.mark.parametrize("detail", [{"retry_after_seconds": 604801}, {"retryable": False}])
def test_out_of_policy_responses_do_not_auto_dispatch(studio, monkeypatch, detail):
    def model(*_):
        error = unavailable()
        error.detail.update(detail)
        raise error

    monkeypatch.setitem(kernel._KERNELS, "fixture", model)
    sessions, _, rid = seeded(studio, max_model_service_retries=6)
    runtime.execute(claim(sessions, rid), sessions)
    assert not claim(sessions, rid)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        (task,) = service.tasks(db, run)
        assert run.status == "failed" and task.attempts == 1
        assert not task.error.get("model_retry") and "retry_after" not in task.state


def test_an_unavailable_model_does_not_block_other_tasks_or_override_pause(studio, monkeypatch):
    now = service.now()
    monkeypatch.setattr(service, "now", lambda: now)
    calls = []

    def model(_, packet, __):
        calls.append(packet["task"]["key"])
        if len(calls) == 1:
            raise unavailable(65)
        return {"kind": "finish", "message": "收到"}

    monkeypatch.setitem(kernel._KERNELS, "fixture", model)
    sessions, ids, rid = seeded(studio, plan(("first", {}), ("second", {})), max_parallel=1)
    runtime.execute(claim(sessions, rid), sessions)
    runtime.execute(claim(sessions, rid), sessions)
    assert calls == ["first", "second"] and not claim(sessions, rid)
    with sessions.begin() as db:
        command(db, ids, rid, "pause")
    now += timedelta(seconds=120)
    assert not claim(sessions, rid)
    with sessions.begin() as db:
        command(db, ids, rid, "resume")
    runtime.execute(claim(sessions, rid), sessions)
    assert calls == ["first", "second", "first"]
    with sessions() as db:
        assert db.get(ProductionRun, rid).status == "succeeded"


def test_explicit_retry_resets_only_automatic_service_wait(studio, monkeypatch):
    now = service.now()
    monkeypatch.setattr(service, "now", lambda: now)
    calls = []

    def model(*_):
        calls.append(1)
        if len(calls) <= 3:
            raise unavailable()
        return {"kind": "finish", "message": "完成"}

    monkeypatch.setitem(kernel._KERNELS, "fixture", model)
    sessions, ids, rid = seeded(studio, max_model_service_retries=1, max_retries=1)
    for _ in range(2):
        runtime.execute(claim(sessions, rid), sessions)
        now += timedelta(seconds=15)
    assert not claim(sessions, rid)
    with sessions.begin() as db:
        command(db, ids, rid, "retry")
    runtime.execute(claim(sessions, rid), sessions)
    assert not claim(sessions, rid)
    now += timedelta(seconds=15)
    runtime.execute(claim(sessions, rid), sessions)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        (task,) = service.tasks(db, run)
        assert run.status == "succeeded" and task.state["retries"] == 1
        assert len(calls) == 4
