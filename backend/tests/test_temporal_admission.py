"""A dispatch rechecks admission, without reprojecting every in-flight receipt."""

# ruff: noqa: F811
import re
import uuid
from collections import Counter
from datetime import timedelta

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
    assert inspect_run(sessions, rid)["ready"] == 8
    engine = sessions.kw["bind"]
    queries = []

    def record(_conn, _cursor, text, *_):
        queries.append(text)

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
    assert not any("production_task.result" in sql for sql in queries)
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
