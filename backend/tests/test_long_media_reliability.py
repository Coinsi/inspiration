# ruff: noqa: F811
import urllib.request
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import event, func, select

from app.adapters.generation.mock import MockProvider
from app.models.engineering import EngineeringDelivery, GenerationDispatchTurn
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.modules.engineering import delivery
from app.modules.generation import jobs
from app.modules.harness import resources, schemas, service
from app.modules.tools.invocation import invoke
from tests.test_generation_billing import account, configure
from tests.test_generation_receipt_recovery import make_poll_due, non_eager
from tests.test_harness_context import context as project_context
from tests.test_harness_media_tools import args, context, ctx, setup_run
from tests.test_media_workflow import studio  # noqa: F401


def test_lost_download(studio, monkeypatch):
    from app.models.billing import BillingSettings
    from tests.test_generation_reliability import (
        ROOT,
        add,
        admin,
        group,
        jobbody,
        js,
        ok,
        root,
        upstream,
        wallet,
    )

    client, sessions, ids = studio
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")
    admin(sessions, ids)
    with upstream(
        lambda *_: js({"created": 1, "data": [{"url": "https://fixture.invalid/first-result.png"}]})
    ) as (endpoint, calls):
        cid = ok(
            client.post(
                ROOT + "/model-channels",
                json={"name": "billed", "endpoint": endpoint, "token": "dummy"},
            )
        )["id"]
        p = add(
            client,
            ROOT,
            cid,
            model="gpt-image-1",
            protocol="litellm",
            sdk_provider="openai",
            price={"mode": "per_request", "amount": "1.25"},
        )
        m = group(client, ROOT, [p])
        with sessions() as db:
            db.add(BillingSettings(id=1, payment_required=True))
            wallet.change(db, ids["user"], "test_funding", uuid.uuid4(), available=1000)
            db.commit()
        non_eager(studio, monkeypatch)
        j = ok(client.post(root(ids) + "/workbench/generate", json=jobbody(m)))
        jid = uuid.UUID(j["id"])
        saves = []

        def download(*a, **k):
            with sessions() as db:
                raw = db.get(EngineeringDelivery, jid).image_receipt
                saves.append(bool(raw and "first-result" in str(raw)))
            raise TimeoutError("temporary file download timeout")

        monkeypatch.setattr(urllib.request, "urlopen", download)
        with sessions() as db:
            jobs.execute(db, jid)
        with sessions() as db:
            job = db.get(GenerationJob, jid)
            row = db.get(EngineeringDelivery, jid)
            assert len(calls) == 1 and saves == [True]
            assert job.status == "running" and row.image_receipt and row.state == "awaiting_poll"
            assert account(studio) == (875, 125)
            make_poll_due(db, jid)
        import io

        from app.modules.generation import media_engine

        monkeypatch.setattr(
            urllib.request, "urlopen", lambda *args, **kwargs: io.BytesIO(media_engine.mock_image())
        )
        with sessions() as db:
            jobs.execute(db, jid, receipt_only=True)
            jobs.execute(db, jid, receipt_only=True)
            assert db.get(GenerationJob, jid).status == "succeeded"
            assert db.get(EngineeringDelivery, jid).image_receipt is None
            assert db.scalar(select(func.count()).select_from(Generation)) == 1
            assert len(calls) == 1 and account(studio) == (875, 0)


def test_rejected_budget(studio, monkeypatch):
    from app.modules.generation.model_routing import SubmissionRejected

    m = configure(studio, amount="2")
    client, sessions, ids = non_eager(studio, monkeypatch)
    rid, tids = setup_run(sessions, ids, budget=2, task_count=2)

    def reject(*a):
        raise SubmissionRejected.for_status("bad request", 400)

    monkeypatch.setattr(MockProvider, "submit", reject)
    with sessions() as db:
        result = invoke(
            db,
            ctx(db, ids),
            context(rid, tids[0]),
            "media.generate",
            args(provider=m["provider_name"]),
            allow_charges=True,
        )
        jid = uuid.UUID(result.data["job_id"])
        jobs.execute(db, jid)
        job = db.get(GenerationJob, jid)
        task = db.get(ProductionTask, tids[0])
        task.status = "waiting_job"
        task.state = {"waiting_job_id": str(jid)}
        db.commit()
        from app.modules.harness.job_wait import poll_waiting

        run = db.get(ProductionRun, rid)
        poll_waiting(db, run)
        db.commit()
        assert job.actual_cost == 0 and account(studio) == (1000, 0)
        assert resources.summary(run)["output_storage_bytes"]["reserved_or_unknown"] == 0
        later = invoke(
            db,
            ctx(db, ids),
            context(rid, tids[1]),
            "media.generate",
            args(provider=m["provider_name"]),
            allow_charges=True,
        )
        assert later.status == "succeeded" and account(studio) == (800, 200)


