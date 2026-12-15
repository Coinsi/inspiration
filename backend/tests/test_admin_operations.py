"""Exercise console operations against real isolated PostgreSQL with simulated external delivery."""

# ruff: noqa: F811
import asyncio
import os
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import event, func, select

from app.core.config import settings
from app.models.billing import CreditReservation
from app.models.conversation import ConversationMessage
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionEvent, ProductionRun, ProductionTask, ProductionWake
from app.models.identity import AuditLog
from tests.test_chat_video_acceptance import execute_step, historical_clip
from tests.test_generation_billing import account
from tests.test_harness_remote_delivery import (
    test_unknown_remote_loss_stays_uncertain_without_resubmission_or_budget_release as lost,
)
from tests.test_harness_remote_delivery import (
    tools,  # noqa: F401
)
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_platform_admin import ROOT, setup, token


def read(client, path, **kw):
    response = client.get(ROOT + path, **kw)
    assert response.status_code == 200, (response.status_code, response.text[:350])
    return response.json()


def intervention(trace, action):
    return {
        "action": action,
        "request_key": str(uuid.uuid4()),
        "reason": "operator investigation",
        "revision": trace["revision"],
        "sequence": trace["sequence"],
    }


def test_uncertain_filter_includes_job_and_owning_run_before_paging(studio, monkeypatch, tools):
    client, sessions, ids, basic, normal = setup(studio)
    lost(studio, monkeypatch, "submission_unknown")
    with sessions() as db:
        job = db.scalars(select(GenerationJob)).one()
        run_id = db.scalars(select(ProductionRun.id)).one()
        jid = job.id
        engine = db.get_bind()
    for page in (0, 1):
        result = read(client, f"/tasks?state=uncertain&limit=1&offset={page}")
        assert result["total"] == 2 and result["items"][0]["uncertain"]
    for kind, key in [("generation", jid), ("production", run_id)]:
        result = read(client, f"/tasks?kind={kind}&state=uncertain")
        assert result["total"] == 1 and result["items"][0]["id"] == str(key)
    assert read(client, "/tasks?kind=upload&state=uncertain")["total"] == 0
    assert read(client, f"/tasks?state=uncertain&project_id={ids['other']}")["total"] == 0
    assert read(client, f"/tasks?state=uncertain&user_id={normal}")["total"] == 0
    trace = read(client, f"/runs/{run_id}/trace?view=jobs", headers=token(basic))
    assert trace["items"][0]["uncertain"] and not trace["operations"]
    assert "credits" not in trace["totals"]
    assert client.get(ROOT + f"/runs/{run_id}/trace", headers=token(normal)).status_code == 403
    sql = []

    def capture(conn, cursor, statement, parameters, context, executemany):
        sql.append(statement)

    event.listen(engine, "before_cursor_execute", capture)
    try:
        overview = read(client, "/overview")
        assert overview["attention_tasks"] == 1
        assert len(sql) <= 6
        assert sum("UNION ALL" in stmt for stmt in sql) <= 2
    finally:
        event.remove(engine, "before_cursor_execute", capture)


def test_admin_recheck_preserves_paid_output_and_redacts_provider_payload(
    studio, monkeypatch, tmp_path
):
    client, sessions, _, basic, _ = setup(studio)
    rid, mid, jid, _, _ = historical_clip(studio, monkeypatch, tmp_path)
    base = f"/runs/{rid}"
    job = f"/tasks/generation/{jid}"
    with sessions.begin() as db:
        source = db.scalar(select(Generation.id))
        j = db.get(GenerationJob, jid)
        j.routing_state = {
            **j.routing_state,
            "attempts": [
                {
                    "phase": "accepted",
                    "channel_name": "test",
                    "message": "SECRET_PROMPT",
                    "provider_name": "https://never-show.invalid",
                    "external_job_id": "PRIVATE_ID",
                }
            ],
        }
    row = read(client, f"/tasks/production/{rid}", headers=token(basic))
    assert "4.46" in row["diagnosis"]["message"] and "0.25" in row["diagnosis"]["message"]
    english = read(client, f"/tasks/production/{rid}", headers={"Accept-Language": "en"})
    assert "target is 4 s" in english["diagnosis"]["message"]
    info = read(client, job)
    assert info["output_count"] == 1 and info["credits"]["settled"] == 500
    assert info["credits"]["reserved"] == 0 and info["credits"]["released"] == 0
    assert all(secret not in str(info) for secret in ("SECRET_PROMPT", "never-show", "PRIVATE_ID"))
    assert "credits" not in read(client, job, headers=token(basic))
    trace = read(client, base + "/trace")
    assert trace["totals"]["credits"]["settled"] == 500
    step = trace["items"][0]
    assert step["validation"] == "failed" and "goal" not in step and "state" not in step
    assert read(client, base + f"/steps/{step['id']}/attempts")["items"]
    assert not read(client, f"/runs/{uuid.uuid4()}/steps/{step['id']}/attempts")["items"]
    assert trace["operations"] == ["recheck_media"]
    payload = intervention(trace, "recheck_media")
    url = ROOT + base + "/recover"
    assert client.post(url, json=payload, headers=token(basic)).status_code == 403
    assert client.post(url, json={**payload, "reason": "  "}).status_code == 422
    assert client.post(url, json={**payload, "sequence": 0}).status_code == 409
    assert client.post(url, json=payload).json()["replayed"] is False
    assert client.post(url, json=payload).json()["replayed"] is True
    assert client.post(url, json={**payload, "reason": "changed"}).status_code == 409
    execute_step(sessions, rid)
    with sessions() as db:
        assert db.get(ConversationMessage, mid).status == "completed"
        assert db.scalars(select(Generation.id)).one() == source
        assert db.scalars(select(GenerationJob.id)).one() == jid
        assert db.scalars(select(CreditReservation.settled_units)).one() == 500
        audit = db.scalars(
            select(AuditLog).where(AuditLog.action == "admin.run.recheck_media")
        ).one()
        assert audit.detail["reason"] == "operator investigation"
    assert account(studio) == (500, 0)
    assert not read(client, base + "/trace")["operations"]


