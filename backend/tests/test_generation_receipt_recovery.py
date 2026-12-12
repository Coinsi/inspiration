# ruff: noqa: F811
import json
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from sqlalchemy import func, select

from app.adapters.generation.mock import MockProvider
from app.core.config import settings
from app.models.billing import CreditReservation
from app.models.engineering import EngineeringDelivery
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionRun
from app.modules.engineering import delivery
from app.modules.generation import jobs, workbench
from app.modules.harness import resources
from app.modules.tools.invocation import invoke
from tests.test_generation_billing import account, configure
from tests.test_harness_context import context as project_context
from tests.test_harness_media_tools import args, context, ctx, setup_run
from tests.test_library_migrations import library_migration_schema  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401


class ProcessEnded(BaseException):
    pass


def non_eager(studio, monkeypatch):
    client, sessions, ids = studio
    monkeypatch.setattr(settings, "celery_eager", False)
    monkeypatch.setattr(settings, "generation_executor", "celery")
    monkeypatch.setattr(delivery, "SessionLocal", sessions)
    return client, sessions, ids


def make_poll_due(db, jid):
    from datetime import UTC, datetime, timedelta

    row = db.get(EngineeringDelivery, jid)
    assert row.state == "awaiting_poll" and row.poll_not_before
    row.next_attempt_at = row.poll_not_before = datetime.now(UTC) - timedelta(seconds=1)
    db.commit()


def test_saved_image_receipt_survives_worker_loss(studio, monkeypatch):
    from datetime import UTC, datetime, timedelta

    model = configure(studio)
    client, sessions, ids = non_eager(studio, monkeypatch)
    messages = []
    monkeypatch.setattr(
        delivery, "publish", lambda job, receipt_only=False: messages.append((job.id, receipt_only))
    )
    body = workbench.Create(
        request_key=uuid.uuid4(), provider=model["provider_name"], prompt_override="an image"
    )
    with sessions() as db:
        job = workbench.create_job(db, project_context(db, ids), body)
        jid = job.id
        db.commit()  # Service exits before publishing to the broker.
    assert delivery.pump() == 1 and messages == [(jid, False)]
    original_poll = MockProvider.poll
    submitted = []
    original_submit = MockProvider.submit

    def submit(provider, req):
        submitted.append(req.prompt)
        return original_submit(provider, req)

    monkeypatch.setattr(MockProvider, "submit", submit)

    def interrupt(*_):
        raise ProcessEnded()

    monkeypatch.setattr(MockProvider, "poll", interrupt)
    with sessions() as db, pytest.raises(ProcessEnded):
        jobs.execute(db, jid)
    with sessions() as db:
        row = db.get(EngineeringDelivery, jid)
        assert row.image_receipt is not None
        row.lease_expires_at = datetime.now(UTC) - timedelta(seconds=1)
        db.commit()
    assert delivery.recover_expired() == 1 and delivery.pump() == 1
    assert messages[-1] == (jid, True)
    monkeypatch.setattr(MockProvider, "poll", original_poll)
    with sessions() as db:
        jobs.execute(db, jid, receipt_only=True)
        jobs.execute(db, jid, receipt_only=True)
        assert db.get(GenerationJob, jid).status == "succeeded"
        assert db.get(EngineeringDelivery, jid).image_receipt is None
        assert db.scalar(select(func.count()).select_from(Generation)) == 1
    assert len(submitted) == 1 and account(studio) == (875, 0)


def test_cancel_frees_wallet_and_run_budget_for_sibling(studio, monkeypatch):
    model = configure(studio, amount="2")
    client, sessions, ids = non_eager(studio, monkeypatch)
    rid, tids = setup_run(sessions, ids, budget=2, task_count=2)
    arguments = args(provider=model["provider_name"])
    with sessions() as db:
        result = invoke(
            db, ctx(db, ids), context(rid, tids[0]), "media.generate", arguments, allow_charges=True
        )
        assert result.status == "succeeded", result.model_dump()
        jid = uuid.UUID(result.data["job_id"])
        assert result.data["status"] == "pending"
    assert account(studio) == (800, 200)
    rsp = client.post(f"/api/v1/projects/{ids['project']}/jobs/{jid}/cancel")
    assert rsp.status_code == 200 and rsp.json()["status"] == "canceled"
    assert account(studio) == (1000, 0)
    with sessions() as db:
        assert db.get(CreditReservation, jid).status == "released"
        result = invoke(
            db, ctx(db, ids), context(rid, tids[1]), "media.generate", arguments, allow_charges=True
        )
        assert result.status == "succeeded", result.model_dump()
        run = db.get(ProductionRun, rid)
        assert len(run.context["budget_reservations"]) == 2
        assert (
            resources.summary(run)["output_storage_bytes"]["reserved_or_unknown"]
            == 256 * 1024 * 1024
        )
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == 2