def test_paid_edit_replay(studio, monkeypatch):
    import base64
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    from app.adapters.generation.gpt_image import GptImageProvider
    from app.models.billing import BillingSettings, CreditReservation
    from app.modules.billing import wallet
    from app.modules.generation import media_engine
    from tests.test_creative_models import group
    from tests.test_model_channels import add
    from tests.test_platform_models import ROOT, shared

    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    src = client.post(
        root + f"/media/shot/{ids['shot']}/upload",
        files={"file": ("p.png", media_engine.mock_image(), "image/png")},
    ).json()
    ch = shared(client, sessions, ids)
    p = add(
        client,
        ROOT,
        ch,
        model="gpt-image-1",
        protocol="gpt_image",
        max_reference_images=2,
        mask_editing=True,
        parameters={"size": ["640x360"]},
        price={"mode": "per_request", "amount": "1.25"},
    )
    m = group(client, ROOT, [p])
    with sessions() as db:
        db.add(BillingSettings(id=1, payment_required=True))
        wallet.change(db, ids["user"], "test_funding", uuid.uuid4(), available=1000)
        db.commit()
    calls = []

    def upstream(self, request):
        calls.append(1)
        return {"data": [{"b64_json": base64.b64encode(media_engine.mock_image()).decode()}]}

    monkeypatch.setattr(GptImageProvider, "_http", upstream)
    url = root + f"/generations/{src['id']}"

    def submit(barrier, path, body):
        barrier.wait(timeout=10)
        return client.post(path, json=body)

    for op, params in [
        ("character", {"mode": "expression", "preset": "happy"}),
        (
            "inpaint",
            {
                "prompt": "blue sleeve",
                "strokes": [{"radius": 0.08, "points": [[0.5, 0.4], [0.6, 0.4]]}],
            },
        ),
    ]:
        key = str(uuid.uuid4())
        body = {"provider": m["provider_name"], "request_key": key, **params}
        barrier = Barrier(2)

        with ThreadPoolExecutor(max_workers=2) as pool:
            pending = [pool.submit(submit, barrier, url + "/" + op, body) for _ in range(2)]
            results = [request.result(timeout=30) for request in pending]
        assert all(r.status_code == 200 for r in results)
        assert client.post(url + "/" + op, json=body).json()["status"] == "succeeded"
        assert results[0].json()["id"] == results[1].json()["id"]
        change = (
            {"notes": "another expression"}
            if op == "character"
            else {"strokes": [{"radius": 0.05, "points": [[0.3, 0.4]]}]}
        )
        assert client.post(url + "/" + op, json={**body, **change}).status_code == 409
    assert len(calls) == 2 and account(studio) == (750, 0)
    with sessions() as db:
        reservations = list(db.scalars(select(CreditReservation)))
        assert len(reservations) == 2 and all(r.status == "settled" for r in reservations)


def test_lost_local_publish(studio, monkeypatch):
    from app.modules.generation import media_engine
    from app.modules.generation.schemas import RefineIn

    client, sessions, ids = non_eager(studio, monkeypatch)
    root = f"/api/v1/projects/{ids['project']}"
    src = client.post(
        root + f"/media/shot/{ids['shot']}/upload",
        files={"file": ("p.png", media_engine.mock_image(), "image/png")},
    ).json()
    body = {"crop": [0, 0, 0.5, 1], "rotate": 90}
    with sessions() as db:
        jid = jobs.refine(db, project_context(db, ids), uuid.UUID(src["id"]), RefineIn(**body)).id
    # No publisher has run and the request session has been discarded.
    repeated = client.post(root + f"/generations/{src['id']}/refine", json=body)
    assert repeated.status_code == 200 and repeated.json()["id"] == str(jid)
    sent = []
    monkeypatch.setattr(delivery, "publish", lambda job: sent.append(job.id))
    assert delivery.pump() == 1 and sent == [jid]
    with sessions() as db:
        jobs.execute(db, jid)
        jobs.execute(db, jid)
        assert db.get(GenerationJob, jid).status == "succeeded"
        assert (
            db.scalar(select(func.count()).select_from(Generation).where(Generation.job_id == jid))
            == 1
        )


