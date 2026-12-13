"""Destination approvals are bound to the project version and actual requests."""

# ruff: noqa: F811
import copy
import uuid

import pytest
from sqlalchemy import event, func, select

from app.core.config import settings
from app.core.errors import Conflict, Forbidden, NotFound
from app.models.asset import Asset
from app.models.conversation import ConversationMessage
from app.models.creation import Creation
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.models.shot import Shot
from app.modules.generation import jobs
from app.modules.harness import service, target_plan
from app.modules.tools.contracts import ToolContext
from tests.test_agent_authoring import Author
from tests.test_agent_canvas import execute_children
from tests.test_agent_inpaint import setup
from tests.test_generation_billing import account
from tests.test_harness_context import context
from tests.test_harness_runtime import command
from tests.test_media_workflow import studio  # noqa: F401


def ref(kind, row):
    return {"kind": kind, "id": str(row.id), "expected_updated_at": row.updated_at.isoformat()}


def inputs(studio, count=2):
    _, sessions, ids = studio
    items = []
    with sessions.begin() as db:
        shot = db.get(Shot, uuid.UUID(ids["shot"]))
        for i in range(count):
            if i % 2:
                row = Asset(
                    project_id=shot.project_id, type="character", name=f"阿宁 {i}", code=f"A{i}"
                )
                db.add(row)
                db.flush()
                target = ref("asset", row)
            elif i:
                row = Shot(
                    project_id=shot.project_id, scene_id=shot.scene_id, code=f"SH{i}",
                    ordinal=i + 1, title=f"港口 {i}",
                )
                db.add(row)
                db.flush()
                target = ref("shot", row)
            else:
                target = ref("shot", shot)
            items.append(
                {"target": target, "generation": {"provider": "mock", "prompt": f"清晨的海雾 {i}"}}
            )
    return {"items": items}


def draft(studio, monkeypatch, data):
    author = Author(studio, monkeypatch)
    author.action(
        kind="tool", tool="capabilities.discover", arguments={"names": ["media.target_plan"]}
    )
    parent = author.action(kind="tool", tool="media.target_plan", arguments=data)
    with author.sessions() as db:
        task = db.get(ProductionTask, parent)
        assert task.status == "waiting_plan", (task.status, task.error, task.state.get("steps"))
        prod = db.get(ConversationMessage, author.message_id).context["production"]
        assert prod["status"] == "needs_plan_approval"
        quote = prod["plan_estimate"]
        assert quote["status"] == "estimated"
        assert [item["target"]["target_id"] for item in quote["items"]] == [
            item["target"]["id"] for item in data["items"]
        ]
        for step, item in zip(prod["plan"]["tasks"], quote["items"], strict=True):
            assert item["target"]["target_name"] in step["goal"]
        assert str(len(data["items"])) in prod["plan"]["summary"]
        assert "binding_digest" not in str(prod)
    return author


def approve(author, budget=100):
    key = uuid.uuid4()
    for _ in range(2):
        with author.sessions.begin() as db:
            command(
                db,
                author.ids,
                author.run_id,
                "approve_plan",
                budget_points=budget,
                request_key=key,
                expected_revision=1,
            )


def test_shot_and_character_sheet_return_to_chosen_destinations(studio, monkeypatch):
    _, sessions, ids = studio
    data = inputs(studio)
    author = draft(studio, monkeypatch, data)
    with sessions() as db:
        assert not db.scalar(select(GenerationJob))
    approve(author)
    execute_children(author, 4)
    with sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        tasks = [t for t in service.tasks(db, run) if t.parent_id]
        assert len(tasks) == 2
        assert all(t.status == "succeeded" for t in tasks), [(t.status, t.error) for t in tasks]
        assert len(run.context["budget_reservations"]) == 2
        records = db.scalars(select(GenerationJob)).all()
        assert {j.target_type for j in records} == {"shot", "asset"}
        assert len(records) == db.scalar(select(func.count()).select_from(Generation)) == 2
        assert not db.scalar(select(Creation))
        by_id = {str(task.id): task for task in tasks}
        for job in records:
            snapshot = job.input_snapshot
            step = by_id[snapshot["harness_origin"]["task_id"]]
            assert snapshot["original_prompt"] == step.specification["arguments"]["prompt"]
            assert step.result["data"]["technical_validated"]
            if job.target_type == "asset":
                assert snapshot["asset_sheet"] == "character"
                assert "五视图" in snapshot["prompt"]
                assert not db.get(Asset, job.target_id).representative_blob_hash
            else:
                assert str(job.target_id) == ids["shot"]
                assert not db.get(Shot, job.target_id).selected_generation_id
            tampered = {**snapshot, "prompt": "替换未授权的内容"}
            with pytest.raises(Conflict):
                target_plan.validate_job(step, job, tampered)
    author.action(kind="finish", message="候选已保存")