def test_migration_backfills_only_unfinished_remote_images(library_migration_schema):
    from sqlalchemy import text

    from alembic import command
    from tests.test_library_migrations import seed_legacy_library

    connection, config, schema = library_migration_schema
    ids = seed_legacy_library(connection, schema)
    command.upgrade(config, "0079_agent_oauth")
    project = connection.scalar(
        text("SELECT project_id FROM shot WHERE id = :id"), {"id": ids["shot"]}
    )
    for status in ("pending", "running", "succeeded"):
        connection.execute(
            text("""
            INSERT INTO generation_job
            (id,project_id,target_type,target_id,provider,request_type,status,priority,params,input_snapshot,routing_state)
            VALUES (:id,:project,'shot',:shot,'image-fixture','image',:status,0,'{}','{}','{}')
        """),
            {"id": uuid.uuid4(), "project": project, "shot": ids["shot"], "status": status},
        )
    command.upgrade(config, "0080_generation_receipts")
    assert dict(
        connection.execute(
            text("""
        SELECT j.status,d.state FROM generation_job j JOIN engineering_delivery d ON d.job_id=j.id
        WHERE j.provider='image-fixture'
    """)
        ).all()
    ) == {"pending": "pending", "running": "acknowledged"}
    for status in ("pending", "running", "succeeded"):
        connection.execute(
            text("""
            INSERT INTO generation_job
              (id,project_id,target_type,target_id,provider,request_type,status,priority,params,input_snapshot,routing_state)
            VALUES (:id,:project,'shot',:shot,'local','image',:status,0,
                    '{}','{"operation":"refine"}','{}')
        """),
            {"id": uuid.uuid4(), "project": project, "shot": ids["shot"], "status": status},
        )
    from sqlalchemy.orm import Session

    with Session(bind=connection, join_transaction_mode="create_savepoint") as db:
        owner = connection.scalar(
            text("SELECT owner_id FROM project WHERE id = :p"), {"p": project}
        )
        # Use the 0080 schema. Today's ORM also maps columns added in later revisions.
        run_id = uuid.uuid4()
        db.execute(
            text("""
                INSERT INTO production_run
                (id,project_id,created_by,request_key,goal,engine,status,revision,
                 event_sequence,policy,context,plan,result,error)
                VALUES (:id,:project,:owner,:key,'Legacy reservations','cloud_llm','queued',
                        1,0,'{}','{}','{}','{}','{}')
            """),
            {"id": run_id, "project": project, "owner": owner, "key": uuid.uuid4()},
        )
        legacy = {}
        for phase in ("rejected", "submission_unknown"):
            job = GenerationJob(
                project_id=project,
                created_by=owner,
                target_id=ids["shot"],
                provider="legacy",
                request_type="image",
                status="failed",
                input_snapshot={"harness_origin": {"run_id": str(run_id)}},
                routing_state={"phase": phase},
            )
            db.add(job)
            db.flush()
            legacy[phase] = {
                "job_id": str(job.id),
                "status": "reserved",
                "actual": {},
                "reserved": {"output_storage_bytes": 256},
            }
        db.execute(
            text("UPDATE production_run SET context=CAST(:body AS jsonb) WHERE id=:id"),
            {"body": json.dumps({"resource_reservations": legacy}), "id": run_id},
        )
        db.commit()
    command.upgrade(config, "0081_generation_delivery")
    with Session(bind=connection, join_transaction_mode="create_savepoint") as db:
        entries = db.scalar(
            text("SELECT context FROM production_run WHERE id=:id"), {"id": run_id}
        )["resource_reservations"]
        assert entries["rejected"]["actual"] == {"output_storage_bytes": 0}
        assert db.get(GenerationJob, uuid.UUID(legacy["rejected"]["job_id"])).actual_cost == 0
        assert entries["submission_unknown"] == legacy["submission_unknown"]
        assert (
            db.get(GenerationJob, uuid.UUID(legacy["submission_unknown"]["job_id"])).actual_cost
            is None
        )
    assert dict(
        connection.execute(
            text("""
        SELECT j.status, d.state FROM generation_job j
        JOIN engineering_delivery d ON j.id = d.job_id WHERE j.provider = 'local'
    """)
        ).all()
    ) == {"pending": "pending", "running": "acknowledged"}
    command.downgrade(config, "0080_generation_receipts")
    command.upgrade(config, "0081_generation_delivery")
    command.downgrade(config, "0079_agent_oauth")
    command.upgrade(config, "0080_generation_receipts")


