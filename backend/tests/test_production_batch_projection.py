"""Ordering and query cost for a long chat with many parallel tasks."""

# ruff: noqa: F811
import uuid
from datetime import timedelta
from types import SimpleNamespace

from sqlalchemy import event

from app.models.harness import ProductionAttempt, ProductionRun
from app.modules.conversation import production
from app.modules.harness import checkpoint, service
from tests.test_generative_ui import FORM
from tests.test_harness_runtime import command, plan, registered_fixture_kernel, seeded  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401


def record_job(state, job_id, number, tool="media.generate"):
    value = {"tool": tool, "status": "succeeded", "data": {"job_id": str(job_id)}}
    attempt = SimpleNamespace(id=uuid.uuid4(), number=number)
    checkpoint.record(state, value, attempt, status="queued")
    return value


def test_plan_order_wins_over_keys_aggregate_and_callback_order(studio):
    keys = ["coordinator", *(f"shot{i}" for i in range(1, 14))]
    sessions, ids, rid = seeded(studio, plan(*[(k, {}) for k in keys]))
    jobs = [uuid.UUID(int=i) for i in range(100, 86, -1)]
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        rows = service.tasks(db, run)
        assert [t.key for t in rows] == keys
        observed = []
        for task, job in zip(rows[1:], jobs, strict=False):
            state = {}
            observed.append(record_job(state, job, 1))
            if task == rows[-1]:
                observed.append(record_job(state, jobs[-1], 2))
            record_job(state, job, 3, "media.job_observe")
            task.state = state
        rows[0].result = {"receipts": observed[::-1]}
        db.commit()
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        rows = service.tasks(db, run)
        calls = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: calls.append(a[2]))
        by_run, task_jobs, owned = production._projection_jobs(db, run, rows)
        assert list(by_run[rid]) == jobs
        assert task_jobs[rows[-1].id] == jobs[-2:]
        assert not owned  # A locator on its own does not authorize listing an output.
        assert len(calls) == 1
        command(db, ids, rid, "steer", task_ids=[rows[2].id], message="调整第二段")
        db.commit()
        active = [t for t in service.tasks(db, run) if t.status != "superseded"]
        assert active[2].key == "revision_2_0"
        assert [t.key for t in active[3:]] == keys[3:]
        assert all(t.revision == 1 for t in service.dispatchable(run, active))


def test_batch_steer_has_bounded_reads_and_preserves_all_edges(studio):
    specs = [(f"shot{i}", {"dependencies": [f"shot{i - 1}"] if i else []}) for i in range(32)]
    sessions, ids, rid = seeded(studio, plan(*specs), max_tasks=80)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        first = service.tasks(db, run)[0]
        calls = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: calls.append(a[2]))
        command(db, ids, rid, "steer", task_ids=[first.id], message="更新光线")
        db.commit()
    selects = [s for s in calls if s.startswith("SELECT")]
    print(f"Steer 32 related nodes: {len(selects)} reads, {len(calls)} statements")
    assert len(selects) <= 20
    assert 1 <= sum("production_task." in s for s in selects) <= 4
    with sessions() as db:
        rows = service.tasks(db, db.get(ProductionRun, rid))
        assert len(rows) == 64
        active = [t for t in rows if t.status != "superseded"]
        assert [t.plan_position for t in active] == list(range(32))
        for index, task in enumerate(active):
            assert task.dependencies == ([str(active[index - 1].id)] if index else [])


def test_recent_presentations_have_one_bounded_window_per_run(studio):
    sessions, _, rid = seeded(studio)
    _, _, other = seeded(studio)
    with sessions() as db:
        tasks = [service.tasks(db, db.get(ProductionRun, ident))[0] for ident in (rid, other)]
        start = service.now()
        ids = []
        for number in range(60):
            task = tasks[int(number == 7)]
            ident = uuid.uuid4()
            if task.run_id == rid:
                ids.append(str(ident))
            else:
                other_id = str(ident)
            db.add(
                ProductionAttempt(
                    id=ident,
                    task_id=task.id,
                    number=number + 1,
                    lease_token=uuid.uuid4(),
                    status="succeeded",
                    operation={"arguments": FORM},
                    result={"tool": "present", "status": "succeeded", "data": {"presented": True}},
                    created_at=start + timedelta(seconds=number),
                )
            )
        db.flush()
        calls = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: calls.append(a[2]))
        result = production._ui_blocks_by_run(db, tasks)
        assert len(calls) == 1
        assert [v["id"] for v in result[rid]] == ids[-20:]
        assert result[other] == [{"id": other_id, "version": 1, "tree": FORM}]


def test_scheduler_reads_no_closed_payloads_and_batches_final_aggregation(studio):
    from sqlalchemy import inspect

    from app.modules.harness.temporal_activities import next_delay

    keys = [f"step{i}" for i in range(64)]
    sessions, _, rid = seeded(studio, plan(*[(key, {}) for key in keys]))
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        for task in service.tasks(db, run)[:-1]:
            task.status = "succeeded"
            task.state = {"history": "一" * 12000}
            task.result = {"message": task.key * 3000}
        db.commit()
    with sessions() as db:
        calls = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: calls.append(a[2]))
        run, rows = service.maintain(db, rid)
        assert len(service.dispatchable(run, rows)) == 1
        assert next_delay(rows, 1) == 60
        assert all(
            {"specification", "result", "state", "goal"} <= inspect(task).unloaded
            for task in rows[:-1]
        )
        reads = [s for s in calls if s.startswith("SELECT") and "production_task." in s]
        print("Task reads for 63 closed nodes and one open:", len(reads))
        assert len(reads) == 2
        calls.clear()
        rows[-1].status, rows[-1].result = "succeeded", {"message": "final"}
        service.reconcile(db, run, rows)
        assert run.status == "succeeded"
        assert len([s for s in calls if s.startswith("SELECT")]) == 1
        assert len(run.result["tasks"]) == len(rows)
        assert run.result["tasks"][-1]["result"]["message"] == "final"
        assert run.result["tasks"][33]["result"]["message"] == "step33" * 3000


def test_scheduler_joins_ready_children_once_for_many_parents(studio):
    sessions, _, rid = seeded(studio, plan(*[(f"layer{i}", {}) for i in range(12)]))
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        parents = service.tasks(db, run)
        for parent in parents:
            children = service.add_plan(db, run, plan(("a", {}), ("b", {})), parent)
            for child in children:
                child.status = "succeeded"
                child.result = {"message": child.key}
        db.commit()
    with sessions() as db:
        calls = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: calls.append(a[2]))
        run, rows = service.maintain(db, rid)
        parents = [t for t in rows if not t.parent_id]
        assert len(parents) == 12
        assert all(p.status == "queued" for p in parents)
        for task in parents:
            assert [r["id"] for r in task.state["child_results"]] == task.state["children"]
        assert (
            len([s for s in calls if s.startswith("SELECT") and "production_task." in s]) == 3
        )
