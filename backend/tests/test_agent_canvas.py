"""End-to-end saved graph approvals with the real executor and local media."""

# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import func, select

from app.adapters.generation.mock import MockProvider
from app.core.errors import Conflict, Forbidden, QuotaExceeded
from app.models.canvas import CanvasRun
from app.models.conversation import ConversationMessage
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.models.shot import Shot
from app.modules.canvas import worker
from app.modules.harness import runtime, service
from tests.test_agent_authoring import Author
from tests.test_canvas import node, setup
from tests.test_harness_runtime import command
from tests.test_media_workflow import studio  # noqa: F401


def draft(studio, monkeypatch, *, references=True, provider="mock", **options):
    client, sessions, ids = studio
    path, saved = setup(client, ids)
    doc = saved["document"]
    if references:
        caps = MockProvider.capabilities

        def supports_images(self):
            return caps(self).model_copy(
                update={"features": {"reference"}, "max_reference_images": 4}
            )

        monkeypatch.setattr(MockProvider, "capabilities", supports_images)
        doc["edges"].append({
            "id": "e3", "source": "a", "target": "b",
            "sourceHandle": "image", "targetHandle": "reference",
        })
    doc["nodes"].append(node("other", "generate", ids["shot"]))
    for item in doc["nodes"]:
        if item["data"]["kind"] == "generate":
            item["data"]["generate"]["provider"] = provider
    result = client.put(path, json={"name": "海边", "revision": 1, "document": doc})
    assert result.status_code == 200, result.text
    author = Author(studio, monkeypatch)
    author.action(kind="tool", tool="capabilities.discover", arguments={"names": ["canvas.plan"]})
    parent = author.action(
        kind="tool", tool="canvas.plan",
        arguments={"canvas_id": saved["id"], "revision": 2, "target_node_id": "b", **options},
    )
    with sessions() as db:
        task = db.get(ProductionTask, parent)
        assert task.status == "waiting_plan", (
            task.status, task.error, task.state.get("steps", [{}])[-1].get("receipt", {}),
        )
        prod = db.get(ConversationMessage, author.message_id).context["production"]
        assert prod["status"] == "needs_plan_approval"
        assert prod["plan_estimate"]["status"] == "estimated"
        assert not db.scalar(select(CanvasRun.id))
        assert not db.scalar(select(GenerationJob.id))
    return author, path, doc, prod


def approve(author, budget=100):
    key = uuid.uuid4()
    for _ in range(2):
        with author.sessions() as db:
            command(
                db, author.ids, author.run_id, "approve_plan", budget_points=budget,
                request_key=key, expected_revision=1,
            )
            db.commit()
    with author.sessions() as db:
        return db.scalars(select(CanvasRun.id)).one()


def execute_children(author, count):
    for _ in range(count):
        with author.sessions() as db:
            ticket = service.claim(db, author.run_id)
            db.commit()
            rows = service.tasks(db, db.get(ProductionRun, author.run_id))
            assert ticket, [(t.status, t.error) for t in rows]
            assert db.get(ProductionTask, uuid.UUID(ticket["task_id"])).parent_id
        runtime.execute(ticket, author.sessions)


