"""Local-only acceptance fixture. Run in a new process after building the frontend."""

import os
import secrets
import tempfile
import threading
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path

import uvicorn
from sqlalchemy import create_engine
from sqlalchemy.engine import make_url
from sqlalchemy.schema import CreateSchema, DropSchema


def seed(db, password):
    from app.core.config import settings
    from app.core.security import hash_password
    from app.models.billing import CreditAccount, CreditEntry, CreditReservation
    from app.models.generation import GenerationJob, Quota
    from app.models.harness import ProductionAttempt, ProductionEvent, ProductionRun, ProductionTask
    from app.models.identity import Membership, Project, User
    from app.models.work import CreativeWork

    now = datetime.now(UTC)
    hashed = hash_password(password)
    accounts = {}
    for login, role, name in (
        ("admin", "super", "管理员"),
        ("operator", "admin", "平台运营"),
        ("support", "support", "客服"),
        ("finance", "finance", "财务"),
        ("editor", "editor", "内容编辑"),
        ("creator", None, "林间工作室"),
    ):
        accounts[login] = User(
            username=login + "_review",
            email=login + "-review@example.com",
            display_name=name,
            password_hash=hashed,
            is_platform_admin=bool(role),
            platform_role=role,
            created_at=now - timedelta(days=9),
        )
    db.add_all(accounts.values())
    for i in range(27):
        db.add(
            User(
                username=f"review_{i}",
                email=f"sample-{i}@example.com",
                display_name=f"创作者 {i + 1:02}",
                created_at=now - timedelta(days=i % 7),
            )
        )
    db.flush()
    owner = accounts["creator"].id
    project = Project(code="ADMIN-TEST", name="暮色来信", owner_id=owner)
    db.add(project)
    db.flush()
    db.add(Membership(project_id=project.id, user_id=owner, role="admin"))
    db.add(CreativeWork(project_id=project.id, title="验收作品", created_by=owner))
    db.add(Quota(project_id=project.id, scope="project", limit_cost=1000, used_cost=80))
    db.add(CreditAccount(user_id=owner, available=8000, reserved=1000))
    run = ProductionRun(
        project_id=project.id,
        created_by=owner,
        request_key=uuid.uuid4(),
        goal="PRIVATE-CONTENT",
        orchestrator="temporal",
        temporal_target=settings.temporal_target,
        status="needs_attention",
        event_sequence=32,
        created_at=now - timedelta(days=2),
        updated_at=now - timedelta(minutes=5),
    )
    db.add(run)
    db.flush()
    for i in range(1, 33):
        at = now - timedelta(minutes=(33 - i) * 10)
        db.add(
            ProductionEvent(
                run_id=run.id,
                sequence=i,
                kind="task.updated",
                payload={"status": "succeeded", "prompt": "PRIVATE-CONTENT"},
                created_at=at,
            )
        )
        status = "uncertain" if i == 32 else "failed" if i == 31 else "succeeded"
        task = ProductionTask(
            run_id=run.id,
            key=f"step_{i}",
            goal="PRIVATE-CONTENT",
            kind="tool",
            plan_position=i - 1,
            attempts=1,
            status=status,
            created_at=at,
            updated_at=at,
        )
        db.add(task)
        db.flush()
        db.add(
            ProductionAttempt(
                task_id=task.id,
                number=1,
                status=status,
                lease_token=uuid.uuid4(),
                operation=(
                    {
                        "phase": "tool", "tool": "capabilities.discover",
                        "arguments": {"query": "PRIVATE-SEARCH"},
                        "skill_route": [{
                            "id": str(uuid.uuid4()), "revision": 7, "name": "PRIVATE-SKILL",
                            "origin": "optional", "position": 1, "status": "missing_tools",
                            "unavailable_tools": ["web.search"],
                        }],
                    } if i in (1, 21) else {"phase": "tool", "tool": "media.generate"}
                ),
                result={"loaded": ["project.browse"], "total": 1} if i in (1, 21) else {},
                created_at=at,
                updated_at=at,
            )
        )
        channel = ("主渠道", "华东节点", "备用通道")[i % 3]
        phase = "submission_unknown" if i == 32 else "generated"
        job = GenerationJob(
            project_id=project.id,
            created_by=owner,
            request_type="video",
            provider="Example",
            target_type="creation",
            target_id=uuid.uuid4(),
            status="failed" if i == 32 else "succeeded",
            input_snapshot={"harness_origin": {"run_id": str(run.id), "task_id": str(task.id)}},
            routing_state={
                "phase": phase,
                "model_name": "Video Studio",
                "provider_name": "demo",
                "channel_name": channel,
                "attempts": [
                    {
                        "phase": part,
                        "at": (at + timedelta(seconds=sec)).isoformat(),
                        "channel_name": channel,
                        "provider_name": "demo",
                        "message": "PRIVATE-CONTENT",
                    }
                    for sec, part in [(2, "dispatching"), (6, phase)]
                ],
            },
            external_job_id=None if i == 32 else "PRIVATE-EXTERNAL-ID",
            estimated_cost=10,
            actual_cost=None if i == 32 else 10,
            created_at=at,
            updated_at=at + timedelta(seconds=191),
        )
        db.add(job)
        db.flush()
        if i == 31:
            task.state = {
                "technical_checks": [
                    {
                        "status": "failed",
                        "expected": {"duration_tolerance_ms": 250},
                        "checks": [
                            {
                                "status": "failed",
                                "name": "expected_duration_ms",
                                "actual": 4460,
                                "expected": 4000,
                            }
                        ],
                    }
                ]
            }
        if i >= 31:
            task.error = {
                "job_id": str(job.id),
                "message": "PRIVATE-CONTENT",
                "code": "GENERATION_SUBMISSION_UNCERTAIN"
                if i == 32
                else "TECHNICAL_VALIDATION_FAILED",
            }
            db.add(
                CreditReservation(
                    job_id=job.id,
                    user_id=owner,
                    units=1000,
                    status="reserved" if i == 32 else "settled",
                    settled_units=None if i == 32 else 1000,
                )
            )
            db.add(
                CreditEntry(
                    user_id=owner,
                    reference_id=job.id,
                    kind="generation_reserve",
                    available_delta=-1000,
                    reserved_delta=1000,
                )
            )
            if i == 31:
                db.add(
                    CreditEntry(
                        user_id=owner,
                        reference_id=job.id,
                        kind="generation_settle",
                        available_delta=0,
                        reserved_delta=-1000,
                    )
                )
    for day in range(1, 8):
        for i in range(day * 2):
            at = now - timedelta(days=day, minutes=i)
            db.add(
                GenerationJob(
                    project_id=project.id,
                    created_by=owner,
                    request_type="image",
                    provider="Image Studio",
                    target_type="creation",
                    target_id=uuid.uuid4(),
                    created_at=at,
                    updated_at=at + timedelta(seconds=60),
                    status="failed" if not i else "succeeded",
                    error=None if i else "HTTP 429 PRIVATE-CONTENT",
                )
            )
    db.add(
        GenerationJob(
            project_id=project.id,
            created_by=owner,
            request_type="video",
            provider="Video Studio",
            target_type="creation",
            target_id=uuid.uuid4(),
            status="submitted",
            created_at=now - timedelta(hours=3),
            updated_at=now - timedelta(hours=2),
        )
    )


