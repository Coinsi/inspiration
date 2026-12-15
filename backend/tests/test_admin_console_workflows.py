"""Contracts for the console, including real isolated PostgreSQL migrations."""

# ruff: noqa: F811
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta

from sqlalchemy import func, inspect, select
from sqlalchemy.pool import NullPool

from alembic import command
from app.core.config import settings
from app.models.generation import GenerationJob
from app.models.harness import ProductionWorker
from app.models.identity import AuditLog, User
from app.models.operations import AdminCaseEntry, OperatingExpense
from tests.test_admin_operations import read
from tests.test_library_migrations import library_migration_schema  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_platform_admin import ROOT, setup, token


def test_admin_migrations_upgrade_and_return_to_previous_schema(library_migration_schema):
    conn, config, schema = library_migration_schema
    command.upgrade(config, "0105_admin_indexes")
    catalog = inspect(conn)
    assert catalog.has_table("admin_case_entry", schema=schema)
    assert catalog.has_table("operating_expense", schema=schema)
    indexes = catalog.get_indexes("generation_job", schema=schema)
    assert "ix_admin_unknown_job" in {i["name"] for i in indexes}
    command.downgrade(config, "0103_text_search")
    assert not inspect(conn).has_table("admin_case", schema=schema)
    command.upgrade(config, "0105_admin_indexes")


def test_online_index_migration_can_resume_partially_created_indexes(monkeypatch):
    """Use a dedicated connection: concurrent builds must end transaction blocks."""
    import argparse
    import os

    import pytest
    from alembic.config import Config
    from sqlalchemy import create_engine, text
    from sqlalchemy.schema import CreateSchema, DropSchema

    if not (url := os.environ.get("TEST_DATABASE_URL")):
        pytest.skip("TEST_DATABASE_URL required")
    monkeypatch.setattr("logging.config.fileConfig", lambda *args, **kwargs: None)
    monkeypatch.setattr(settings, "enable_pgvector", False)
    engine = create_engine(url, poolclass=NullPool)
    schema = "test_indexes_" + uuid.uuid4().hex
    with engine.begin() as conn:
        conn.execute(CreateSchema(schema))
    try:
        with engine.connect() as conn:
            conn.execute(text(f'SET search_path TO "{schema}", public'))
            assert conn.scalar(text("select current_schema()")) == schema
            conn.commit()
            config = Config("alembic.ini")
            config.attributes.update(connection=conn, version_table_schema=schema)
            command.upgrade(config, "0104_admin_cases")
            # Never let an unqualified DROP resolve against another schema.
            conn.execute(text(f'SET search_path TO "{schema}"'))
            assert conn.scalar(text("select current_schema()")) == schema
            conn.execute(text('CREATE INDEX ix_admin_user_created ON "user" (created_at, id)'))
            conn.commit()
            config.cmd_opts = argparse.Namespace(x=["admin_indexes_concurrently=1"])
            command.upgrade(config, "0105_admin_indexes")
            assert any(
                i["name"] == "ix_admin_unknown_job"
                for i in inspect(conn).get_indexes("generation_job", schema=schema)
            )
            conn.commit()
            command.downgrade(config, "0104_admin_cases")
            assert not any(
                i["name"].startswith("ix_admin_")
                for i in inspect(conn).get_indexes("generation_job", schema=schema)
            )
    finally:
        with engine.begin() as conn:
            conn.execute(DropSchema(schema, cascade=True))
        engine.dispose()


def operator(sessions, uid, value):
    with sessions.begin() as db:
        account = db.get(User, uid)
        account.is_platform_admin, account.platform_role = True, value
    return token(uid)