def test_target_changes_invalidate_approval_without_creating_jobs(studio, monkeypatch):
    _, sessions, ids = studio
    data = inputs(studio)
    author = draft(studio, monkeypatch, data)
    with sessions.begin() as db:
        db.get(Shot, uuid.UUID(ids["shot"])).title = "替换后的镜头"
    with pytest.raises(Conflict):
        approve(author)
    with sessions() as db:
        assert not db.scalar(select(GenerationJob))
        assert db.get(ProductionRun, author.run_id).status == "needs_plan_approval"


@pytest.mark.parametrize("changed", [False, True])
def test_paying_for_specific_reference_once_and_late_target_change(studio, monkeypatch, changed):
    _, sessions, ids = studio
    _, posts, mask = setup(studio, monkeypatch)
    data = inputs(studio, count=1)
    data["items"][0]["generation"].update(provider=mask["provider"], references=[mask["reference"]])
    author = draft(studio, monkeypatch, data)
    approve(author, 2)
    monkeypatch.setattr(settings, "celery_eager", False)
    execute_children(author, 1)
    with sessions.begin() as db:
        pending = db.scalar(select(GenerationJob).where(GenerationJob.status == "pending"))
        assert pending
        jid = pending.id
        assert pending.input_snapshot["references"][0]["blob_hash"] == mask["expected_blob_hash"]
        if changed:
            db.get(Shot, uuid.UUID(ids["shot"])).title = "更新了构图"
    with sessions() as db:
        jobs.execute(db, jid)
        jobs.execute(db, jid)
        job = db.get(GenerationJob, jid)
        assert job.status == ("failed" if changed else "succeeded"), job.error
    if changed:
        assert not posts and account(studio) == (1000, 0)
    else:
        assert len(posts) == 1 and b'name="image[]"' in posts[0]
        assert account(studio) == (875, 0)


def test_scope_version_and_duplicate_guards(studio):
    _, sessions, _ = studio
    data = inputs(studio, count=1)
    with sessions() as db:
        ctx = context(db, studio[2])
        target = data["items"][0]["target"]
        wrong = ToolContext(scope=[{"target_type": "shot", "target_id": str(uuid.uuid4())}])
        with pytest.raises(Forbidden):
            target_plan.compile_plan(db, ctx, wrong, target_plan.Request(**data))
        for turn in (
            ToolContext(scope=wrong.scope, input_context={"project_files": [target]}),
            ToolContext(scope=[{"target_type": "script", "target_id": target["id"]}]),
            ToolContext(input_context={"project_files": [target], "narrowed_scope": True}),
        ):
            with pytest.raises(Forbidden):
                target_plan.compile_plan(db, ctx, turn, target_plan.Request(**data))
        stale = {**target, "expected_updated_at": "2000-01-01T10:00:00Z"}
        pinned = ToolContext(input_context={"project_files": [stale]})
        with pytest.raises(Conflict):
            target_plan.compile_plan(db, ctx, pinned, target_plan.Request(**data))
        repeated = target_plan.Request(items=data["items"] * 2)
        with pytest.raises(Conflict):
            target_plan.compile_plan(db, ctx, ToolContext(), repeated)
        variant = copy.deepcopy(data["items"][0])
        variant["generation"].update(count=2, prompt=" 清晨的海雾 0  ")
        with pytest.raises(Conflict):
            target_plan.compile_plan(
                db, ctx, ToolContext(), target_plan.Request(items=data["items"] + [variant])
            )
        other = copy.deepcopy(data)
        other["items"][0]["target"]["id"] = str(uuid.uuid4())
        with pytest.raises(NotFound):
            target_plan.compile_plan(db, ctx, ToolContext(), target_plan.Request(**other))


def test_64_targets_share_the_catalog_and_reference_queries(studio, monkeypatch):
    _, sessions, ids = studio
    _, posts, mask = setup(studio, monkeypatch)
    data = inputs(studio, count=64)
    for item in data["items"]:
        item["generation"].update(provider=mask["provider"], references=[mask["reference"]])
    with sessions() as db:
        ctx = context(db, ids)
        selects = []

        @event.listens_for(db.connection(), "before_cursor_execute")
        def record(_conn, _cursor, statement, *_):
            if statement.lstrip().upper().startswith("SELECT"):
                selects.append(statement[:80])

        plan = target_plan.compile_plan(db, ctx, ToolContext(), target_plan.Request(**data))
        assert len(plan.bindings) == 64 and not posts
        assert len({b["target"]["id"] for b in plan.bindings.values()}) == 64
        print("64 target quote SELECTs", len(selects))
        assert len(selects) <= 12, selects
        assert all(
            b["references"][0]["blob_hash"] == mask["expected_blob_hash"]
            for b in plan.bindings.values()
        )
