"""A dispatch rechecks admission, without reprojecting every in-flight receipt."""

# ruff: noqa: F811
import re
import uuid
from collections import Counter
from datetime import timedelta

import pytest
from sqlalchemy import event, select

from app.core.config import settings
from app.models.generation import GenerationJob
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask
from app.modules.harness import runtime, service
from app.modules.harness.temporal_activities import inspect_run
from tests.test_harness_admission import configure
from tests.test_harness_runtime import command, plan, seeded
from tests.test_media_workflow import studio  # noqa: F401


def dispatch(sessions, rid):
    return runtime._schedule(sessions, rid, allow_dispatch=True, orchestrator="temporal")


def temporal(db, rid):
    run = db.get(ProductionRun, rid)
    run.orchestrator = "temporal"
    run.temporal_target = settings.temporal_target
    return run


def test_eight_queued_actions_do_not_load_fifty_six_waiting_video_states(studio, monkeypatch):
    configure(monkeypatch, 0, 0, 0)
    specs = plan(*[(f"video{i}", {}) for i in range(64)])
    sessions, ids, rid = seeded(studio, specs, max_parallel=8)
    with sessions.begin() as db:
        run = temporal(db, rid)
        tasks = service.tasks(db, run)
        jobs = [
            GenerationJob(
                project_id=run.project_id, created_by=run.created_by, target_type="shot",
                target_id=uuid.UUID(ids["shot"]), request_type="video", provider="mock",
                status="running", params={}, estimated_cost=10, input_snapshot={},
            ) for _ in range(56)
        ]
        db.add_all(jobs)
        db.flush()
        for task, job in zip(tasks[:56], jobs, strict=True):
            task.status = "waiting_job"
            task.state = {
                "waiting_job_id": str(job.id), "waiting_tool": "media.generate",
                "checkpoint_notes": "y" * 32000,
            }
        expected = [str(t.id) for t in tasks[56:]]
        for task in tasks[56:]:
            task.state = {"checkpoint_notes": "x" * 32000}
    assert inspect_run(sessions, rid)["ready"] == 8
    engine = sessions.kw["bind"]
    queries = []

    def record(_conn, _cursor, text, *_):
        queries.append(text)

    columns = []

    def returned(_conn, cursor, sql, *_):
        if sql.startswith("SELECT"):
            columns.append({field.name for field in cursor.description})

    event.listen(engine, "after_cursor_execute", returned)
    try:
        assert inspect_run(sessions, rid)["ready"] == 8
    finally:
        event.remove(engine, "after_cursor_execute", returned)
    assert not any("state" in fields for fields in columns)
    event.listen(engine, "before_cursor_execute", record)
    try:
        tickets = [dispatch(sessions, rid) for _ in range(8)]
    finally:
        event.remove(engine, "before_cursor_execute", record)
    assert [t["task_id"] for t in tickets] == expected
    counts = Counter(sql.split()[0] for sql in queries)
    jobs = sum("generation_job" in sql for sql in queries)
    whole = re.compile(r"production_task\.state(?:,|\s+(?:AS|FROM)\b)")
    states = sum(bool(whole.search(sql)) for sql in queries)
    assert not any("production_task.result" in sql or "job_receipt" in sql for sql in queries)
    assert sum("jsonb_to_record" in sql for sql in queries) == 8
    print("8 dispatches, SQL:", counts, "job batches:", jobs, "full task batches:", states)
    assert jobs == states == 0
    assert counts["SELECT"] <= 32
    assert not dispatch(sessions, rid)


