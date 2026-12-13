"""One crash may interrupt many editors. Reattach only what the caller owned."""

# ruff: noqa: F811
import uuid

from sqlalchemy import event

from app.models.engineering import EngineeringChange
from app.models.generation import GenerationJob
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask, SandboxExecution
from app.modules.harness import job_wait, service
from app.modules.tools.invocation import invoke
from tests.test_harness_media_tools import setup_run
from tests.test_harness_tools import context, proposal, selected
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def interrupted(db, task_id, tool, arguments, *, phase="tool", number=1):
    task = db.get(ProductionTask, task_id)
    task.status = "uncertain"
    attempt = ProductionAttempt(
        task_id=task_id, number=number, lease_token=task.lease_token or uuid.uuid4(),
        operation={"phase": phase, "tool": tool, "arguments": arguments},
    )
    db.add(attempt)
    db.flush()
    return task, attempt


def batch(db, run, ids):
    ctx = context(db, ids)
    db.flush()
    db.expire_all()
    rows = service._graph_rows(db, run, maintenance=True)
    statements = []

    def counted(conn, cursor, statement, *args):
        if statement.lstrip().upper().startswith("SELECT"):
            statements.append(statement)

    # Load the authentication context before measuring recovery.
    assert ctx.project.id == run.project_id and ctx.user.id == run.created_by
    conn = db.connection()
    event.listen(conn, "before_cursor_execute", counted)
    try:
        changed = job_wait.recover_uncertain(db, run, rows=rows, ctx=ctx)
    finally:
        event.remove(conn, "before_cursor_execute", counted)
    return rows, changed, statements


def test_candidate_requires_owner_payload_and_tracked_reads_before_recovery(studio):
    client, sessions, ids = studio
    work = post_ok(client, f"/api/v1/projects/{ids['project']}/works", {"title": "共同编辑"})
    rid, tasks = setup_run(sessions, ids, task_count=8)
    args = proposal(work["id"])
    tool = "engineering.propose"
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        run.work_id = uuid.UUID(work["id"])
        other = uuid.uuid4()
        collision = EngineeringChange(
            work_id=run.work_id, created_by=other, request_key=uuid.UUID(args["request_key"]),
            fingerprint="1" * 64, base_revision=0, snapshot={},
        )
        db.add(collision)
        task, attempt = interrupted(db, tasks[0], tool, args)
        assert not job_wait.recover_uncertain(db, run)
        assert task.status == "uncertain"
        before = {"kind": "work", "id": work["id"], "revision": 0}
        caller = selected(ids, work_id=run.work_id, input_context={"read_preconditions": [before]})
        result = invoke(db, context(db, ids), caller, tool, args)
        assert result.status == "succeeded", result.error
        # Same content from the other editor would still be the wrong receipt.
        collision.fingerprint = result.data["fingerprint"]
        db.flush()
        assert not job_wait.recover_uncertain(db, run)
        task.state = {"read_preconditions": [before]}
        different = {**args, "commands": [{**args["commands"][0], "title": "另一个版本"}]}
        attempt.operation = {**attempt.operation, "arguments": different}
        db.flush()
        assert not job_wait.recover_uncertain(db, run)
        attempt.operation = {**attempt.operation, "arguments": args}
        pending = {"kind": "tool", "tool": tool, "arguments": different}
        task.state = {**task.state, "pending_action": pending}
        db.flush()
        assert not job_wait.recover_uncertain(db, run)
        task.kind = "agent"
        task.state = {
            **task.state, "pending_action": {**pending, "arguments": args},
            "pending_memory_versions": {"prior": 1},
        }
        db.flush()
        receipt, = job_wait.recover_uncertain(db, run)
        assert receipt["change_id"] == result.data["id"] != str(collision.id)
        assert task.status == "queued" and attempt.status == "reconciled"
        assert task.state["read_preconditions"] == [before]
        assert not any(key.startswith("pending_") for key in task.state)
        assert not job_wait.recover_uncertain(db, run)


def test_candidate_recovery_uses_a_single_narrow_lookup_for_24_keys(studio):
    client, sessions, ids = studio
    work = post_ok(client, f"/api/v1/projects/{ids['project']}/works", {"title": "批量恢复"})
    rid, tasks = setup_run(sessions, ids, task_count=24)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        run.work_id = uuid.UUID(work["id"])
        wanted = {}
        for tid in tasks:
            args = proposal(work["id"])
            outcome = invoke(
                db, context(db, ids), selected(ids, work_id=run.work_id),
                "engineering.propose", args,
            )
            assert outcome.status == "succeeded", outcome.error
            wanted[str(tid)] = outcome.data["id"]
            interrupted(db, tid, "engineering.propose", args)
        rows, changed, sql = batch(db, run, ids)
        assert {e["task_id"]: e["change_id"] for e in changed} == wanted
        assert all(t.status == "succeeded" for t in rows)
        assert len(sql) <= 3, sql
        lookup, = [s for s in sql if "engineering_change" in s]
        assert "snapshot" not in lookup and "canonical_commands" not in lookup
        print("Candidate receipt lookup", len(changed), len(sql))