def test_scoped_roles_do_not_inherit_model_publishing_or_review_rights(studio):
    client, sessions, ids, _, user = setup(studio)
    for value in ("support", "finance", "editor"):
        headers = operator(sessions, user, value)
        assert read(client, "/session", headers=headers)["role"] == value
        for path in (
            "/projects",
            "/billing/orders",
            "/system",
            "/audit",
            "/quotas",
            "/operations/channels",
            "/operations/schedulers",
        ):
            assert client.get(ROOT + path, headers=headers).status_code == 403, path
        expected = 200 if value != "editor" else 403
        assert client.get(ROOT + "/tasks", headers=headers).status_code == expected
        assert client.get(ROOT + "/cases", headers=headers).status_code == expected
        finance = client.get(ROOT + f"/users/{user}/finance", headers=headers)
        assert finance.status_code == (200 if value == "finance" else 403)
        if value != "editor":
            assert read(client, f"/users/{user}", headers=headers)["email"] == "or***@example.com"
            assert client.get(ROOT + f"/users?search={user}", headers=headers).json()["total"] == 1
            assert read(client, "/users?search=inary@example", headers=headers)["total"] == 0
            assert read(client, "/users?search=ordinary@example.com", headers=headers)["total"] == 1
        assert (
            client.post(
                ROOT + f"/users/{ids['user']}/actions",
                headers=headers,
                json={"expected_revision": 1, "action": "disable", "reason": "denied"},
            ).status_code
            == 403
        )


def test_case_claim_content_isolation_and_idempotence(studio):
    client, sessions, ids, basic, user = setup(studio)
    support = operator(sessions, user, "support")
    url = ROOT + "/cases"
    data = {
        "target_type": "project",
        "target_id": str(ids["project"]),
        "category": "review",
        "note": "operator only note",
        "request_key": str(uuid.uuid4()),
    }
    assert client.post(url, headers=support, json=data).status_code == 403
    result = client.post(url, json=data)
    assert result.status_code == 200
    rid = result.json()["id"]
    assert client.post(url, json=data).json() == result.json()
    assert client.post(url, json={**data, "note": "changed"}).status_code == 409
    assert client.post(url, json={**data, "request_key": str(uuid.uuid4())}).status_code == 409
    assert client.get(url + "/" + rid, headers=token(basic)).status_code == 404
    assert not read(client, "/cases", headers=support)["items"]
    assert "operator only note" not in client.get(ROOT + "/audit").text
    assert "operator only note" not in client.get(url).text

    def change(case, action, revision, headers=None, code=200):
        payload = {
            "action": action,
            "revision": revision,
            "request_key": str(uuid.uuid4()),
            "note": "operator comment",
        }
        result = client.post(url + f"/{case}/actions", headers=headers, json=payload)
        assert result.status_code == code, result.text
        return result.json()

    subject_url = f"/cases/subject?target_type=project&target_id={ids['project']}"
    assert read(client, subject_url)["active"] == {"review": rid}
    assert read(client, subject_url, headers=support)["active"] == {}
    assert not read(client, f"/audit?target_id={rid}", headers=token(basic))["items"]
    change(rid, "claim", 1)
    change(rid, "resolve", 2, code=409)
    change(rid, "clear", 2)
    assert not read(client, "/cases")["items"]
    assert read(client, "/cases?view=resolved")["items"][0]["disposition"] == "clear"
    change(rid, "reopen", 3)
    change(rid, "claim", 4)
    change(rid, "flag", 5)
    item = read(client, f"/cases/{rid}")
    assert item["status"] == "resolved" and item["entries"][0]["action"] == "flag"
    assert item["disposition"] == "flag"
    new = {**data, "request_key": str(uuid.uuid4()), "category": "incident"}
    with ThreadPoolExecutor(2) as pool:
        created = list(pool.map(lambda _: client.post(url, headers=support, json=new), range(2)))
    assert [r.status_code for r in created] == [200, 200]
    key = created[0].json()["id"]
    assert created[1].json()["id"] == key
    with ThreadPoolExecutor(2) as pool:
        statuses = list(
            pool.map(
                lambda h: (
                    client.post(
                        url + f"/{key}/actions",
                        headers=h,
                        json={
                            "revision": 1,
                            "note": "first",
                            "action": "claim",
                            "request_key": str(uuid.uuid4()),
                        },
                    ).status_code
                ),
                [token(basic), support],
            )
        )
    assert sorted(statuses) == [200, 409]
    with sessions() as db:
        assert (
            db.scalar(
                select(func.count())
                .select_from(AdminCaseEntry)
                .where(AdminCaseEntry.case_id == uuid.UUID(key))
            )
            == 2
        )
    detail = read(client, f"/cases/{key}", headers=support)
    owner, other = (support, token(basic)) if detail["mine"] else (token(basic), support)
    change(key, "resolve", 2, headers=other, code=409)
    change(key, "wait", 2, headers=owner)
    change(key, "claim", 3, headers=owner)
    change(key, "release", 4, headers=owner)
    change(key, "claim", 5, headers=other)
    change(key, "resolve", 6, headers=other)
    assert not read(client, "/cases", headers=support)["items"]
    assert read(client, f"/audit?target_id={key}")["total"] == 7


