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


def test_large_chat_refresh_reads_locators_without_returning_payloads(studio):
    from sqlalchemy import Text, cast, func, select

    from app.models.harness import ProductionTask
    from app.modules.conversation import production_view
    from tests.test_harness_conversation import conversation

    keys = [f"step{i}" for i in range(64)]
    sessions, ids, rid = seeded(studio, plan(*[(key, {}) for key in keys]))
    private = "unrelated tool response " * 500
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        chat = conversation(db, ids)
        run.conversation_id = chat.id
        run.context = {
            **run.context,
            "history": [private, private],
            "skills": [{"id": "skill", "revision": 3, "name": "制作", "instructions": private}],
            "guidance_pending": "update",
            "guidance_inbox": [{"id": "update", "status": "queued", "snapshot": private}],
        }
        rows = service.tasks(db, run)
        run.result = {"tasks": [private for _ in rows]}
        for i, task in enumerate(rows):
            state = {"checkpoint": i, "old": private}
            job = record_job(state, uuid.uuid4(), 1)
            old_receipt = {
                "tool": "engineering.preview",
                "status": "succeeded",
                "data": {"preview_job_id": str(uuid.uuid4()), "old": private},
            }
            if i % 2:
                state.pop("agent_checkpoint")
            state.update(
                steps=[
                    {"receipt": old_receipt},
                    {"receipt": job},
                    {
                        "receipt": {
                            "tool": "project.overview",
                            "status": "succeeded",
                            "data": {"text": private},
                        }
                    },
                ],
                job_receipt=old_receipt,
            )
            task.state = state
            task.status = "succeeded"
            task.specification = {**task.specification, "inputs": private}
            task.result = {
                "message": "Ready" if i == 0 else private,
                "receipts": [job, old_receipt],
                "verified_outputs": [{"reference": {"id": str(uuid.uuid4())}, "old": private}],
            }
            if i:
                task.parent_id = rows[0].id
        rows[-1].status = "waiting_input"
        rows[-1].state = {**rows[-1].state, "question": "继续吗？"}
        rows[-2].status = "validating_job"
        rows[-2].result = {**rows[-2].result, "validated_files": 7, "total_files": 8}
        db.flush()
        compact = list(production_view.tasks(db, [rid]))
        (current,) = production_view.runs(db, chat, [rid])
        assert len(compact) == 64
        assert all(private not in repr(t) for t in compact)
        assert private not in repr(current)
        for old, new in zip(rows, compact, strict=True):
            assert old.id == new.id
            assert list(production._job_ids(old).items()) == list(production._job_ids(new).items())
        assert production._activity(compact) == production._activity(rows)
        assert current.context["skills"] == [{"id": "skill", "revision": 3, "name": "制作"}]
        assert compact[-1].state["question"] == "继续吗？"

        def render(model, items):
            message = SimpleNamespace(context={})
            production._apply_projection(
                message, model, items, {t.id: [] for t in items}, {}, [], []
            )
            return vars(message)

        full_projection = render(run, rows)
        assert full_projection == render(current, compact)
        assert full_projection["progress"][-2]["validation"] == {"done": 7, "total": 8}
        assert "validation" not in full_projection["progress"][-1]

        def payload(statement):
            data = statement.subquery()
            size = func.octet_length(cast(func.row_to_json(data.table_valued()), Text))
            return int(db.scalar(select(func.sum(size)).select_from(data)))

        full = payload(select(ProductionTask).where(ProductionTask.run_id == rid))
        full += payload(select(ProductionRun).where(ProductionRun.id == rid))
        narrow = payload(production_view.task_query([rid]))
        narrow += payload(production_view.run_query(chat, [rid]))
        print("Projected result bytes (as JSON), full vs narrow", full, narrow)
        assert narrow * 20 < full


def test_visible_progress_includes_the_cost_of_replaced_and_guidance_work(studio, monkeypatch):
    from app.core.config import settings
    from app.models.harness import ProductionTask
    from app.modules.conversation import production_view
    from tests.test_harness_conversation import conversation, start
    from tests.test_production_scaling import queries

    monkeypatch.setattr(settings, "production_harness_enabled", True)
    _, sessions, ids = studio
    with sessions.begin() as db:
        history = "replaced private content" * 1500
        turns = []
        for ordinal in (1, 2):
            message, run, _ = start(
                db, ids, conversation(db, ids), agent_options={"profile": "extended"},
            )
            active, = service.tasks(db, run)
            active.attempts = ordinal
            db.add_all(ProductionTask(
                run_id=run.id, key=f"old-{i}", goal=history, kind="agent",
                role="worker", status="superseded", attempts=2, specification={},
                state={"steps": [history]}, result={"message": history}, error={},
            ) for i in range(96))
            db.add(ProductionTask(
                run_id=run.id, key="guide", goal="a past conversation", kind="agent",
                role="impact", status="succeeded", attempts=3, specification={},
                state={"guidance_id": str(uuid.uuid4())}, result={}, error={},
            ))
            turns.append((message, run))
        db.flush()
        with queries(db) as statements:
            tasks = list(production_view.tasks(db, [run.id for _, run in turns]))
        assert len(statements) == 1 and len(tasks) == 4
        assert history not in repr(tasks)
        totals = {run.id: i + 96 * 2 + 3 for i, (_, run) in enumerate(turns, 1)}
        assert all(task.total_actions == totals[task.run_id] for task in tasks)
        for message, run in turns:
            production.publish(db, run)
            assert len(message.progress) == 1
            assert message.context["production"]["limits"]["actions"] == totals[run.id]