def test_temporal_redrive_cannot_revive_paused_or_uncertain_work(studio):
    client, sessions, ids, basic, _ = setup(studio)
    with sessions.begin() as db:
        old = datetime.now(UTC) - timedelta(days=2)
        run = ProductionRun(
            project_id=ids["project"],
            created_by=ids["user"],
            request_key=uuid.uuid4(),
            goal="PRIVATE",
            orchestrator="temporal",
            temporal_target=settings.temporal_target,
            status="running",
            updated_at=old,
            created_at=old,
            event_sequence=65,
        )
        db.add(run)
        db.flush()
        rid = run.id
        db.add_all(
            ProductionEvent(
                run_id=rid, sequence=i, kind="task.started", payload={"prompt": "PRIVATE"}
            )
            for i in range(1, 66)
        )
        db.add_all(
            ProductionTask(run_id=rid, key=str(i), goal="PRIVATE", status="queued", plan_position=i)
            for i in range(52)
        )
    assert read(client, "/tasks?state=stale&order=oldest")["total"] == 1
    trace_url = f"/runs/{rid}/trace"
    timeline = read(client, trace_url + "?view=events&limit=3")
    assert timeline["more"] and [r["sequence"] for r in timeline["items"]] == [65, 64, 63]
    assert read(client, trace_url + "?view=events&before=63")["items"][0]["sequence"] == 62
    assert "PRIVATE" not in str(timeline)
    tail = read(client, trace_url + "?status=queued&offset=50")
    assert len(tail["items"]) == 2 and not tail["more"] and tail["totals"]["steps"]["queued"] == 52
    url = ROOT + f"/runs/{rid}/recover"
    wake = intervention(timeline, "wake")
    assert client.post(url, json=wake, headers=token(basic)).status_code == 403
    with sessions.begin() as db:
        db.get(ProductionRun, rid).status = "paused"
    assert client.post(url, json=wake).status_code == 409
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        run.status, run.updated_at = "running", old
        step = db.scalar(select(ProductionTask))
        step.status, tid = "uncertain", step.id
    assert client.post(url, json=wake).status_code == 409
    with sessions.begin() as db:
        db.get(ProductionTask, tid).status = "queued"
    assert client.post(url, json=wake).status_code == 200
    assert client.post(url, json=wake).json()["replayed"]
    assert client.post(url, json={**wake, "request_key": str(uuid.uuid4())}).status_code == 409
    with sessions() as db:
        assert db.get(ProductionWake, rid).target == settings.temporal_target
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == 0
        assert db.get(ProductionRun, rid).event_sequence == 66


def scheduler_run(sessions, ids):
    with sessions.begin() as db:
        run = ProductionRun(
            project_id=ids["project"],
            created_by=ids["user"],
            request_key=uuid.uuid4(),
            goal="PRIVATE",
            orchestrator="temporal",
            temporal_target=settings.temporal_target,
            status="running",
        )
        db.add(run)
        db.flush()
        return run.id