def test_delayed_activity_rechecks_dependencies_retry_capacity_pause_and_dead_lease(studio):
    specs = plan(("a", {}), ("b", {"dependencies": ["a"]}), ("d", {}), ("c", {}))
    sessions, ids, rid = seeded(studio, specs, max_parallel=4)
    with sessions.begin() as db:
        run = temporal(db, rid)
        a, b, d, c = service.tasks(db, run)
        first, last = str(a.id), str(d.id)
    assert inspect_run(sessions, rid)["ready"] > 0
    with sessions.begin() as db:
        command(db, ids, rid, "pause")
    assert not dispatch(sessions, rid)
    with sessions.begin() as db:
        command(db, ids, rid, "resume")
        a, b, d, c = service.tasks(db, db.get(ProductionRun, rid))
        a.state = {"retry_after": service.now().timestamp() + 3600}
        c.state = {"waiting_capacity": {"output_storage_bytes": 10**12}}
        d.state = {"waiting_capacity": {"output_storage_bytes": 1}, "other": "keep"}
    ticket = dispatch(sessions, rid)
    assert ticket["task_id"] == last
    assert not dispatch(sessions, rid)
    with sessions.begin() as db:
        task = db.get(ProductionTask, uuid.UUID(last))
        assert task.state == {"other": "keep"}
        task.lease_expires_at = service.now() - timedelta(seconds=1)
        db.get(ProductionTask, uuid.UUID(first)).state = {}
    # Work is eligible now but a lost activity must be reconciled by inspection first.
    assert not dispatch(sessions, rid)
    with sessions() as db:
        assert len(db.scalars(select(ProductionAttempt)).all()) == 1
    assert inspect_run(sessions, rid)["ready"] > 0
    assert dispatch(sessions, rid)["task_id"] == first


def test_already_queued_dispatch_cannot_skip_auth_or_cross_temporal_targets(studio):
    from app.models.identity import Membership

    sessions, _, rid = seeded(studio)
    with sessions.begin() as db:
        temporal(db, rid)
    assert inspect_run(sessions, rid)["ready"] == 1
    with sessions.begin() as db:
        db.get(ProductionRun, rid).temporal_target = "f" * 64
    assert not dispatch(sessions, rid)
    with sessions.begin() as db:
        temporal(db, rid)
        db.delete(db.scalars(select(Membership)).one())
    assert not dispatch(sessions, rid)
    with sessions() as db:
        assert not db.scalar(select(ProductionAttempt))
        run = db.get(ProductionRun, rid)
        assert run.status == "paused" and run.error["code"] == "PERMISSION_REVOKED"


def test_temporal_admission_preserves_total_limit_and_blocks_duplicate_claims(studio):
    sessions, _, rid = seeded(studio, max_total_actions=1)
    with sessions.begin() as db:
        run = temporal(db, rid)
        row, = service.tasks(db, run)
        row.attempts = 1
    assert dispatch(sessions, rid) is None
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        assert run.error["code"] == "TOTAL_ACTION_LIMIT" and run.status == "paused"
        assert not db.scalar(select(ProductionAttempt))


