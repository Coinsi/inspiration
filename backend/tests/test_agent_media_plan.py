"""Exercise model-selected standalone batches across a real chat approval boundary."""

# ruff: noqa: F811

import uuid

import pytest
from sqlalchemy import select

from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.modules.generation import jobs
from app.modules.harness import runtime, service
from tests.test_agent_authoring import Author
from tests.test_agent_plan_quotes import approve, change_inputs
from tests.test_harness_credit_retry import claim
from tests.test_media_workflow import studio  # noqa: F401


def batch(*prompts):
    return {
        "summary": "制作渡轮镜头",
        "items": [
            {"provider": "mock", "request_type": "video", "prompt": prompt}
            for prompt in prompts
        ],
    }


def load(author):
    author.action(
        kind="tool", tool="capabilities.discover",
        arguments={"names": ["media.models", "media.plan", "media.generate"]},
    )


def test_quoted_batch_has_no_submission_until_confirmed_then_independent_jobs(studio, monkeypatch):
    author = Author(studio, monkeypatch)
    load(author)
    drafts = batch("渡轮驶入港口", "渡轮离开港口")
    parent = author.action(kind="tool", tool="media.plan", arguments=drafts)
    with author.sessions() as db:
        proposal = db.get(ProductionRun, author.run_id)
        task = db.get(ProductionTask, parent)
        assert proposal.status == "needs_plan_approval", task.error
        assert proposal.policy["budget_points"] == 0
        assert task.state["pending_plan_estimate"]["count"] == 2
        assert task.state["pending_media_plan"]
        assert [step["arguments"]["prompt"] for step in proposal.plan["tasks"]] == [
            "渡轮驶入港口", "渡轮离开港口",
        ]
        assert not db.scalar(select(GenerationJob.id))
        revision = proposal.revision
    change_inputs(author)
    with author.sessions.begin() as db:
        changed = approve(author, db, uuid.uuid4(), revision)
        assert changed["status"] == "needs_plan_approval"
        assert "inputs" in changed["plan_estimate"]["changes"]
    key = uuid.uuid4()
    for _ in range(2):
        with author.sessions.begin() as db:
            result = approve(author, db, key, revision + 1)
            assert len(result["tasks"]) == 3
            root = db.get(ProductionTask, parent)
            assert root.status == "waiting_children"
            assert len(root.state["approved_media_plans"]) == 1
            assert not root.state.get("plan_grant")
            assert not db.scalar(select(GenerationJob.id))
    tickets = [claim(author.sessions, author.run_id) for _ in range(2)]
    assert len({item["task_id"] for item in tickets}) == 2
    dispatched = []
    monkeypatch.setattr(jobs, "dispatch", lambda db, job: dispatched.append(job.id))
    for ticket in tickets:
        runtime.execute(ticket, author.sessions)
        runtime.execute(ticket, author.sessions)
    with author.sessions() as db:
        rows = list(db.scalars(select(GenerationJob)))
        assert len(dispatched) == 2 and {j.id for j in rows} == set(dispatched)
        assert {j.input_snapshot["original_prompt"] for j in rows} == {
            "渡轮驶入港口", "渡轮离开港口",
        }
        assert len({j.input_snapshot["harness_origin"]["request_key"] for j in rows}) == 2
        assert len(db.get(ProductionRun, author.run_id).context["budget_reservations"]) == 2


@pytest.mark.parametrize("error", ["repeat", "unknown", "restricted", "oversized"])
def test_incomplete_batches_are_never_presented_as_ready(studio, monkeypatch, error):
    author = Author(studio, monkeypatch)
    if error in {"restricted", "oversized"}:
        with author.sessions.begin() as db:
            run = db.get(ProductionRun, author.run_id)
            if error == "oversized":
                run.policy = {**run.policy, "max_tasks": 1}
            else:
                task = service.tasks(db, run)[0]
                task.specification = {**task.specification, "allowed_tools": ["media.plan"]}
    load(author)
    args = batch("渡轮", "渡轮" if error == "repeat" else "灯塔")
    if error == "unknown":
        args["items"][0]["provider"] = "missing"
    parent = author.action(kind="tool", tool="media.plan", arguments=args)
    with author.sessions() as db:
        task = db.get(ProductionTask, parent)
        assert "pending_media_plan" not in task.state and "pending_plan" not in task.state
        assert task.status == ("failed" if error == "restricted" else "queued")
        if error == "repeat":
            assert task.state["steps"][-1]["receipt"]["status"] == "failed"
        elif error == "restricted":
            assert not task.state["loaded_tools"]
        else:
            assert task.state.get("decision_feedback")
        assert not db.scalar(select(GenerationJob.id))


@pytest.mark.parametrize("action", ["duplicate", "direct", "delegate"])
def test_coordinator_cannot_spend_unused_authority_or_reopen_completed_batch(
    studio, monkeypatch, action
):
    from app.modules.harness import media_plan

    author = Author(studio, monkeypatch)
    load(author)
    args = batch("渡轮", "灯塔")
    parent = author.action(kind="tool", tool="media.plan", arguments=args)
    with author.sessions.begin() as db:
        revision = db.get(ProductionRun, author.run_id).revision
        approve(author, db, uuid.uuid4(), revision)
        run = db.get(ProductionRun, author.run_id)
        for child in service.tasks(db, run):
            if child.parent_id:
                child.status = "succeeded"
        db.flush()
        service.reconcile(db, run)
    if action == "duplicate":
        args["items"].reverse()
        args["summary"] = "换个名称"
        author.action(kind="tool", tool=media_plan.TOOL, arguments=args)
    elif action == "direct":
        author.action(kind="tool", tool="media.generate", arguments=args["items"][0])
    else:
        author.action(kind="delegate", plan={
            "summary": "继续", "tasks": [{"key": "extra", "goal": "额外生成"}],
        })
    with author.sessions() as db:
        task = db.get(ProductionTask, parent)
        assert task.status == "queued" and task.state.get("decision_feedback")
        assert len(service.tasks(db, db.get(ProductionRun, author.run_id))) == 3
        assert not db.scalar(select(GenerationJob.id))


@pytest.mark.parametrize("loaded", [False, True])
def test_batch_estimate_sent_to_single_tool_is_corrected_without_spending(
    studio, monkeypatch, loaded
):
    author = Author(studio, monkeypatch)
    load(author)
    if loaded:
        author.action(
            kind="tool", tool="capabilities.discover", arguments={"names": ["media.estimate"]},
        )
    args = batch("灯塔", "渡轮")
    parent = author.action(kind="tool", tool="media.estimate", arguments=args)
    with author.sessions() as db:
        task = db.get(ProductionTask, parent)
        assert "media.plan" in task.state["decision_feedback"]
        assert task.status == "queued" and not task.state.get("pending_plan")
        assert not db.scalar(select(GenerationJob.id))
    assert author.action(kind="tool", tool="media.plan", arguments=args) == parent
    with author.sessions() as db:
        task = db.get(ProductionTask, parent)
        assert task.status == "waiting_plan" and not task.state.get("decision_feedback")
        assert not db.scalar(select(GenerationJob.id))