def test_starvation(studio, monkeypatch):
    from app.models.identity import User

    _, sessions, ids = non_eager(studio, monkeypatch)
    rid, tids = setup_run(sessions, ids, task_count=10)
    served = []
    monkeypatch.setattr(delivery, "publish", lambda j, **kw: served.append(str(j.id)))
    t = datetime.now(UTC)

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return t

    monkeypatch.setattr(delivery, "datetime", Clock)
    with sessions() as db:
        db.get(ProductionRun, rid).status = "paused"
        other = User(username="other", email="other@example.test", display_name="Other")
        db.add(other)
        db.flush()

        def queued(owner, snapshot):
            j = GenerationJob(
                project_id=ids["project"],
                created_by=owner,
                provider="fixture",
                target_id=ids["shot"],
                request_type="image",
                input_snapshot=snapshot,
            )
            db.add(j)
            db.flush()
            row = delivery.enqueue(db, j)
            row.next_attempt_at = t - timedelta(seconds=1)
            return j.id

        for tid in tids:
            queued(
                ids["user"],
                {
                    "harness_origin": {
                        "tool": "media.generate",
                        "run_id": str(rid),
                        "task_id": str(tid),
                        "request_key": str(uuid.uuid4()),
                    }
                },
            )
        runnable = queued(other.id, {})
        db.add(GenerationDispatchTurn(user_id=other.id, served_at=t - timedelta(minutes=10)))
        db.commit()
    counts = []
    for _ in range(5):
        counts.append(delivery.pump(limit=10))
        t += timedelta(seconds=5.1)
    with sessions() as db:
        assert counts == [1, 0, 0, 0, 0] and served == [str(runnable)]
        db.get(ProductionRun, rid).status = "running"
        db.commit()
    delivery.pump(limit=12)
    assert len(set(served)) == 11


@pytest.mark.parametrize("n", [1, 32])
def test_idle_scheduler(studio, n):
    client, sessions, ids = studio
    rid, tids = setup_run(sessions, ids, task_count=n)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        run.policy = schemas.Policy(budget_points=100, effects=["read", "generate"]).model_dump()
        from app.models.shot import Shot

        scene_id = db.get(Shot, uuid.UUID(ids["shot"])).scene_id
        for ordinal, tid in enumerate(tids, start=2):
            shot = Shot(
                project_id=ids["project"],
                scene_id=scene_id,
                code=f"PERF-{ordinal}",
                ordinal=ordinal,
                title="Waiting video",
            )
            db.add(shot)
            db.flush()
            j = GenerationJob(
                project_id=ids["project"],
                created_by=ids["user"],
                target_id=shot.id,
                provider="fixture",
                request_type="video",
                status="running",
            )
            db.add(j)
            db.flush()
            task = db.get(ProductionTask, tid)
            task.status = "waiting_job"
            task.state = {"waiting_job_id": str(j.id)}
            task.lease_token = task.lease_expires_at = None
        db.commit()

    def sweep():
        stats = []
        with sessions() as db:
            conn = db.connection()

            def query(c, cursor, statement, params, ctxt, many):
                stats.append(statement.strip().split()[0])

            event.listen(conn, "before_cursor_execute", query)
            try:
                ticket = service.claim(db, rid)
                db.commit()
            finally:
                event.remove(conn, "before_cursor_execute", query)
            assert ticket is None
        return stats

    sweep()
    values = [sweep() for _ in range(3)]
    assert all(len(statements) <= 8 for statements in values), values