def test_recover_before_submission_requeues_once(studio, monkeypatch):
    from datetime import UTC, datetime, timedelta

    from tests.test_harness_remote_delivery import queued

    sessions, _, _, _, jid, _ = queued(studio, monkeypatch)
    with sessions() as db:
        job = db.get(GenerationJob, jid, with_for_update=True)
        delivery.claim(db, job)
        job.status = "submitted"
        db.get(EngineeringDelivery, jid).lease_expires_at = datetime.now(UTC) - timedelta(seconds=1)
        db.commit()
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sum(pool.map(lambda _: delivery.recover_expired(), range(2))) == 1
    with sessions() as db:
        assert db.get(GenerationJob, jid).status == "pending"
        jobs.execute(db, jid)
        jobs.execute(db, jid)
        assert db.get(GenerationJob, jid).status == "succeeded"
        assert db.scalar(select(func.count()).select_from(Generation)) == 1


def test_new_user_gets_dispatch_turn_before_older_backlog(studio, monkeypatch):
    from datetime import UTC, datetime, timedelta

    from app.models.identity import User

    _, sessions, ids = non_eager(studio, monkeypatch)
    published = []
    monkeypatch.setattr(delivery, "publish", lambda job: published.append(job.id))
    with sessions() as db:
        other = User(username="second", email="second@example.test", display_name="Second")
        db.add(other)
        db.flush()
        queued = []
        for index, owner in enumerate([ids["user"], ids["user"], ids["user"], other.id]):
            job = GenerationJob(
                project_id=ids["project"],
                target_id=ids["shot"],
                provider="remote-image",
                request_type="image",
                created_by=owner,
            )
            db.add(job)
            db.flush()
            row = delivery.enqueue(db, job)
            row.next_attempt_at = datetime.now(UTC) - timedelta(minutes=4 - index)
            queued.append(job.id)
        db.commit()
    assert delivery.pump(limit=2) == 2
    assert published == [queued[0], queued[3]]


def test_confirmed_capacity_changes_route_with_one_job_and_settlement(studio, monkeypatch):
    from app.adapters.contracts import GenerationResult
    from app.models.billing import CreditEntry
    from tests.test_creative_models import group
    from tests.test_generation_billing import submit
    from tests.test_model_channels import add
    from tests.test_platform_models import ROOT

    client, sessions, _ = studio
    original = configure(studio, amount="2", direct=True)
    channel = client.post(
        ROOT + "/model-channels",
        json={"name": "备用渠道", "endpoint": "https://backup.example/v1", "token": "fixture"},
    )
    assert channel.status_code == 200, channel.text
    backup = add(
        client,
        ROOT,
        channel.json()["id"],
        protocol="mock",
        model="backup",
        price={"mode": "per_request", "amount": "1"},
    )
    model = group(client, ROOT, [original, backup])
    calls = []
    orig_submit, orig_poll = MockProvider.submit, MockProvider.poll

    def submit_once(provider, request):
        calls.append(provider._cfg["config"]["model"])
        return orig_submit(provider, request)

    def poll(provider, handle):
        if provider._cfg["config"]["model"] != "backup":
            return GenerationResult.confirmed_failure("No capacity", kind="provider_capacity")
        return orig_poll(provider, handle)

    monkeypatch.setattr(MockProvider, "submit", submit_once)
    monkeypatch.setattr(MockProvider, "poll", poll)
    response = submit(studio, model)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["status"] == "succeeded", result
    assert calls == ["image-one", "backup"]
    assert account(studio) == (900, 0)
    with sessions() as db:
        job = db.scalars(select(GenerationJob)).one()
        assert db.scalars(select(CreditReservation)).one().settled_units == 100
        assert (
            db.scalar(
                select(func.count())
                .select_from(CreditEntry)
                .where(CreditEntry.kind == "generation_settle")
            )
            == 1
        )
        history = job.routing_state["attempts"]
        failed = next(entry for entry in history if entry["phase"] == "upstream_failed")
        assert failed["external_job_id"] and failed["provider_name"] == original["provider_name"]
        assert job.routing_state["provider_name"] == backup["provider_name"]


