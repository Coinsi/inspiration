"""Keep autonomous budget authority inside the tasks the user actually approved."""
# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import select

from app.core.errors import Forbidden
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.modules.generation import jobs
from app.modules.harness import job_authorization, runtime, service
from app.modules.harness.plan_contracts import generation_allowed
from tests.test_agent_authoring import Author
from tests.test_agent_plan_quotes import approve, suggest
from tests.test_harness_credit_retry import claim
from tests.test_harness_runtime import command
from tests.test_media_workflow import studio  # noqa: F401


def step():
    return {
        "key": "extra", "goal": "Another scene", "kind": "tool", "tool": "media.generate",
        "arguments": {"provider": "mock", "prompt": "Another scene"},
        "expected_output": "artifact",
    }


@pytest.mark.parametrize("mode", ["direct", "delegate", "steer"])
def test_fixed_plan_cannot_become_autonomous_through_parent_or_rework(studio, monkeypatch, mode):
    author = Author(studio, monkeypatch)
    root, revision = suggest(author)
    with author.sessions.begin() as db:
        result = approve(author, db, uuid.uuid4(), revision)
        run = db.get(ProductionRun, author.run_id)
        parent, child = service.tasks(db, run)
        assert parent.id == root and not generation_allowed(run, parent)
        assert generation_allowed(run, child)
        if mode == "steer":
            command(db, author.ids, run.id, "steer", task_ids=[child.id], message="改成落日")
            assert child.status == "superseded"
            replacement, = [t for t in service.tasks(db, run) if t.state.get("replaces")]
            assert not generation_allowed(run, replacement)
        else:
            child.status = "succeeded"
            db.flush()
            service.reconcile(db, run)
        assert result["policy"]["budget_points"] == 1000
    if mode == "delegate":
        target = author.action(kind="delegate", plan={"summary": "Extra", "tasks": [step()]})
    else:
        target = author.action(kind="tool", tool="media.generate", arguments=step()["arguments"])
    with author.sessions() as db:
        task = db.get(ProductionTask, target)
        assert task.status == "queued" and "media.plan" in task.state["decision_feedback"]
        assert not db.scalar(select(GenerationJob.id))
        assert "budget_reservations" not in db.get(ProductionRun, author.run_id).context
    # A new proposal remains possible but has no generation authority on its own.
    assert author.action(kind="plan", plan={"summary": "Extra", "tasks": [step()]}) == target
    with author.sessions() as db:
        assert db.get(ProductionRun, author.run_id).status == "needs_plan_approval"
        assert not db.scalar(select(GenerationJob.id))


@pytest.mark.parametrize("budget", [0, 1000])
def test_budget_can_flow_down_an_approved_agent_branch_only(studio, monkeypatch, budget):
    author = Author(studio, monkeypatch)
    root = author.action(kind="plan", plan={
        "summary": "Delegate to an autonomous task",
        "tasks": [{"key": "director", "goal": "Prepare and produce a film"}],
    })
    with author.sessions.begin() as db:
        run = db.get(ProductionRun, author.run_id)
        approve(author, db, uuid.uuid4(), run.revision, budget=budget)
        parent, director = service.tasks(db, run)
        assert parent.id == root and not generation_allowed(run, parent)
        assert generation_allowed(run, director) == bool(budget)
    target = author.action(kind="delegate", plan={"summary": "Scene", "tasks": [step()]})
    with author.sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        _, task, *children = service.tasks(db, run)
        assert task.id == target
        if budget:
            child, = children
            assert generation_allowed(run, child)
            assert child.state["generation_grant"] == task.state["generation_grant"]
        else:
            assert not children and "media.plan" in task.state["decision_feedback"]


def test_authority_is_checked_again_before_provider_but_receipts_can_settle(studio, monkeypatch):
    author = Author(studio, monkeypatch)
    _, revision = suggest(author)
    with author.sessions.begin() as db:
        approve(author, db, uuid.uuid4(), revision)
    monkeypatch.setattr(jobs, "dispatch", lambda db, job: None)
    runtime.execute(claim(author.sessions, author.run_id), author.sessions)
    with author.sessions.begin() as db:
        run = db.get(ProductionRun, author.run_id)
        job, = db.scalars(select(GenerationJob))
        assert job_authorization.validate_job(db, job)
        run.context = {**run.context, "plan_grants": []}
        db.flush()
        with pytest.raises(Forbidden):
            job_authorization.validate_job(db, job)
        job.external_job_id = "accepted-before-revocation"
        db.flush()
        assert job_authorization.validate_job(db, job, phase="receipt")