@pytest.mark.parametrize("n", [1, 32])
def test_pump_batches_database_round_trips(studio, monkeypatch, n):
    _, sessions, ids = non_eager(studio, monkeypatch)
    with sessions() as db:
        engine = db.get_bind()
        for _ in range(n):
            job = GenerationJob(
                project_id=ids["project"],
                created_by=ids["user"],
                target_id=ids["shot"],
                provider="fixture",
                request_type="video",
            )
            db.add(job)
            db.flush()
            delivery.enqueue(db, job)
        db.commit()
    if n == 32:
        # Concurrent dispatchers can each claim a batch from the same user's backlog.
        with sessions() as first, sessions() as second:
            now = datetime.now(UTC)
            batch = delivery._ready_batch(first, now, 16)
            other = delivery._ready_batch(second, now, 16)
            assert len(batch) == len(other) == 16
            assert {row.job_id for row, _ in batch}.isdisjoint(row.job_id for row, _ in other)
    published, sql = [], []
    monkeypatch.setattr(delivery, "publish", lambda job: published.append(job.id))

    def trace(conn, cursor, statement, parameters, context, many):
        sql.append(statement.partition(" ")[0])

    event.listen(engine, "before_cursor_execute", trace)
    try:
        assert delivery.pump(limit=n) == n
    finally:
        event.remove(engine, "before_cursor_execute", trace)
    assert len(set(published)) == n
    assert sql.count("SELECT") == 1 and len(sql) <= 4, sql


def test_storage_reads(studio, monkeypatch):
    from app.modules.generation import media_engine
    from app.storage import cas
    from tests import test_harness_conversation as hc
    from tests.test_conversation_media_progress import persisted_job

    client, sessions, ids = studio
    with sessions() as db:
        conv = hc.conversation(db, ids)
        msg, run, _ = hc.start(
            db, ids, conv, mode="standard", media={"provider": "mock", "request_type": "image"}
        )
        task = service.tasks(db, run)[0]
        steps = []
        for index in range(12):
            job = persisted_job(db, ids, status="succeeded")
            blob = cas.put_bytes(
                db, media_engine.mock_image(index), "image/png", width=640, height=360
            )
            db.add(
                Generation(
                    project_id=job.project_id,
                    job_id=job.id,
                    target_type="shot",
                    target_id=job.target_id,
                    provider="mock",
                    output_type="image",
                    output_blob_hash=blob.hash,
                )
            )
            steps.append(
                {
                    "receipt": {
                        "tool": "media.generate",
                        "status": "succeeded",
                        "data": {"job_id": str(job.id)},
                    }
                }
            )
        task.state = {"steps": steps}
        task.status = "running"
        run.status = "running"
        msg.status = "running"
        path = f"/api/v1/projects/{ids['project']}/conversations/{conv.id}"
        db.commit()
    reads = []
    open_range = cas.open_range

    def tracked(blob, start=0, length=None):
        reads.append((blob.hash, start, length))
        return open_range(blob, start, length)

    monkeypatch.setattr(cas, "open_range", tracked)
    for _ in range(3):
        reads.clear()
        r = client.get(path)
        assert r.status_code == 200, r.text
        m = r.json()["messages"][-1]
        assert len(m["context"]["outputs"]) == 12 and reads == []


@pytest.mark.parametrize("count", [1, 12])
def test_paid_workbench_history_queries_once_per_table(studio, count):
    from app.models.billing import CreditAccount, CreditReservation
    from app.models.creation import Creation
    from app.modules.generation import workbench

    _, sessions, ids = studio
    with sessions() as db:
        db.add(CreditAccount(user_id=ids["user"]))
        for index in range(count):
            creation = Creation(
                project_id=ids["project"],
                created_by=ids["user"],
                request_key=uuid.uuid4(),
                title=f"Clip {index}",
                request={},
            )
            db.add(creation)
            db.flush()
            jid = uuid.uuid4()
            job = GenerationJob(
                id=jid,
                project_id=ids["project"],
                created_by=ids["user"],
                target_id=creation.id,
                target_type="creation",
                provider="fixture",
                request_type="video",
                input_snapshot={"billing": {"reservation_job_id": str(jid)}},
            )
            db.add(job)
            db.flush()
            db.add(CreditReservation(job_id=jid, user_id=ids["user"], units=125, status="reserved"))
        db.commit()
    with sessions() as db:
        ctx = project_context(db, ids)
        conn = db.connection()
        sql = []

        def trace(conn, cursor, statement, parameters, context, many):
            sql.append(statement.partition(" ")[0])

        event.listen(conn, "before_cursor_execute", trace)
        try:
            history = workbench.history(ctx=ctx, db=db, offset=0)
        finally:
            event.remove(conn, "before_cursor_execute", trace)
        assert sql == ["SELECT"] * 4
        assert len(history) == count
        for row in history:
            (job,) = row["jobs"]
            assert job.target_id == row["id"] and job.credit_reservation.status == "reserved"