def test_chat_canvas_keeps_verified_dependencies_and_shot_ownership(studio, monkeypatch):
    client, sessions, ids = studio
    author, path, doc, prod = draft(studio, monkeypatch)
    first, second = prod["plan"]["tasks"]
    assert "海边" in prod["plan"]["summary"] and "{name}" not in prod["plan"]["summary"]
    assert first["goal"] == "a" and second["goal"] == "b"
    assert second["dependencies"] == [first["key"]]
    quote = prod["plan_estimate"]
    assert quote["items"][1]["canvas"]["target_id"] == ids["shot"]
    assert len(quote["items"][1]["canvas"]["inputs"]) == 2
    with pytest.raises(QuotaExceeded):
        approve(author, budget=19)
    batch_id = approve(author)
    assert client.post(
        path + "/runs", json={"revision": 2, "request_key": str(uuid.uuid4())}
    ).status_code == 409
    assert client.post(
        path + f"/runs/{batch_id}/control", json={"action": "pause"}
    ).status_code == 409
    with sessions() as db:
        assert not worker.candidates(db) and not worker.advance(db, batch_id)
        command(db, ids, author.run_id, "pause")
        db.commit()
    batch = client.get(path + "/runs").json()[0]
    assert batch["managed_in_chat"] and batch["conversation_id"] and batch["status"] == "paused"
    doc["nodes"][0]["data"]["text"] = "另一个版本"
    assert client.put(path, json={"name": "新版本", "revision": 2, "document": doc}).is_success
    with sessions() as db:
        command(db, ids, author.run_id, "resume")
        db.commit()
        assert not worker.candidates(db)
    execute_children(author, 2)
    batch = client.get(path + "/runs").json()[0]
    assert batch["status"] == "running", batch
    assert batch["steps"]["a"]["status"] == "succeeded"
    assert batch["steps"]["b"]["status"] == "waiting"
    execute_children(author, 2)
    batch = client.get(path + "/runs").json()[0]
    assert batch["status"] == "succeeded", batch
    assert set(batch["steps"]) == {"idea", "a", "b"}
    a = batch["steps"]["a"]["output"]
    with sessions() as db:
        jobs = list(db.scalars(select(GenerationJob).order_by(GenerationJob.created_at)))
        assert len(jobs) == 2
        assert db.scalar(select(func.count()).select_from(Generation)) == 2
        assert db.get(Shot, uuid.UUID(ids["shot"])).selected_generation_id is None
        assert all(j.target_type == "shot" and str(j.target_id) == ids["shot"] for j in jobs)
        assert all(j.input_snapshot["canvas_origin"]["run_id"] == str(batch_id) for j in jobs)
        assert all("另一个版本" not in j.input_snapshot["prompt"] for j in jobs)
        assert a["text"] in jobs[1].input_snapshot["prompt"]
        assert jobs[1].input_snapshot["references"][0]["blob_hash"] == a["blob_hash"]
        assert jobs[1].input_snapshot["reference_sources"][0]["generation_id"] == a["generation_id"]
        run = db.get(ProductionRun, author.run_id)
        assert len(run.context["budget_reservations"]) == 2
        assert all(
            t.result["data"]["technical_validated"] for t in service.tasks(db, run) if t.parent_id
        )
    author.action(kind="finish", message="两个镜头已入库")


def test_canvas_changed_before_approval_never_binds_or_bills(studio, monkeypatch):
    client, sessions, ids = studio
    author, path, doc, _ = draft(studio, monkeypatch)
    assert client.put(path, json={"name": "改名", "revision": 2, "document": doc}).is_success
    with pytest.raises(Conflict):
        approve(author)
    with sessions() as db:
        assert not db.scalar(select(CanvasRun.id))
        assert not db.scalar(select(GenerationJob.id))
        assert db.get(ProductionRun, author.run_id).status == "needs_plan_approval"


def test_chat_cancellation_closes_canvas_without_handing_back_to_worker(studio, monkeypatch):
    client, sessions, ids = studio
    author, path, _, _ = draft(studio, monkeypatch, target_node_id=None)
    batch_id = approve(author)
    execute_children(author, 1)
    with sessions() as db:
        command(db, ids, author.run_id, "cancel")
        db.commit()
    with sessions() as db:
        assert not worker.advance(db, batch_id)
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == 1
    assert client.get(path + "/runs").json()[0]["status"] == "canceled"


def test_target_drift_without_graph_revision_requires_new_plan(studio, monkeypatch):
    _, sessions, ids = studio
    author, _, _, _ = draft(studio, monkeypatch)
    with sessions.begin() as db:
        db.get(Shot, uuid.UUID(ids["shot"])).title = "新的镜头要求"
    with pytest.raises(Conflict):
        approve(author)
    with sessions() as db:
        assert not db.scalar(select(CanvasRun.id))
        assert not db.scalar(select(GenerationJob.id))


def test_canvas_updates_only_read_one_changed_batch_and_skip_private_snapshot(studio, monkeypatch):
    from sqlalchemy import event

    from app.modules.canvas.service import run_page
    from tests.test_harness_context import context

    client, sessions, ids = studio
    author, path, _, _ = draft(studio, monkeypatch)
    batch_id = approve(author)
    first = client.get(path + "/runs").json()[0]
    url = path + "/runs?known=" + first["stamp"]
    cached = {"id": str(batch_id), "stamp": first["stamp"], "unchanged": True}
    assert client.get(url).json() == [cached]
    with sessions() as db:
        ctx = context(db, ids)
        queries = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: queries.append(a[2]))
        assert run_page(db, ctx, uuid.UUID(first["canvas_id"]), 0, [first["stamp"]])[0].get(
            "unchanged"
        )
        assert len(queries) == 1 and "canvas.document" not in queries[0]
        assert "canvas_run.snapshot AS" not in queries[0]
    execute_children(author, 1)
    next_value = client.get(url).json()[0]
    assert next_value["stamp"] != first["stamp"]
    assert next_value["steps"]["a"]["job_id"]
    with sessions() as db:
        runtime.revoke(db, author.run_id)
        db.commit()
    inactive = client.get(url).json()[0]
    assert inactive["inactive"] and inactive["status"] == "paused"
    assert client.post(path + "/runs", json={
        "revision": 2, "request_key": str(uuid.uuid4()),
    }).is_success
    with sessions() as db, pytest.raises(Conflict):
        command(db, ids, author.run_id, "resume")


