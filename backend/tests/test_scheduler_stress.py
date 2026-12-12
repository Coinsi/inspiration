"""PostgreSQL scheduler load test. Only synthetic rows, no provider workers."""

# ruff: noqa: F811
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from statistics import median
from threading import Barrier
from time import perf_counter
from uuid import UUID, uuid4

from sqlalchemy import event, func, insert, select, text, update

from app.models.generation import GenerationJob
from app.models.harness import ProductionAttempt
from app.models.harness import ProductionRun as Run
from app.models.harness import ProductionTask as Task
from app.models.identity import Membership, User
from app.modules.harness import scheduler, schemas, service
from tests.test_media_workflow import studio  # noqa: F401

WAITING = 2000
BACKLOG = scheduler.PAGE_SIZE * 3


def _seed(db, ids):
    project, owner = UUID(ids["project"]), ids["user"]
    policy = schemas.Policy().model_dump()
    runs, tasks, jobs = [], [], []
    later = service.now() + timedelta(hours=1)

    def add(n, status, *, user=owner, pid=project, task_state=None, **extra):
        rid = UUID(int=n)
        run_status = {
            "queued": "queued",
            "waiting_input": "needs_attention",
        }.get(status, "running")
        runs.append(
            dict(
                id=rid,
                request_key=uuid4(),
                project_id=pid,
                created_by=user,
                status=run_status,
                policy=policy,
                goal="scheduler load",
            )
        )
        task = dict(
            id=uuid4(),
            run_id=rid,
            status=status,
            key="primary",
            goal="sample",
            state=task_state or {},
            **extra,
        )
        tasks.append(task)
        return task

    for i in range(WAITING):
        add(1 + i, "waiting_input")
        job = uuid4()
        jobs.append(
            dict(
                id=job,
                project_id=project,
                created_by=owner,
                target_id=UUID(ids["shot"]),
                provider="mock",
                request_type="video",
                status="running",
            )
        )
        waiting = add(
            1 + WAITING + i,
            "waiting_job",
            task_state={
                "waiting_job_id": str(job),
                "waiting_job_fingerprint": "unchanged",
                "job_receipt": {"data": {"status": "running"}},
            },
        )
        # A blocked sibling must not turn a waiting job into a runnable graph.
        tasks.append(
            dict(
                id=uuid4(),
                run_id=waiting["run_id"],
                status="queued",
                key="after_video",
                goal="wait for video",
                dependencies=[str(waiting["id"])],
            )
        )

    # One user has filled its three permits and has several pages of extra work.
    for n in range(3):
        add(10000 + n, "running", lease_expires_at=later, lease_token=uuid4())
    for n in range(BACKLOG):
        add(11000 + n, "queued")

    users = []
    for i in range(4):
        user = User(username=f"stress{i}", email=f"stress{i}@example.org", display_name="Studio")
        db.add(user)
        users.append(user)
    db.flush()
    for user in users:
        db.add(Membership(user_id=user.id, project_id=ids["other"], role="admin"))
    for n in range(BACKLOG):
        add(
            12000 + n,
            "queued",
            user=users[0].id,
            pid=ids["other"],
            task_state={"retry_after": later.timestamp()},
        )
    ready = [
        add(13000 + n, "queued", user=user.id, pid=ids["other"])["run_id"]
        for n, user in enumerate(users)
    ]
    for model, rows in ((GenerationJob, jobs), (Run, runs), (Task, tasks)):
        db.scalars(insert(model).returning(model.id), rows).all()
    db.commit()

    # Collect planner statistics on *only* the isolated fixture relations.
    conn = db.connection()
    schema = conn.get_execution_options()["schema_translate_map"][None]
    assert schema.startswith("test_media_") and schema.replace("_", "").isalnum()
    for model in (GenerationJob, Run, Task):
        conn.exec_driver_sql(f'ANALYZE "{schema}"."{model.__tablename__}"')
    return ready, jobs[-1]["id"]


def _measured_scan(db):
    connection = db.connection()
    statements = []

    def record(conn, cursor, stmt, params, context, many):
        statements.append((stmt, params))

    durations = []
    event.listen(connection, "before_cursor_execute", record)
    try:
        for _ in range(5):
            began = perf_counter()
            page = scheduler.candidates(db)
            durations.append(1000 * (perf_counter() - began))
        assert len(statements) == 5
    finally:
        event.remove(connection, "before_cursor_execute", record)
    sql, params = statements[-1]
    report = connection.exec_driver_sql(
        "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql, params
    ).scalar_one()[0]
    plan = report["Plan"]
    print(
        f"first page of {len(page)}, median scan {median(durations):.1f} ms, "
        f"PG execution {report['Execution Time']:.1f} ms, "
        f"buffers hit={plan['Shared Hit Blocks']} read={plan['Shared Read Blocks']}"
    )
    return page