def serve():
    """Require an explicitly local DB and serve only the built app and test API."""
    url = make_url(os.environ["TEST_DATABASE_URL"])
    if (
        url.host not in {"127.0.0.1", "localhost"}
        or url.query
        or url.get_backend_name() != "postgresql"
    ):
        raise RuntimeError("A query-free local PostgreSQL test URL is required")
    password = os.environ["ADMIN_TEST_PASSWORD"]
    root = Path(__file__).resolve().parents[2]
    dist = root / "frontend" / "dist"
    if not (dist / "index.html").is_file():
        raise RuntimeError("Build the frontend first")
    schema = "test_console_" + uuid.uuid4().hex
    control = create_engine(url)
    home = Path.cwd()
    with tempfile.TemporaryDirectory(prefix="admin-acceptance-") as tmp:
        os.chdir(tmp)
        os.environ.update(
            DATABASE_URL=url.set(query={"options": "-csearch_path=" + schema}).render_as_string(
                hide_password=False
            ),
            APP_ENV="dev",
            SECRET_KEY=secrets.token_hex(32),
            ENABLE_PGVECTOR="false",
            FS_STORAGE_DIR=tmp,
            STORAGE_BACKEND="fs",
            CELERY_EAGER="true",
            LIBRARY_INDEXER_URL="",
            TRANSCRIBER_URL="",
            LIBRARY_WORKER_ENABLED="false",
            TRANSCRIPTION_WORKER_ENABLED="false",
            LIBRARY_PROCESSING_ENABLED="false",
            AGENT_WORKER_ENABLED="false",
            CANVAS_WORKER_ENABLED="false",
            E2B_ENABLED="false",
        )
        from fastapi.responses import FileResponse
        from fastapi.staticfiles import StaticFiles

        from app.core.database import SessionLocal, engine
        from app.main import app
        from app.models import Base
        from app.modules.harness import temporal_status

        async def fixture_pending(_):
            return {
                "status": "running",
                "history_events": 51,
                "private": "PRIVATE-CONTENT",
                "activities": [
                    {
                        "activity": "dispatch",
                        "state": "started",
                        "attempt": 2,
                        "scheduled_ago_ms": 12000,
                        "last_heartbeat_ago_ms": 5000,
                        "schedule_to_start_ms": 810,
                    }
                ],
            }

        # The browser fixture must never contact an operator's configured cluster.
        temporal_status.inspect_pending = fixture_pending

        with control.begin() as conn:
            conn.execute(CreateSchema(schema))
        try:
            with engine.begin() as conn:
                if conn.exec_driver_sql("select current_schema()").scalar_one() != schema:
                    raise RuntimeError("Incorrect local test schema")
                Base.metadata.create_all(conn, checkfirst=False)
            with SessionLocal.begin() as db:
                seed(db, password)
            app.mount("/assets", StaticFiles(directory=dist / "assets"), name="assets")

            @app.get("/projects")
            @app.get("/projects/{rest:path}")
            @app.get("/billing")
            @app.get("/admin")
            @app.get("/admin/{rest:path}")
            def shell(rest: str = ""):
                return FileResponse(dist / "index.html")

            server = uvicorn.Server(
                uvicorn.Config(
                    app,
                    host="127.0.0.1",
                    port=int(os.environ.get("ADMIN_TEST_PORT", "18146")),
                    lifespan="off",
                    access_log=False,
                )
            )

            def stop_when_requested():
                stop = os.environ.get("ADMIN_TEST_STOP")
                if stop:
                    import time

                    for _ in range(7200):
                        if Path(stop).is_file():
                            break
                        time.sleep(1)
                    server.should_exit = True

            threading.Thread(target=stop_when_requested, daemon=True).start()
            server.run()
        finally:
            engine.dispose()
            with control.begin() as conn:
                conn.execute(DropSchema(schema, cascade=True))
            control.dispose()
            os.chdir(home)


if __name__ == "__main__":
    serve()
