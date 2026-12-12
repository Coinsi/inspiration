"""Exercise Alembic, including real pre-Temporal rows and a rollback of an unused upgrade."""

import json
import uuid

from sqlalchemy import inspect, text
from sqlalchemy.orm import Session

from alembic import command
from app.core.config import settings
from app.models.harness import ProductionRun
from app.modules.harness import resources, service
from tests.test_library_migrations import library_migration_schema, seed_legacy_library  # noqa: F401


def test_harness_upgrade_preserves_prior_scheduler_and_usage(library_migration_schema):  # noqa: F811
    connection, config, schema = library_migration_schema
    ids = seed_legacy_library(connection, schema)
    command.upgrade(config, "0083_workflow_indexes")
    project, owner = connection.execute(
        text("""
            SELECT p.id, p.owner_id FROM project p JOIN shot s ON s.project_id = p.id
            WHERE s.id = :id
        """),
        {"id": ids["shot"]},
    ).one()
    rid, tid = uuid.uuid4(), uuid.uuid4()
    connection.execute(
        text("""
            INSERT INTO production_run
            (id,project_id,created_by,request_key,goal,engine,status,revision,
             event_sequence,policy,context,plan,result,error)
            VALUES (:id,:project,:owner,:key,'prior execution','mock','paused',
                    1,0,'{}','{}','{}','{}','{}')
        """),
        {"id": rid, "project": project, "owner": owner, "key": uuid.uuid4()},
    )
    connection.execute(
        text("""
            INSERT INTO production_task
            (id,run_id,key,revision,role,kind,goal,status,attempts,
             dependencies,specification,state,result,error)
            VALUES (:id,:run,'first',1,'worker','agent','a prior task','queued',
                    1,'[]','{}',CAST(:state AS jsonb),'{}','{}')
        """),
        {"id": tid, "run": rid, "state": json.dumps({"checkpoint": 8})},
    )
    connection.execute(
        text("""
            INSERT INTO production_attempt
            (id,task_id,number,lease_token,status,operation,result,error)
            VALUES (:id,:task,1,:token,'succeeded',CAST(:operation AS jsonb),'{}','{}')
        """),
        {
            "id": uuid.uuid4(),
            "task": tid,
            "token": uuid.uuid4(),
            "operation": json.dumps({"elapsed_ms": 5100}),
        },
    )
    for first in (True, False):
        command.upgrade(config, "head")
        tables = set(inspect(connection).get_table_names(schema=schema))
        assert {
            "agent_memory",
            "agent_memory_request",
            "production_worker",
            "production_wake",
            "sandbox_execution",
        } <= tables
        assert connection.scalar(text("SELECT count(*) FROM production_wake")) == 0
        assert any(
            index["name"] == "ix_job_engineering_preview"
            for index in inspect(connection).get_indexes("generation_job", schema=schema)
        )
        assert any(
            index["name"] == "ix_attempt_present"
            for index in inspect(connection).get_indexes("production_attempt", schema=schema)
        )
        with Session(bind=connection, join_transaction_mode="create_savepoint") as db:
            run = db.get(ProductionRun, rid)
            assert run.orchestrator == "local" and run.status == "paused"
            assert run.temporal_target is None
            rows = service.tasks(db, run)
            assert len(rows) == 1 and rows[0].plan_position is None
            assert rows[0].state == {"checkpoint": 8}
            assert run.active_elapsed_ms is None
            assert resources.active_seconds(db, run, rows) == 5.1
            assert run.active_elapsed_ms == 5100
            db.commit()
        if first:
            command.downgrade(config, "0089_production_projection")
            connection.execute(text("UPDATE production_run SET orchestrator = 'temporal'"))
            connection.execute(
                text("""
                    INSERT INTO production_wake(run_id,token,due_at,attempts)
                    VALUES (:id,:token,now(),2)
                """),
                {"id": rid, "token": uuid.uuid4()},
            )
            command.upgrade(config, "head")
            assert connection.scalar(
                text("SELECT temporal_target FROM production_run")
            ) == settings.temporal_target
            assert connection.execute(
                text("SELECT target, attempts FROM production_wake")
            ).one() == (settings.temporal_target, 2)
            command.downgrade(config, "0083_workflow_indexes")
            columns = inspect(connection).get_columns("production_run", schema=schema)
            assert not {"orchestrator", "active_elapsed_ms"} & {c["name"] for c in columns}
            assert connection.scalar(text("SELECT count(*) FROM production_attempt")) == 1