def test_preview_uses_exact_output_alias_and_never_falls_back_to_an_older_job(studio):
    from datetime import timedelta

    from tests.test_engineering_review import draft, preview, ready

    client, sessions, ids, path, timeline, url = ready(studio)
    change = draft(client, path, timeline, url)
    rendered = preview(client, path, change)
    rid, tasks = setup_run(sessions, ids, task_count=24)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        run.work_id = uuid.UUID(path.split("/")[-2])
        primary = db.get(GenerationJob, uuid.UUID(rendered["preview_job_id"]))
        args = {
            "work_id": str(run.work_id), "change_id": change["id"],
            "fingerprint": change["fingerprint"], "output_id": "timeline:" + timeline,
        }
        for tid in tasks:
            interrupted(db, tid, "engineering.preview", args)
        # Newer preview of another selection must not displace the primary.
        def retry(actor, delay, output_id):
            return GenerationJob(
                project_id=run.project_id, created_by=actor, provider=primary.provider,
                target_type=primary.target_type, target_id=primary.target_id,
                status="failed", created_at=primary.created_at + timedelta(seconds=delay),
                input_snapshot={
                    **primary.input_snapshot, "engineering_output_id": output_id,
                },
            )

        db.add(retry(run.created_by, 2, "alternate"))
        newer = retry(uuid.uuid4(), 1, None)
        db.add(newer)
        db.flush()
        assert not job_wait.recover_uncertain(db, run)
        newer.created_by = run.created_by
        rows, changed, sql = batch(db, run, ids)
        assert len(changed) == len(rows) == 24
        assert {e["job_id"] for e in changed} == {str(newer.id)}
        assert len(sql) <= 4, sql
        assert sum("generation_job" in query for query in sql) == 1
        print("Preview receipt lookup", len(changed), len(sql))


def test_sandbox_recovery_is_scoped_to_the_exact_review_attempt(studio):
    _, sessions, ids = studio
    rid, tasks = setup_run(sessions, ids, task_count=16)
    other, _ = setup_run(sessions, ids)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        boxes = []
        for i, tid in enumerate(tasks):
            task, review = interrupted(db, tid, "sandbox.run", {})
            box = SandboxExecution(
                id=review.id, run_id=other if i == 0 else rid,
                task_id=tasks[0] if i == 1 else tid,
                created_by=uuid.uuid4() if i == 2 else run.created_by,
                fingerprint="1" * 64, state="approved" if i == 5 else "running",
            )
            db.add(box)
            boxes.append(box)
            task.state = {"sandbox_execution_id": str(uuid.uuid4() if i == 3 else box.id)}
            _, lease = interrupted(db, tid, None, {}, phase="sandbox", number=2)
            lease.operation = {"phase": "sandbox", "execution_id": 1 if i == 4 else str(box.id)}
        rows, changed, sql = batch(db, run, ids)
        assert len(changed) == len(rows)
        assert [b.state for b in boxes[:6]] == ["running"] * 5 + ["approved"]
        assert all(b.state == "interrupted" for b in boxes[6:])
        assert [t.id for t in rows if t.status == "queued"] == [tasks[5]]
        assert len(sql) == 2, sql
        print("Sandbox receipt lookup", len(changed), len(sql))


def test_resumed_receipts_are_bound_to_run_task_and_attempt_in_one_query(studio):
    from app.modules.harness.recovery_tools import MARKER

    _, sessions, ids = studio
    rid, tasks = setup_run(sessions, ids, task_count=24)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        expected = {}
        for i, tid in enumerate(tasks):
            key = uuid.uuid4()
            task, attempt = interrupted(
                db, tid, "media.resume_receipt", {"job_id": str(key) if i else 1},
            )
            owner = uuid.uuid4() if i == 1 else run.created_by
            db.add(GenerationJob(
                id=key, project_id=run.project_id, created_by=owner,
                target_type="shot", target_id=uuid.UUID(ids["shot"]), status="running",
                provider="mock", input_snapshot={}, routing_state={
                    "opaque": "x" * 16384,
                    MARKER: {
                        "frozen": {
                            "run_id": str(uuid.uuid4() if i == 2 else rid),
                            "task_id": str(tasks[0] if i == 3 else tid),
                        },
                        "request_keys": [str(uuid.uuid4() if i == 4 else attempt.id)],
                    },
                },
            ))
            if i > 4:
                expected[str(task.id)] = str(key)
        _, changed, sql = batch(db, run, ids)
        assert {e["task_id"]: e["job_id"] for e in changed} == expected
        assert len(sql) == 2, sql
        assert all("input_snapshot" not in s for s in sql)
        print("Original media receipt lookup", len(tasks), len(sql))
