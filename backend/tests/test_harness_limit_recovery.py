"""A policy patch can resume only the work blocked by that run's own ceilings."""

# ruff: noqa: F811
import uuid
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.core.errors import QuotaExceeded
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask
from app.modules.harness import kernel, resources, runtime, service
from app.modules.tools.invocation import _failure
from tests.test_harness_runtime import command, seeded
from tests.test_media_workflow import studio  # noqa: F401


def test_changing_parallelism_cannot_repeat_a_blocked_model_decision(studio, monkeypatch):
    sessions, ids, rid = seeded(studio, max_model_tokens=120)
    calls = []

    def decide(*args):
        calls.append(True)
        return {"kind": "finish", "message": "完成"}

    monkeypatch.setitem(kernel._KERNELS, "fixture", decide)
    ticket = runtime._schedule(sessions, rid, allow_dispatch=True)
    runtime.execute(ticket, sessions)
    with sessions() as db:
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert task.status == "failed" and task.error["code"] == "QUOTA_EXCEEDED"
        prior = task.error
        for patch in [{"max_parallel": 5}, {"max_model_tokens": 120}, {"max_model_tokens": 10}]:
            command(db, ids, rid, "update_limits", limits=patch)
            db.commit()
            assert task.status == "failed" and task.error == prior
            assert db.get(ProductionRun, rid).status == "failed"
        required = task.error["detail"]["run_limits"]["max_model_tokens"]
        assert required > 120 and not calls
        command(db, ids, rid, "update_limits", limits={"max_model_tokens": required - 1})
        db.commit()
        assert task.status == "failed" and task.attempts == 1
        assert service.claim(db, rid) is None
        command(db, ids, rid, "update_limits", limits={"max_model_tokens": required + 1024})
        db.commit()
        assert task.status == "queued" and not task.error
    runtime.execute(runtime._schedule(sessions, rid, allow_dispatch=True), sessions)
    with sessions() as db:
        assert db.get(ProductionRun, rid).status == "succeeded"
        assert len(db.scalars(select(ProductionAttempt)).all()) == 2
        assert calls == [True]


@pytest.mark.parametrize("error", [
    {},
    {"message_key": "sandbox.dailyLimit"},
    {"detail": {"reason": "insufficient_personal_credits"}},
    {"detail": {"run_limits": {"max_parallel": 8}}},
    {"detail": {"run_limits": {"max_preview_jobs": True}}},
    {"detail": {"run_limits": {}}},
    {"detail": {"run_limits": {"max_preview_jobs": 2}, "reason": "insufficient_personal_credits"}},
    {
        "message_key": (
            "harness.insufficientProductionBudgetIncludingReservationsForOtherParallelSteps"
        )
    },
    {"message_key": "harness.theSameResourceCannotBeReservedForAnotherTask"},
])
def test_other_quotas_or_malformed_errors_cannot_be_replayed_by_a_patch(studio, error):
    sessions, ids, rid = seeded(studio, max_preview_jobs=0)
    with sessions() as db:
        ticket = service.claim(db, rid)
        service.finish_attempt(
            db, ticket, status="failed", error={"code": "QUOTA_EXCEEDED", **error}
        )
        db.commit()
        command(db, ids, rid, "update_limits", limits={"max_preview_jobs": 5, "max_parallel": 8})
        db.commit()
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert task.status == "failed" and task.attempts == 1
        assert db.get(ProductionRun, rid).status == "failed"


def test_all_insufficient_dimensions_survive_tool_receipt_and_separate_patches(studio):
    sessions, ids, rid = seeded(studio, max_output_storage_bytes=80, max_media_transfer_bytes=50)
    with sessions() as db:
        ticket = service.claim(db, rid)
        run = db.get(ProductionRun, rid)
        resources.reserve_units(run, "old", {"output_storage_bytes": 11})
        with pytest.raises(QuotaExceeded) as exc:
            resources.reserve_render(run, "test", {}, cap=100)
        error = _failure(exc.value).model_dump(mode="json")
        assert error["detail"] == {"run_limits": {
            "max_output_storage_bytes": 111, "max_media_transfer_bytes": 100
        }}
        assert "preview_reservations" not in run.context
        assert len(run.context["resource_reservations"]) == 1
        service.finish_attempt(db, ticket, status="failed", error=error)
        db.commit()
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        command(db, ids, rid, "update_limits", limits={"max_output_storage_bytes": 120})
        db.commit()
        assert task.status == "failed" and task.error == error
        command(db, ids, rid, "update_limits", limits={"max_media_transfer_bytes": 100})
        db.commit()
        assert task.status == "queued" and task.attempts == 1
        assert db.get(ProductionRun, rid).status == "running"


def test_pending_siblings_and_personal_balances_are_not_run_limits():
    run = SimpleNamespace(policy={"max_output_storage_bytes": 100}, context={})
    resources.reserve_units(run, "one", {"output_storage_bytes": 80}, job_id="pending")
    with pytest.raises(QuotaExceeded) as exc:
        resources.reserve_units(run, "two", {"output_storage_bytes": 60}, pending_jobs={"pending"})
    assert _failure(exc.value).detail == {"capacity": {"output_storage_bytes": 60}}
    forged = QuotaExceeded("external", {"run_limits": {"max_preview_jobs": 13}})
    assert _failure(forged).detail == {}


def test_measured_overruns_and_preview_attempts_do_not_grant_implicit_retries():
    run = SimpleNamespace(policy={"max_preview_jobs": 0, "max_model_tokens": 100}, context={})
    with pytest.raises(QuotaExceeded) as exc:
        resources.reserve_render(run, "preview", {})
    assert exc.value.detail == {"run_limits": {"max_preview_jobs": 1}}
    resources.reserve_units(run, "one", {"model_tokens": 90})
    resources.settle_units(run, "one", {"model_tokens": 130})
    with pytest.raises(QuotaExceeded) as exc:
        resources.ensure_limits(run)
    assert exc.value.detail == {"run_limits": {"max_model_tokens": 130}}


@pytest.mark.parametrize(("key", "unit", "field"), [
    ("harness.theBudgetForThisProductionIsInsufficientUnitThe", "model_tokens", "max_model_tokens"),
    (
        "harness.thisProductionHasExceededTheResourceLimitUnitPlease",
        "model_tokens", "max_model_tokens",
    ),
    ("harness.theNumberOfPreviewAttemptsForThisProductionHas", None, "max_preview_jobs"),
])
def test_upgrade_can_recover_recognized_legacy_errors_only_by_raising_their_limit(
    studio, key, unit, field
):
    sessions, ids, rid = seeded(studio, max_preview_jobs=0, max_model_tokens=0)
    with sessions() as db:
        ticket = service.claim(db, rid)
        error = {"code": "QUOTA_EXCEEDED", "message_key": key}
        if unit:
            error["message_args"] = {"unit": unit}
        service.finish_attempt(db, ticket, status="failed", error=error)
        db.commit()
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        command(db, ids, rid, "update_limits", limits={"max_active_seconds": 8600})
        db.commit()
        assert task.status == "failed"
        command(db, ids, rid, "update_limits", limits={field: 25})
        db.commit()
        assert task.status == "queued" and task.attempts == 1
