"""A chat approval binds the exact quoted inputs, not just a spending ceiling."""
# ruff: noqa: F811

import uuid

import pytest
from sqlalchemy import func, select

from app.core.errors import Conflict
from app.models.creation import Creation
from app.models.generation import GenerationJob, ProviderConfig
from app.models.harness import ProductionEvent, ProductionRun, ProductionTask
from app.models.identity import Project
from app.modules.conversation.production import publish
from app.modules.generation import jobs
from app.modules.harness import runtime
from tests.test_agent_authoring import Author
from tests.test_creative_models import group
from tests.test_harness_credit_retry import claim
from tests.test_harness_runtime import command
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_model_channels import add, setup
from tests.test_production_scaling import queries


def suggest(author, provider="mock", count=1):
    root = author.action(kind="plan", plan={
        "summary": "Make a film",
        "tasks": [
            {
                "kind": "tool", "tool": "media.generate", "expected_output": "artifact",
                "key": f"shot{i}", "goal": f"Shot {i}",
                "arguments": {"provider": provider, "prompt": f"Scene {i}"},
            }
            for i in range(count)
        ],
    })
    with author.sessions() as db:
        task = db.get(ProductionTask, root)
        assert task.status == "waiting_plan"
        assert task.state["pending_plan_estimate"]["status"] == "estimated"
        assert set(task.state["pending_quote_pins"]) == {"model", "price", "inputs"}
        return task.id, db.get(ProductionRun, author.run_id).revision


def change_inputs(author):
    with author.sessions.begin() as db:
        project = db.get(Project, uuid.UUID(author.ids["project"]))
        project.settings = {
            **project.settings, "creative_preferences": {"generation_guidance": "Warm light"},
        }


def approve(author, db, key, revision, *, budget=1000):
    return command(
        db, author.ids, author.run_id, "approve_plan",
        expected_revision=revision, request_key=key, budget_points=budget,
    )


@pytest.mark.parametrize("change", ["guidance", "route", "price", "upgrade"])
def test_changed_proposal_cannot_be_approved_by_repeating_the_same_click(
    studio, monkeypatch, change
):
    client, _, ids = studio
    root, cid = setup(client, ids["project"])
    profile = add(
        client, root, cid, protocol="mock", price={"mode": "per_request", "amount": "1.25"}
    )
    author = Author(studio, monkeypatch)
    task_id, revision = suggest(author, profile["provider_name"])
    if change == "guidance":
        change_inputs(author)
    elif change == "route":
        result = client.put(root + f"/model-channels/{cid}", json={
            "name": "updated", "endpoint": "https://example.invalid/test", "revision": 1,
            "token": "local-alternate-placeholder",
        })
        assert result.status_code == 200, result.text
    else:
        with author.sessions.begin() as db:
            if change == "price":
                item = db.scalar(select(ProviderConfig).where(
                    ProviderConfig.provider_name == profile["provider_name"]
                ))
                item.config = {
                    **item.config, "price": {"mode": "per_request", "amount": "1.35"},
                }
            else:
                task = db.get(ProductionTask, task_id)
                task.state = {
                    k: v for k, v in task.state.items() if k != "pending_quote_pins"
                }
    key = uuid.uuid4()
    for _ in range(2):
        with author.sessions.begin() as db:
            result = approve(author, db, key, revision)
            run = db.get(ProductionRun, author.run_id)
            assert run.revision == revision + 1 and run.status == "needs_plan_approval"
            assert result["policy"]["budget_points"] == 0
            assert "generate" not in run.policy["effects"]
            assert not run.context.get("plan_grants") and len(result["tasks"]) == 1
            estimate = result["plan_estimate"]
            expected = {
                "guidance": "inputs", "route": "model", "price": "price", "upgrade": "refresh",
            }
            assert expected[change] in estimate["changes"]
            if change == "price":
                assert float(estimate["points"]) == 1.35
                assert float(estimate["previous_points"]) == 1.25
            assert publish(db, run).context["production"]["plan_estimate"] == estimate
            assert not db.scalar(select(GenerationJob.id))
            events = list(db.scalars(select(ProductionEvent).where(
                ProductionEvent.request_key == key
            )))
            assert len(events) == 1 and events[0].payload.get("result") == "quote_changed"

    with author.sessions() as db:
        with pytest.raises(Conflict):
            approve(author, db, key, revision, budget=100)
        db.rollback()
        with pytest.raises(Conflict):
            approve(author, db, uuid.uuid4(), revision)
        db.rollback()
        accepted = approve(author, db, uuid.uuid4(), revision + 1)
        assert len(accepted["tasks"]) == 2
        task = db.get(ProductionTask, task_id)
        assert "pending_quote_pins" not in task.state
        assert accepted["policy"]["budget_points"] == 1000


@pytest.mark.parametrize("changed", [False, True])
def test_post_approval_drift_never_dispatches_an_unreviewed_job(studio, monkeypatch, changed):
    author = Author(studio, monkeypatch)
    _, revision = suggest(author)
    with author.sessions.begin() as db:
        approve(author, db, uuid.uuid4(), revision)
    if changed:
        change_inputs(author)
    dispatched = []
    monkeypatch.setattr(jobs, "dispatch", lambda db, job: dispatched.append(job.id))
    ticket = claim(author.sessions, author.run_id)
    runtime.execute(ticket, author.sessions)
    with author.sessions() as db:
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert task.specification["contract"]["preflight"]["approval"]
        assert task.status == ("failed" if changed else "waiting_job"), task.error
        expected = int(not changed)
        assert db.scalar(select(func.count()).select_from(Creation)) == expected
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == expected
        assert len(dispatched) == expected
        run = db.get(ProductionRun, author.run_id)
        assert len(run.context.get("budget_reservations", {})) == expected


def test_routed_approval_preflights_all_shots_with_one_live_quote(studio, monkeypatch):
    from app.modules.generation import workbench

    client, _, ids = studio
    profiles = []
    for n in (1, 2):
        root, cid = setup(client, ids["project"], name=f"Channel {n}")
        profiles.append(add(
            client, root, cid, protocol="mock", model=f"mock-{n}",
            price={"mode": "per_request", "amount": "1.25"},
        ))
    provider = group(client, root, profiles)["provider_name"]
    author = Author(studio, monkeypatch)
    _, revision = suggest(author, provider, count=48)
    batches = []
    original = workbench.estimate_many

    def observed(db, ctx, items, **kwargs):
        batches.append(len(items))
        return original(db, ctx, items, **kwargs)

    monkeypatch.setattr(workbench, "estimate_many", observed)
    with author.sessions.begin() as db:
        with queries(db) as statements:
            result = approve(author, db, uuid.uuid4(), revision)
        print("48 shot approval", len(statements), "SELECTs")
        assert len(result["tasks"]) == 49 and batches == [48]
        assert len(statements) <= 32

    dispatched = []
    monkeypatch.setattr(jobs, "dispatch", lambda db, job: dispatched.append(job.id))
    ticket = claim(author.sessions, author.run_id)
    runtime.execute(ticket, author.sessions)
    with author.sessions() as db:
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert task.status == "waiting_job", task.error
    assert len(dispatched) == 1 and batches == [48]