def test_reporting_and_expenses(studio, monkeypatch):
    client, sessions, ids, basic, normal = setup(studio)
    finance = operator(sessions, normal, "finance")
    monkeypatch.setattr(settings, "production_orchestrator", "temporal")
    now = datetime.now(UTC)
    with sessions.begin() as db:
        db.add(ProductionWorker(target=settings.temporal_target, seen_at=now))
        old = now - timedelta(hours=1)
        for i, status in enumerate(["failed", "succeeded", "submitted"]):
            db.add(
                GenerationJob(
                    project_id=ids["project"],
                    created_by=ids["user"],
                    target_type="creation",
                    target_id=uuid.uuid4(),
                    provider="test",
                    request_type="image",
                    status=status,
                    error="HTTP 429 secret-key" if not i else "",
                    routing_state={
                        "phase": "submission_unknown" if not i else "generated",
                        "model_name": "m",
                        "provider_name": "b",
                        "channel_name": "c",
                        "attempts": [{"phase": "dispatching", "provider_name": "a"}],
                    },
                    created_at=old,
                    updated_at=old + timedelta(seconds=30),
                )
            )
    pulse = read(client, "/operations/pulse")
    assert pulse["heartbeat_ok"] and pulse["stale_jobs"] == 1 and pulse["uncertain_jobs"] == 1
    with sessions.begin() as db:
        db.get(ProductionWorker, settings.temporal_target).seen_at = old
    assert not read(client, "/operations/pulse")["heartbeat_ok"]
    channels = read(client, "/operations/channels")
    assert "secret-key" not in str(channels)
    row = channels["items"][0]
    assert row["switched"] == 3 and row["limited"] == 1 and row["p95_seconds"] == 30
    assert row["unknown"] == 3 and row["actual"] is None
    assert (
        read(
            client,
            "/tasks",
            params={
                "model": "m",
                "channel": "c",
                "request_type": "image",
                "since": channels["since"],
                "until": channels["until"],
            },
        )["total"]
        == 3
    )
    assert "payments" not in read(client, "/operations/trends", headers=token(basic))
    assert "expenses" not in read(client, "/operations/trends", headers=token(basic))
    stats = read(client, "/operations/trends", headers=finance)
    assert sum(row["jobs"] for row in stats["daily"]) == 3
    assert not stats["expenses"] and not stats["payments"]
    url = ROOT + "/operations/expenses"
    data = {
        "request_key": str(uuid.uuid4()),
        "currency": "cny",
        "day": now.date().isoformat(),
        "category": "channels",
        "amount_minor": 1900,
        "reason": "invoice",
        "revision": 0,
    }
    assert client.post(url, json=data, headers=finance).status_code == 403
    assert client.post(url, json=data).json()["revision"] == 1
    assert client.post(url, json=data).json()["revision"] == 1
    assert client.post(url, json={**data, "amount_minor": 1234}).status_code == 409
    assert client.post(url, json={**data, "request_key": str(uuid.uuid4())}).status_code == 409
    assert (
        client.post(
            url,
            json={**data, "request_key": str(uuid.uuid4()), "currency": "usd", "amount_minor": 50},
        ).status_code
        == 200
    )
    assert (
        len(read(client, "/operations/expenses", params={"day": data["day"]}, headers=finance)) == 2
    )
    assert [x["amount"] for x in read(client, "/operations/trends")["expenses"]] == [1900, 50]
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(OperatingExpense)) == 2
        assert (
            db.scalar(
                select(func.count())
                .select_from(AuditLog)
                .where(AuditLog.action == "admin.expense.set")
            )
            == 2
        )
