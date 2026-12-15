"""Opt-in query plan check. Uses the same isolated PostgreSQL fixture as API tests.

Run pytest -s tests/admin_console_load.py. It only emits table names and local timings.
"""

import re
import statistics
import time
import uuid

from sqlalchemy import Uuid, event, func, insert, literal, select, text

from app.models.billing import CreditAccount, CreditReservation
from app.models.generation import GenerationJob as Job
from app.models.harness import ProductionRun as Run
from app.models.harness import ProductionTask as Step
from tests.test_admin_operations import read
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_platform_admin import setup

SIZE = 30000


def _seed(db, ids):
    tick = func.generate_series(1, SIZE).column_valued("i")
    for model, fields, other in (
        (Run, ["request_key", "goal"], [func.gen_random_uuid(), literal("offline")]),
        (Job, ["target_id", "provider"], [func.gen_random_uuid(), literal("offline")]),
    ):
        moment = func.now() - tick * text("interval '2 minutes'")
        data = select(
            func.gen_random_uuid(),
            literal(uuid.UUID(ids["project"]), Uuid),
            literal(uuid.UUID(str(ids["user"])), Uuid),
            text("case when i % 1001 = 0 then 'failed' else 'succeeded' end"),
            moment,
            moment,
            *other,
        )
        db.execute(
            insert(model.__table__).from_select(
                ["id", "project_id", "created_by", "status", "created_at", "updated_at", *fields],
                data,
            )
        )
    db.execute(
        insert(Step.__table__).from_select(
            ["id", "run_id", "key", "goal", "status"],
            select(func.gen_random_uuid(), Run.id, literal("root"), literal("offline"), Run.status),
        )
    )
    target = db.scalar(select(Run.id).where(Run.status == "failed").limit(1))
    db.add(Step(run_id=target, key="attention", goal="offline", status="uncertain"))
    db.add(
        Job(
            target_id=uuid.uuid4(),
            project_id=ids["project"],
            status="failed",
            provider="offline",
            created_by=ids["user"],
            routing_state={"phase": "submission_unknown"},
        )
    )
    db.add(CreditAccount(user_id=ids["user"], reserved=SIZE // 1001 + 1))
    db.flush()
    db.execute(
        insert(CreditReservation.__table__).from_select(
            ["job_id", "user_id", "units", "status", "settled_units", "updated_at"],
            select(
                Job.id,
                Job.created_by,
                literal(1),
                text("case when status='failed' then 'reserved' else 'settled' end"),
                text("case when status='failed' then null else 1 end"),
                Job.updated_at,
            ),
        )
    )
    # Raw SQL does not inherit SQLAlchemy schema translation.
    schema = db.get_bind().get_execution_options()["schema_translate_map"][None]
    if not re.fullmatch(r"test_media_[a-f0-9]{32}", schema):
        raise RuntimeError("Expected the temporary media test schema")
    for table in ("production_run", "production_task", "generation_job", "credit_reservation"):
        db.execute(text(f'ANALYZE "{schema}"."{table}"'))


def _scan(plan):
    table = plan.get("Relation Name")
    if table in {"production_run", "production_task", "generation_job", "credit_reservation"}:
        scans = plan.get("Actual Rows", 0) + plan.get("Rows Removed by Filter", 0)
        if scans > 2000:
            yield (
                f"{table}:{plan['Node Type']}:{scans}"
                f":{plan.get('Index Name', '-')}:loops={plan.get('Actual Loops')}"
            )
    for child in plan.get("Plans", []):
        yield from _scan(child)


def test_scale(studio):  # noqa: F811
    client, sessions, ids, _, _ = setup(studio)
    with sessions.begin() as db:
        engine = db.get_bind()
        _seed(db, ids)
    for url, maximum in (
        ("/operations/pulse", 3),
        ("/operations/schedulers", 8),
        ("/billing/reservations?limit=26", 3),
        ("/overview", 6),
        ("/tasks?include_total=false", 12),
        ("/tasks?include_total=false&state=uncertain", 12),
        ("/tasks?include_total=false&kind=production&limit=25", 10),
        ("/tasks?include_total=false&kind=generation&limit=100", 10),
        ("/tasks?include_total=false&state=attention&order=updated", 12),
        ("/operations/channels?days=7", 3),
        ("/operations/trends?days=30", 7),
    ):
        samples = []
        queries = []

        def watch(conn, cursor, statement, parameters, context, many, queries=queries):
            if statement.lstrip().startswith(("SELECT", "WITH")):
                queries.append((statement, parameters))

        event.listen(engine, "before_cursor_execute", watch)
        try:
            for _ in range(4):
                queries.clear()
                begin = time.perf_counter()
                body = read(client, url)
                samples.append(round((time.perf_counter() - begin) * 1000, 1))
                if url.startswith("/billing/"):
                    assert len(body) == 26
                if url.endswith("uncertain"):
                    assert len(body["items"]) == 2 and "total" not in body
        finally:
            event.remove(engine, "before_cursor_execute", watch)
        assert len(queries) <= maximum, (url, len(queries))
        scans = set()
        with engine.connect() as conn:
            for statement, parameters in queries:
                explain = conn.exec_driver_sql(
                    "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + statement, parameters
                ).scalar_one()
                scans.update(_scan(explain[0]["Plan"]))
        if url.startswith(("/tasks?", "/billing/")) or url in (
            "/operations/pulse",
            "/operations/schedulers",
        ):
            # Queue refreshes have no business reading the entire archive.
            assert not scans, (url, scans)
        print(
            url,
            "queries",
            len(queries),
            "median ms",
            statistics.median(samples[1:]),
            "large reads",
            sorted(scans),
        )