def test_cancel_entire_run_releases_unsent_generation(studio, monkeypatch):
    from tests.test_harness_runtime import command

    model = configure(studio, amount="2")
    _, sessions, ids = non_eager(studio, monkeypatch)
    rid, tids = setup_run(sessions, ids, budget=2)
    with sessions() as db:
        request = invoke(
            db,
            ctx(db, ids),
            context(rid, tids[0]),
            "media.generate",
            args(provider=model["provider_name"]),
            allow_charges=True,
        )
        jid = uuid.UUID(request.data["job_id"])
    assert account(studio) == (800, 200)
    with sessions() as db:
        command(db, ids, rid, "cancel")
        db.commit()
        assert db.get(GenerationJob, jid).status == "canceled"
        assert db.get(GenerationJob, jid).actual_cost == 0
        assert (
            resources.summary(db.get(ProductionRun, rid))["output_storage_bytes"][
                "reserved_or_unknown"
            ]
            == 0
        )
        jobs.execute(db, jid)
        assert not db.get(GenerationJob, jid).external_job_id
    assert account(studio) == (1000, 0)


def test_slow_image_parks_and_recovers_transient_poll_without_resubmit(studio, monkeypatch):
    from app.adapters.contracts import GenerationResult

    model = configure(studio)
    _, sessions, ids = non_eager(studio, monkeypatch)
    body = workbench.Create(
        request_key=uuid.uuid4(), provider=model["provider_name"], prompt_override="slow image"
    )
    calls = []
    original_submit, original_poll = MockProvider.submit, MockProvider.poll

    def submit(provider, req):
        calls.append("submit")
        return original_submit(provider, req)

    def poll(provider, handle):
        calls.append("poll")
        if calls.count("poll") == 1:
            return GenerationResult.in_progress("queued")
        if calls.count("poll") == 2:
            raise TimeoutError("temporary read timeout")
        return original_poll(provider, handle)

    monkeypatch.setattr(MockProvider, "submit", submit)
    monkeypatch.setattr(MockProvider, "poll", poll)
    with sessions() as db:
        job = workbench.create_job(db, project_context(db, ids), body)
        jid = job.id
        db.commit()
        jobs.execute(db, jid)
        assert db.get(EngineeringDelivery, jid).state == "awaiting_poll"
        for _ in range(9):
            jobs.execute(db, jid, receipt_only=True)
        assert calls == ["submit", "poll"]
        make_poll_due(db, jid)
        jobs.execute(db, jid, receipt_only=True)
        assert db.get(GenerationJob, jid).routing_state["poll_receipt"]["consecutive_errors"] == 1
        # A process can exit after terminal commit and before releasing its lease.
        monkeypatch.setattr(delivery, "release", lambda *_: None)
        make_poll_due(db, jid)
        jobs.execute(db, jid, receipt_only=True)
        assert db.get(EngineeringDelivery, jid).image_receipt is None
        assert db.get(GenerationJob, jid).status == "succeeded"
    assert calls == ["submit", "poll", "poll", "poll"]
    assert account(studio) == (875, 0)


def test_provider_429_waits_without_new_job_and_ignores_early_delivery(studio, monkeypatch):
    from app.modules.generation.model_routing import SubmissionRejected

    model = configure(studio)
    _, sessions, ids = non_eager(studio, monkeypatch)
    body = workbench.Create(
        request_key=uuid.uuid4(), provider=model["provider_name"], prompt_override="capacity test"
    )
    calls = []
    original = MockProvider.submit

    def submit(provider, request):
        calls.append(request.prompt)
        if len(calls) == 1:
            raise SubmissionRejected.for_status("rate limited", 429)
        return original(provider, request)

    monkeypatch.setattr(MockProvider, "submit", submit)
    with sessions() as db:
        job = workbench.create_job(db, project_context(db, ids), body)
        jid = job.id
        db.commit()
        jobs.execute(db, jid)
        assert db.get(GenerationJob, jid).routing_state["phase"] == "waiting_provider_capacity"
        assert db.get(GenerationJob, jid).status == "pending"
        jobs.execute(db, jid)
        assert len(calls) == 1 and account(studio) == (875, 125)
        job = db.get(GenerationJob, jid)
        job.routing_state = {**job.routing_state, "retry_at": 0}
        db.commit()
        jobs.execute(db, jid)
        assert db.get(GenerationJob, jid).status == "succeeded"
        assert db.scalars(select(CreditReservation)).one().settled_units == 125
    assert len(calls) == 2 and account(studio) == (875, 0)