def test_scheduler_queue_counts_active_and_closing_without_duplication(studio):
    client, sessions, ids, _, _ = setup(studio)
    active, closing, done = [scheduler_run(sessions, ids) for _ in range(3)]
    with sessions.begin() as db:
        db.get(ProductionRun, closing).status = "canceled"
        db.get(ProductionRun, done).status = "succeeded"
        for rid in (active, closing):
            db.add(
                ProductionWake(
                    run_id=rid,
                    target=settings.temporal_target if rid == active else "old-target",
                    token=uuid.uuid4(),
                    due_at=datetime.now(UTC) - timedelta(hours=1),
                    last_error="PRIVATE" if rid == active else None,
                )
            )
    overview = read(client, "/operations/schedulers")
    target = overview["targets"][0]
    assert target["active"] == {"running": 1}
    assert (target["wakes"], target["closing"], target["due"]) == (2, 1, 2)
    assert (target["missing"], target["misrouted"], target["retrying"]) == (0, 1, 1)
    assert {item["id"]: item["issue"] for item in overview["items"]} == {
        str(active): "retrying",
        str(closing): "misrouted",
    }
    assert "PRIVATE" not in str(overview)


def test_scheduler_overview_does_not_make_rpcs_and_inspection_is_redacted(studio, monkeypatch):
    from app.modules.harness import temporal_status

    client, sessions, ids, basic, normal = setup(studio)
    rid = scheduler_run(sessions, ids)
    inspected = []

    async def inspect(run_id):
        inspected.append(run_id)
        return {
            "status": "running",
            "history_events": 17,
            "payload": "PRIVATE",
            "activities": [
                {
                    "state": "started",
                    "attempt": 1,
                    "activity": "dispatch",
                    "last_heartbeat_ago_ms": 340,
                    "sensitive": "PRIVATE",
                }
            ],
        }

    monkeypatch.setattr(temporal_status, "inspect_pending", inspect)
    overview = read(client, "/operations/schedulers")
    assert overview["items"][0]["issue"] == "missing"
    assert overview["items"][0]["id"] == str(rid)
    assert overview["targets"][0]["missing"] == 1
    assert read(client, f"/runs/{rid}/trace")["scheduler"] == "current"
    path = ROOT + f"/runs/{rid}/scheduler/check"
    denied = client.post(path, headers=token(normal))
    assert denied.status_code == 403
    assert not inspected
    result = client.post(path, headers=token(basic))
    assert result.status_code == 200
    assert result.json()["activities"] == [
        {"state": "started", "attempt": 1, "activity": "dispatch", "last_heartbeat_ago_ms": 340}
    ]
    assert "PRIVATE" not in str(overview) + result.text
    with sessions.begin() as db:
        assert db.scalar(select(AuditLog).where(AuditLog.action == "admin.run.inspect"))
        db.get(ProductionRun, rid).temporal_target = "different"
    assert client.post(path).status_code == 409
    assert inspected == [rid]


@pytest.mark.asyncio
@pytest.mark.skipif(not os.getenv("TEMPORAL_TEST_CLI"), reason="Needs a local Temporal server")
async def test_admin_inspects_real_queued_workflow(studio, monkeypatch, tmp_path):
    """No worker is started. Reading the queue must not signal or run the flow."""
    from temporalio.testing import WorkflowEnvironment

    from app.modules.harness.temporal_flow import ProductionFlow
    from app.modules.harness.temporal_worker import workflow_id

    client, sessions, ids, _, _ = setup(studio)
    async with await WorkflowEnvironment.start_local(
        dev_server_existing_path=os.environ["TEMPORAL_TEST_CLI"],
        ip="127.0.0.1",
        dev_server_database_filename=str(tmp_path / "queue.db"),
        dev_server_startup_timeout=timedelta(seconds=60),
    ) as env:
        address = env.client.service_client.config.target_host
        assert address.startswith(("127.0.0.1:", "localhost:"))
        monkeypatch.setattr(settings, "temporal_address", address)
        monkeypatch.setattr(settings, "temporal_namespace", "default")
        monkeypatch.setattr(settings, "temporal_tls", False)
        monkeypatch.setattr(settings, "temporal_api_key", "")
        monkeypatch.setattr(settings, "temporal_task_queue", f"admin-test-{uuid.uuid4().hex}")
        rid = scheduler_run(sessions, ids)
        handle = await env.client.start_workflow(
            ProductionFlow.run,
            str(rid),
            id=workflow_id(rid),
            task_queue=settings.temporal_task_queue,
        )
        before = await handle.describe()
        response = await asyncio.to_thread(client.post, ROOT + f"/runs/{rid}/scheduler/check")
        assert response.status_code == 200
        result = response.json()
        assert result["status"] == "running"
        assert result["workflow_task"]["state"] == "scheduled"
        assert (await handle.describe()).history_length == before.history_length
        with sessions() as db:
            assert not db.get(ProductionWake, rid)
            assert not db.scalar(select(ProductionTask))
