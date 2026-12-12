"""Large histories and a process loss at the decision / tool boundary."""

# ruff: noqa: F811
import json
import uuid
from datetime import timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import event, select

from app.core.errors import QuotaExceeded
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask
from app.modules.harness import kernel, resources, runtime, service
from tests.test_harness_credit_retry import claim
from tests.test_harness_runtime import registered_fixture_kernel, seeded  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401


def test_accounting_after_1500_calls_bounds_live_state_without_refunding_unknown_usage():
    run = SimpleNamespace(context={}, policy={"max_model_tokens": 100000000})
    total, unknown, transferred = 0, 0, 0
    for i in range(1500):
        attempt = SimpleNamespace(id=uuid.uuid4(), operation={})
        ticket = {"attempt_id": str(attempt.id)}
        media = [{"type": "image_url"}] if i % 5 == 0 else []
        packet = {"goal": "镜头"}
        resources.reserve_model(run, ticket, packet, media, attempt=attempt)
        before = attempt.operation["model_reservation"]["reserved"]
        transferred += before.get("media_transfer_bytes", 0)
        if i % 8:
            total += i
            usage = {"total_tokens": i}
        else:
            unknown += before["model_tokens"]
            usage = None
        resources.settle_model(run, ticket, usage, attempt=attempt)
        if i == 0:
            first = attempt
        if i % 50 == 0:
            run.context = json.loads(json.dumps(run.context))
        assert len(run.context["resource_reservations"]) <= 26
    snapshot = resources.summary(run)
    assert snapshot["model_tokens"]["measured"] == total
    assert snapshot["model_tokens"]["reserved_or_unknown"] == unknown
    assert snapshot["media_transfer_bytes"]["reserved_or_unknown"] == transferred
    assert len(json.dumps(run.context)) < 7000
    ticket = {"attempt_id": str(first.id)}
    resources.reserve_model(run, ticket, packet, [{"type": "image_url"}], attempt=first)
    resources.settle_model(run, ticket, {"total_tokens": 1}, attempt=first)
    assert resources.summary(run) == snapshot
    with pytest.raises(QuotaExceeded):
        resources.reserve_model(run, ticket, {"goal": "different"}, [], attempt=first)


def test_pre_upgrade_elapsed_rebuilds_once_and_late_result_cannot_double_it(studio):
    sessions, _, rid = seeded(studio)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        task = service.tasks(db, run)[0]
        run.active_elapsed_ms = None
        for number in range(1, 1501):
            db.add(
                ProductionAttempt(
                    task_id=task.id,
                    number=number,
                    lease_token=uuid.uuid4(),
                    status="succeeded",
                    operation={"phase": "tool", "elapsed_ms": 500},
                )
            )
        task.attempts = 1500
        db.commit()
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        rows = service.tasks(db, run)
        calls = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: calls.append(a[2]))
        assert resources.active_seconds(db, run, rows) == 750
        assert len(calls) == 1
        for _ in range(25):
            assert resources.active_seconds(db, run, rows) == 750
        assert len(calls) == 1
        db.commit()
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        assert run.active_elapsed_ms == 750000
        rows = service.tasks(db, run)
        calls.clear()
        event.listen(db.connection(), "before_cursor_execute", lambda *a: calls.append(a[2]))
        assert resources.active_seconds(db, run, rows) == 750
        assert not calls
        a = db.scalar(select(ProductionAttempt).where(ProductionAttempt.number == 1500))
        resources.record_elapsed(a, run=run)
        assert run.active_elapsed_ms == 750000


@pytest.mark.parametrize("changed", [False, True])
def test_reuse_decisions_only_for_unchanged_inputs_after_a_crash(studio, monkeypatch, changed):
    sessions, _, rid = seeded(studio, max_retries=0)
    calls = []

    def model(*_):
        calls.append(1)
        return kernel.DecisionResult(
            {"kind": "finish", "message": "original" if len(calls) == 1 else "fresh"},
            {"total_tokens": 91},
        )

    monkeypatch.setitem(kernel._KERNELS, "fixture", model)
    first = claim(sessions, rid)
    with sessions() as db:
        data = runtime.prepare(db, first)
        _, task, attempt = service.lock_attempt(db, first)
        run = db.get(ProductionRun, rid)
        resources.reserve_model(run, first, data["packet"], [], attempt=attempt)
        db.commit()
    action, usage = kernel.decide_with_usage("fixture", {}, data["packet"])
    with sessions() as db:
        runtime.save_decision(db, first, action, usage)
        db.commit()
    # Lose the worker after the decision and usage were committed but before tool dispatch.
    with sessions() as db:
        task = db.get(ProductionTask, uuid.UUID(first["task_id"]))
        task.lease_expires_at = service.now() - timedelta(seconds=1)
        if changed:
            task.goal = "different request"
        db.commit()
    assert claim(sessions, rid) is None
    ticket = claim(sessions, rid)
    assert ticket
    runtime.execute(ticket, sessions)
    if changed:
        runtime.execute(claim(sessions, rid), sessions)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        assert run.status == "succeeded", run.error
        task = service.tasks(db, run)[0]
        assert task.result["message"] == ("fresh" if changed else "original")
        assert len(calls) == (2 if changed else 1)
        assert resources.summary(run)["model_tokens"]["measured"] == 91 * len(calls)
        assert not task.state.get("pending_action")
        assert db.get(ProductionAttempt, uuid.UUID(first["attempt_id"])).status == "reconciled"


@pytest.mark.parametrize("change", ["none", "file", "answer", "authorization"])
def test_pause_preserves_decision_only_for_the_same_semantic_inputs(studio, monkeypatch, change):
    from tests.test_harness_runtime import command

    sessions, ids, rid = seeded(studio)
    decisions = []

    def model(_config, packet, media):
        decisions.append(1)
        return {"kind": "finish", "message": "prior" if len(decisions) == 1 else "fresh"}

    monkeypatch.setitem(kernel._KERNELS, "fixture", model)
    ticket = claim(sessions, rid)
    with sessions() as db:
        data = runtime.prepare(db, ticket)
        db.commit()
    action, usage = kernel.decide_with_usage("fixture", {}, data["packet"])
    with sessions() as db:
        command(db, ids, rid, "pause")
        db.commit()
        runtime.save_decision(db, ticket, action, usage)
        db.commit()
        runtime.apply_action(db, ticket, action)
        db.commit()
        run = db.get(ProductionRun, rid)
        task = service.tasks(db, run)[0]
        assert task.state.get("pending_model_context")
        if change == "file":
            run.context = {
                **run.context,
                "project_files": [{"kind": "novel", "id": str(uuid.uuid4())}],
            }
        elif change == "answer":
            task.state = {**task.state, "answer": "改用另一段"}
        elif change == "authorization":
            run.policy = {**run.policy, "effects": ["read"]}
        db.commit()
        command(db, ids, rid, "resume")
        db.commit()

    runtime.execute(claim(sessions, rid), sessions)
    if change != "none":
        runtime.execute(claim(sessions, rid), sessions)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        task = service.tasks(db, run)[0]
        assert run.status == "succeeded", (run.error, task.error)
        assert len(decisions) == (1 if change == "none" else 2)
        assert task.result["message"] == ("prior" if change == "none" else "fresh")
        assert not task.state.get("pending_model_context")