def test_large_batch_preflight_has_bounded_sql(studio):
    from sqlalchemy import event

    from app.modules.canvas.service import create_canvas
    from app.modules.harness.canvas_plan import CanvasPlan, compile_plan
    from app.modules.tools.contracts import ToolContext
    from tests.test_harness_context import context

    _, sessions, ids = studio
    with sessions() as db:
        ctx = context(db, ids)
        canvas = create_canvas(db, ctx, "四十八个独立生成节点", document={
            "nodes": [node(f"n{i}", "generate", ids["shot"]) for i in range(48)], "edges": []
        })
        args = CanvasPlan(canvas_id=canvas.id, revision=0)
        queries = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: queries.append(a[2]))
        plan = compile_plan(db, ctx, ToolContext(), args)
        assert len(plan.plan.tasks) == 48 and len(plan.estimates) == 48
        assert sum(item["estimated_points"] for item in plan.estimates.values()) == 480
        assert len(queries) <= 9
        for grant in (
            ToolContext(scope=[{"target_type": "shot", "target_id": str(uuid.uuid4())}]),
            ToolContext(input_context={"narrowed_scope": True}),
        ):
            with pytest.raises(Forbidden):
                compile_plan(db, ctx, grant, args)
        selected = ToolContext(scope=[{"target_type": "shot", "target_id": ids["shot"]}])
        assert len(compile_plan(db, ctx, selected, args).plan.tasks) == 48
        assert not db.scalar(select(CanvasRun.id))


def test_reuse_verified_upstream_with_a_second_approval(studio, monkeypatch):
    client, sessions, ids = studio
    author, path, _, _ = draft(studio, monkeypatch)
    first = approve(author)
    execute_children(author, 4)
    author.action(kind="finish", message="第一批完成")
    previous = client.get(path + "/runs").json()[0]
    assert previous["status"] == "succeeded"
    author = Author(studio, monkeypatch)
    author.action(kind="tool", tool="capabilities.discover", arguments={"names": ["canvas.plan"]})
    author.action(
        kind="tool", tool="canvas.plan", arguments={
            "canvas_id": previous["canvas_id"], "revision": 2,
            "target_node_id": "b", "reuse_unchanged": True,
        }
    )
    with sessions.begin() as db:
        plan = db.get(ProductionRun, author.run_id).plan
        assert len(plan["tasks"]) == 1 and plan["tasks"][0]["goal"] == "b"
        command(db, ids, author.run_id, "approve_plan", budget_points=10)
    execute_children(author, 2)
    latest = client.get(path + "/runs").json()[0]
    assert latest["status"] == "succeeded"
    assert latest["steps"]["a"]["reused_from"] == str(first)
    assert latest["steps"]["a"]["output"] == previous["steps"]["a"]["output"]
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == 3


def test_lost_worker_reply_does_not_repeat_canvas_charge(studio, monkeypatch):
    from app.modules.generation import jobs
    from tests.test_generation_billing import account, configure

    _, sessions, ids = studio
    model = configure(studio)
    author, _, _, prod = draft(
        studio, monkeypatch, provider=model["provider_name"], references=False, target_node_id="a"
    )
    assert prod["plan_estimate"]["minimum_budget"] == 2
    batch = approve(author, budget=2)
    original = jobs.dispatch
    submits = []

    def lost_result(db, job):
        submits.append(job.id)
        original(db, job)
        raise TimeoutError("lost local reply")

    monkeypatch.setattr(jobs, "dispatch", lost_result)
    execute_children(author, 2)
    with sessions() as db:
        assert db.get(CanvasRun, batch).status == "succeeded"
        assert db.scalars(select(GenerationJob.id)).all() == submits
        assert len(submits) == 1
        assert db.scalar(select(func.count()).select_from(Generation)) == 1
    assert account(studio) == (875, 0)