@pytest.mark.parametrize("scheduler", ["local", "temporal"])
def test_stable_inspections_fetch_only_changed_video_states(studio, monkeypatch, scheduler):
    import time

    from app.modules.harness import job_wait

    specs = plan(*[(f"video{i}", {}) for i in range(64)])
    sessions, ids, rid = seeded(studio, specs, max_parallel=8)
    with sessions.begin() as db:
        run = temporal(db, rid) if scheduler == "temporal" else db.get(ProductionRun, rid)
        tasks = service.tasks(db, run)
        jobs = [
            GenerationJob(
                project_id=run.project_id, created_by=run.created_by, target_type="shot",
                target_id=uuid.UUID(ids["shot"]), request_type="video", provider="mock",
                status="running", params={}, estimated_cost=10, input_snapshot={},
            ) for _ in tasks
        ]
        db.add_all(jobs)
        db.flush()
        pairs = [(t.id, j.id) for t, j in zip(tasks, jobs, strict=True)]
        for task, job in zip(tasks, jobs, strict=True):
            task.status = "waiting_job"
            task.state = {
                "waiting_job_id": str(job.id), "waiting_tool": "media.generate",
                "checkpoint_notes": "字" * 32000,
            }

    def inspect(*, stable=False):
        if scheduler == "temporal":
            result = inspect_run(sessions, rid)
            assert result["status"] == "running" and result["ready"] == 0
            if stable:
                assert result["delay"] == 300
        else:
            assert runtime._schedule(sessions, rid, allow_dispatch=True) is None

    inspect()
    current = service.now()
    monkeypatch.setattr(service, "now", lambda: current + timedelta(hours=2))
    engine = sessions.kw["bind"]
    loaded, queries, graphs = [], [], []

    def record(_conn, cursor, sql, *_):
        if sql.startswith("SELECT"):
            queries.append({field.name for field in cursor.description})
            if "schedule_hint" in queries[-1]:
                graphs.append(sql)

    poll = job_wait.poll_waiting

    def observed(*args, **kwargs):
        result = poll(*args, **kwargs)
        loaded.append([t.id for t in kwargs["rows"] if "state" in vars(t)])
        return result

    monkeypatch.setattr(job_wait, "poll_waiting", observed)
    event.listen(engine, "after_cursor_execute", record)
    try:
        start = time.perf_counter()
        for _ in range(4):
            inspect(stable=True)
        reads = len(queries)
        print("4 inspections of 64 videos", reads, "SELECTs, states", sum(map(len, loaded)),
              "time", round(time.perf_counter() - start, 3))
        assert loaded == [[]] * 4
        assert len(graphs) == 4
        assert all(sql.count("jsonb_to_record") == 1 for sql in graphs)
        assert reads <= 24 and not any("state" in columns for columns in queries)
        with sessions.begin() as db:
            for _, jid in pairs[:8]:
                db.get(GenerationJob, jid).status = "failed"
            for _, jid in pairs[8:12]:
                db.get(GenerationJob, jid).estimated_cost = 123
        queries.clear()
        inspect()
        assert set(loaded[-1]) == {tid for tid, _ in pairs[:12]}
        assert sum("state" in columns for columns in queries) == 1
    finally:
        event.remove(engine, "after_cursor_execute", record)
    with sessions() as db:
        for task_id, _ in pairs[:12]:
            task = db.get(ProductionTask, task_id)
            assert task.state["checkpoint_notes"] == "字" * 32000
            assert task.status == ("failed" if task_id in dict(pairs[:8]) else "waiting_job")


def test_schedule_hints_preserve_missing_receipts_capacity_and_unrelated_tasks(studio):
    sessions, _, rid = seeded(studio, plan(*[(f"step{i}", {}) for i in range(7)]))
    with sessions.begin() as db:
        run = temporal(db, rid)
        tasks = service.tasks(db, run)
        ids = [t.id for t in tasks]
        jid = str(uuid.uuid4())
        for task in tasks:
            task.state = {"checkpoint": "private" * 24000}
        tasks[0].status = tasks[1].status = tasks[2].status = "waiting_job"
        tasks[0].state.update({
            "waiting_job_id": jid, "waiting_job_fingerprint": "saved",
            "waiting_tool": "media.generate", "job_receipt_observed_at": 1234.5,
            "job_receipt": {"data": {"status": "running", "job_id": jid, "other": "omit"}},
            "missing_output_since": None,
        })
        tasks[1].state["missing_output_since"] = 0
        tasks[3].state["retry_after"] = None
        tasks[4].status = "validating_job"
        tasks[4].state.update(retry_after=1234.5, waiting_capacity={"output_storage_bytes": 25})
        tasks[5].status, tasks[6].status = "succeeded", "canceled"

    capacity = {"retry_after": 1234.5, "waiting_capacity": {"output_storage_bytes": 25}}
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        hints = {}
        rows = service._graph_rows(db, run, maintenance=True, wait_hints=hints)
        assert [t.id for t in rows] == ids
        assert not any("state" in vars(t) for t in rows)
        assert set(hints) == set(ids[:5])
        assert hints[ids[0]] == {
            "waiting_job_id": jid, "waiting_job_fingerprint": "saved",
            "waiting_tool": "media.generate", "job_receipt_observed_at": 1234.5,
            "job_receipt": {"data": {"status": "running", "job_id": jid}},
            "has_missing_output": True,
        }
        assert hints[ids[1]]["has_missing_output"] is True
        assert hints[ids[2]]["has_missing_output"] is False
        assert hints[ids[2]]["job_receipt"]["data"] == {"job_id": None, "status": None}
        assert hints[ids[3]] == {}
        assert hints[ids[4]] == capacity
        admitted, queued = service._admission_rows(db, run)
        assert [t.id for t in admitted] == ids
        assert queued == {i: capacity if i == ids[4] else {} for i in ids}