def test_project_and_member_quota_share_one_cost_scan(studio):
    from app.core.errors import QuotaExceeded
    from app.models.generation import Quota

    _, sessions, ids = studio
    with sessions() as db:
        db.add_all(
            [
                Quota(project_id=ids["project"], scope="project", limit_cost=12),
                Quota(project_id=ids["project"], scope="user", user_id=ids["user"], limit_cost=4),
            ]
        )
        for owner, estimate in [(None, 7), (ids["user"], 3)]:
            db.add(
                GenerationJob(
                    project_id=ids["project"],
                    created_by=owner,
                    target_id=ids["shot"],
                    provider="mock",
                    request_type="image",
                    estimated_cost=estimate,
                )
            )
        db.commit()
        sql = []
        conn = db.connection()

        def trace(conn, cursor, statement, params, context, many):
            sql.append(statement)

        event.listen(conn, "before_cursor_execute", trace)
        try:
            jobs.reserve_check(db, ids["project"], 1, user_id=ids["user"])
        finally:
            event.remove(conn, "before_cursor_execute", trace)
        assert len(sql) == 3 and sum("sum(" in q for q in sql) == 1
        with pytest.raises(QuotaExceeded) as member:
            jobs.reserve_check(db, ids["project"], 2, user_id=ids["user"])
        assert "成员" in str(member.value)
        with pytest.raises(QuotaExceeded) as project:
            jobs.reserve_check(db, ids["project"], 3, user_id=ids["user"])
        assert "项目" in str(project.value)


def test_fresh_backlog_does_not_join_each_candidate_to_every_job(studio):
    from sqlalchemy import insert

    _, sessions, ids = studio
    job_ids = [uuid.uuid4() for _ in range(2048)]
    with sessions() as db:
        now = datetime.now(UTC)
        db.execute(
            insert(GenerationJob),
            [
                {
                    "id": jid,
                    "project_id": ids["project"],
                    "created_by": ids["user"],
                    "target_id": ids["shot"],
                    "provider": "fixture",
                    "request_type": "video",
                }
                for jid in job_ids
            ],
        )
        db.execute(
            insert(EngineeringDelivery),
            [{"job_id": jid, "next_attempt_at": now} for jid in job_ids],
        )
        conn = db.connection()
        captured = []

        def capture(conn, cursor, statement, parameters, context, many):
            captured.append((statement, parameters))

        event.listen(conn, "before_cursor_execute", capture)
        try:
            assert len(delivery._ready_batch(db, now, 16)) == 16
        finally:
            event.remove(conn, "before_cursor_execute", capture)
        ((statement, params),) = captured
        plan = conn.exec_driver_sql(
            "EXPLAIN (ANALYZE, FORMAT JSON) " + statement, params
        ).scalar_one()[0]["Plan"]

        def rejected_pairs(node):
            removed = node.get("Rows Removed by Join Filter", 0) * node.get("Actual Loops", 0)
            return removed + sum(rejected_pairs(child) for child in node.get("Plans", []))

        assert rejected_pairs(plan) < 16 * len(job_ids)