def test_busy_users_and_unchanged_video_receipts_do_not_block_dispatch(studio):
    _, sessions, ids = studio
    with sessions() as db:
        ready, job_id = _seed(db, ids)
        # Assert page position and round trips, not a machine-specific time budget.
        assert _measured_scan(db) == ready
        assert not scheduler.candidates(db, allow_dispatch=False)
        db.execute(update(GenerationJob).where(GenerationJob.id == job_id).values(status="failed"))
        db.commit()
        [changed] = scheduler.candidates(db, allow_dispatch=False)
        assert not service.claim(db, changed, allow_dispatch=False)
        db.commit()
        assert db.get(Run, changed).status == "failed"

        # A damaged pointer must not prevent an entire page of unrelated
        # users from being scanned. Roll it back before the concurrent checks.
        invalid = UUID(int=WAITING + 1)
        db.execute(
            update(Task)
            .where(Task.run_id == invalid, Task.status == "waiting_job")
            .values(state={"waiting_job_id": "bad-pointer", "waiting_job_fingerprint": "old"})
        )
        assert scheduler.candidates(db) == [invalid, *ready]
        db.rollback()

    # Three scheduler instances may see the same page. None may block on a user
    # edit or claim a ticket twice. Release the edit and confirm eventual pickup.
    barrier = Barrier(3)

    def scan():
        with sessions() as db:
            page = scheduler.candidates(db)
            barrier.wait(timeout=15)
            claimed = []
            for rid in page:
                db.execute(text("SET LOCAL lock_timeout = '2s'"))
                ticket = service.claim(db, rid, skip_locked=True)
                db.commit()
                if ticket:
                    claimed.append(rid)
            return claimed

    with sessions() as editor, ThreadPoolExecutor(max_workers=3) as pool:
        editor.scalar(select(Run.id).where(Run.id == ready[0]).with_for_update())
        began = perf_counter()
        futures = [pool.submit(scan) for _ in range(3)]
        claimed = [rid for future in futures for rid in future.result(timeout=30)]
        print(f"three concurrent scans and claims {(perf_counter() - began) * 1000:.1f} ms")
        assert sorted(claimed) == ready[1:]
        editor.rollback()
    with sessions() as db:
        assert scheduler.candidates(db) == [ready[0]]
        ticket = service.claim(db, ready[0], skip_locked=True)
        assert ticket
        db.commit()
        assert db.scalar(select(func.count()).select_from(ProductionAttempt)) == len(ready)
        assert not scheduler.candidates(db)

        # Release one saturated owner permit. Backlog gets visible in stable
        # cursor order; idle siblings and future retries must never fill pages.
        db.execute(update(Task).where(Task.run_id == UUID(int=10000)).values(status="succeeded"))
        backlog = []
        while page := scheduler.candidates(db, backlog[-1] if backlog else None):
            assert not backlog or page[0] > backlog[-1]
            backlog.extend(page)
        assert backlog == [UUID(int=11000 + i) for i in range(BACKLOG)]

        # A just-due retry is still in a full project. A paused control
        # action uses its separate lane; it must remain dispatchable.
        retry = UUID(int=12000)
        control = UUID(int=12001)
        db.execute(update(Task).where(Task.run_id == retry).values(state={"retry_after": 1.5}))
        db.execute(
            update(Run)
            .where(Run.id == control)
            .values(status="paused", context={"guidance_pending": "pending"})
        )
        db.execute(
            update(Task)
            .where(Task.run_id == control)
            .values(role="impact", state={"guidance_id": "pending"})
        )
        assert scheduler.candidates(db, backlog[-1]) == [control]

        # Free a project slot. Keep two active jobs on a single provider;
        # other model routes still have work to do.
        service.finish_attempt(db, ticket, status="succeeded")
        db.execute(
            update(Run).where(Run.id.in_([retry, ready[1], ready[2]])).values(model_provider="A")
        )
        assert scheduler.candidates(db, backlog[-1]) == [control]
        db.execute(update(Run).where(Run.id == retry).values(model_provider="B"))
        assert scheduler.candidates(db, backlog[-1]) == [retry, control]