def test_final_slot_is_not_dispatched_repeatedly_and_guidance_waits_for_capacity(studio):
    from app.modules.harness import guidance, scheduler
    from tests.test_harness_context import context

    specs = plan(*[(f"item{i}", {}) for i in range(8)])
    sessions, ids, rid = seeded(studio, specs, max_parallel=8, max_total_actions=1)
    with sessions.begin() as db:
        run = temporal(db, rid)
        assert len(service.dispatchable(run, service.tasks(db, run))) == 1
    ticket = dispatch(sessions, rid)
    assert ticket
    assert inspect_run(sessions, rid)["ready"] == 0
    with sessions.begin() as db:
        service.finish_attempt(db, ticket, status="succeeded")
    assert inspect_run(sessions, rid)["ready"] == 1
    assert not dispatch(sessions, rid)
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        assert run.status == "paused" and run.error["code"] == "TOTAL_ACTION_LIMIT"
        guidance.receive(db, context(db, ids), rid, uuid.uuid4(), "我想先讨论下一步")
        assert guidance.pending(run)
        event = run.event_sequence
    for _ in range(2):
        state = inspect_run(sessions, rid)
        assert state["ready"] == 0 and state["delay"] == 3600
        assert not dispatch(sessions, rid)
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        assert run.event_sequence == event
        # Local and Temporal schedulers must agree on the read-only lane.
        run.orchestrator = "local"
        db.flush()
        assert rid not in scheduler.candidates(db)
        command(db, ids, rid, "update_limits", limits={"max_total_actions": 10})
        db.flush()
        assert rid in scheduler.candidates(db)
        assessment = service.claim(db, rid)
        assert assessment and run.status == "paused"
        assert guidance.is_impact(db.get(ProductionTask, uuid.UUID(assessment["task_id"])))


@pytest.mark.parametrize("scheduler", ["local", "temporal"])
def test_live_leases_and_ready_tasks_skip_checkpoints_until_expiry(studio, scheduler, monkeypatch):
    configure(monkeypatch, 0, 0, 0)
    specs = plan(*[(f"stage{i}", {}) for i in range(64)])
    sessions, _, rid = seeded(studio, specs, max_parallel=8)
    with sessions.begin() as db:
        run = temporal(db, rid) if scheduler == "temporal" else db.get(ProductionRun, rid)
        tasks = service.tasks(db, run)
        for task in tasks:
            task.state = {"unused": "w" * 32000}

    def admit():
        if scheduler == "temporal":
            inspect_run(sessions, rid)
        return runtime._schedule(sessions, rid, allow_dispatch=True, orchestrator=scheduler)

    columns = []
    engine = sessions.kw["bind"]

    def record(_conn, cursor, sql, *_):
        if sql.startswith("SELECT"):
            columns.append({field.name for field in cursor.description})
            if "schedule_hint" in columns[-1]:
                assert "result" not in columns[-1]

    event.listen(engine, "after_cursor_execute", record)
    try:
        tickets = [admit() for _ in range(8)]
        assert all(tickets) and not admit()
        print("Active leases", scheduler, len(columns), "SELECTs, state batches",
              sum("state" in names for names in columns))
        assert not any("state" in names for names in columns)
        with sessions.begin() as db:
            for ticket in tickets[:4]:
                task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
                task.lease_expires_at = service.now() - timedelta(seconds=1)
        columns.clear()
        if scheduler == "local":
            assert not runtime._schedule(sessions, rid, allow_dispatch=False)
            with sessions() as db:
                stale = db.get(ProductionTask, uuid.UUID(tickets[0]["task_id"]))
                assert stale.status == "uncertain"
        else:
            assert inspect_run(sessions, rid)["ready"] == 4
        assert sum("state" in names for names in columns) <= 2
    finally:
        event.remove(engine, "after_cursor_execute", record)
    with sessions() as db:
        tasks = service.tasks(db, db.get(ProductionRun, rid))
        assert all(task.state["unused"] == "w" * 32000 for task in tasks)
        assert sum(task.status == "running" for task in tasks) == 4