@pytest.mark.parametrize("recover", [True, False])
def test_extended_network_outage_only_reads_the_original_receipt(studio, monkeypatch, recover):
    from app.modules.conversation.media_progress import project
    from app.modules.generation import receipt_retry

    model = configure(studio)
    _, sessions, ids = non_eager(studio, monkeypatch)
    rid, tasks = setup_run(sessions, ids)
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        run.context = {**run.context, "profile": "extended"}
    with sessions() as db:
        result = invoke(
            db, ctx(db, ids), context(rid, tasks[0]), "media.generate",
            args(provider=model["provider_name"]), allow_charges=True,
        )
        assert result.status == "succeeded"
        jid = uuid.UUID(result.data["job_id"])
        job = db.get(GenerationJob, jid)
        assert job.input_snapshot["harness_origin"]["extended_reads"] is True

    original_submit, original_poll = MockProvider.submit, MockProvider.poll
    handles, reads = [], []

    def submit(provider, req):
        handle = original_submit(provider, req)
        handles.append(handle.external_job_id)
        return handle

    def interrupted(provider, handle):
        reads.append(handle.external_job_id)
        raise TimeoutError("private network details")

    monkeypatch.setattr(MockProvider, "submit", submit)
    monkeypatch.setattr(MockProvider, "poll", interrupted)
    # Simulate worker replacement by opening a new session on every delivery.
    for index in range(11):
        with sessions() as db:
            if index:
                make_poll_due(db, jid)
            jobs.execute(db, jid, receipt_only=index > 0)
            job = db.get(GenerationJob, jid)
            row = db.get(EngineeringDelivery, jid)
            assert row.state == "awaiting_poll" and not row.lease_token
            assert job.status == "running" and job.external_job_id == handles[0]
            assert "private network details" not in str(job.routing_state)
            assert project("image", job=job)["stage"] == "retrying_read"
            if index >= 8:
                assert row.poll_not_before > datetime.now(UTC) + timedelta(minutes=14)
    assert account(studio) == (875, 125)
    if recover:
        monkeypatch.setattr(MockProvider, "poll", original_poll)
    else:
        with sessions.begin() as db:
            job = db.get(GenerationJob, jid)
            receipt = {**job.routing_state["poll_receipt"]}
            receipt["poll_error_since"] -= receipt_retry.EXTENDED_WINDOW
            job.routing_state = {**job.routing_state, "poll_receipt": receipt}
    with sessions() as db:
        make_poll_due(db, jid)
        jobs.execute(db, jid, receipt_only=True)
        job = db.get(GenerationJob, jid)
        assert len(handles) == 1 and set(reads) == set(handles)
        assert job.external_job_id == handles[0]
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == 1
        assert db.scalar(select(func.count()).select_from(Generation)) == int(recover)
        if recover:
            assert job.status == "succeeded" and account(studio) == (875, 0)
        else:
            assert job.status == "failed" and job.routing_state["manual_receipt"]
            assert account(studio) == (875, 125)


def test_long_read_backoff_is_bounded_and_only_transient_reads_qualify():
    import ssl

    import httpx

    from app.adapters.generation import read_errors
    from app.modules.generation import receipt_retry

    for status in [408, 429, 500, 502, 503, 504]:
        assert receipt_retry.is_temporary(read_errors.http_error("GET", status, "down"))
        assert not receipt_retry.is_temporary(read_errors.http_error("POST", status, "down"))
    for status in [400, 401, 403, 404, 422]:
        assert not receipt_retry.is_temporary(read_errors.http_error("GET", status, "denied"))
    for exc in [httpx.ReadTimeout("slow"), httpx.RemoteProtocolError("down")]:
        assert receipt_retry.is_temporary(read_errors.connection_error("GET", exc, "down"))
        assert not receipt_retry.is_temporary(read_errors.connection_error("POST", exc, "down"))
    tls = httpx.ConnectError("invalid")
    tls.__cause__ = ssl.SSLCertVerificationError()
    assert not receipt_retry.is_temporary(read_errors.connection_error("GET", tls, "invalid"))
    receipts = {"download_errors": 8, "download_error_since": 0, "poll_error_since": 3}
    def schedule(*, extended=True, temporary=True, now=1):
        return receipt_retry.next_read(
            uuid.uuid4(), receipts, download=True, temporary=temporary, extended=extended, now=now
        )
    assert not schedule(extended=False) and not schedule(temporary=False)
    assert not schedule(now=receipt_retry.EXTENDED_WINDOW)
    retry, delay = schedule(now=receipt_retry.EXTENDED_WINDOW - 3)
    assert delay == 3 and retry["download_errors"] == 9
    assert receipt_retry.resumed(retry) == {"consecutive_errors": 0, "download_errors": 0}
