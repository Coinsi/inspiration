"""Independent canvas branches, bounded idle checks and accepted-receipt retries."""

# ruff: noqa: F811
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import event, func, select

from app.adapters.generation.mock import MockProvider
from app.core.errors import Conflict, Forbidden
from app.models.canvas import CanvasRun
from app.models.engineering import EngineeringDelivery
from app.models.generation import Generation, GenerationJob
from app.modules.canvas import schemas, service, worker
from app.modules.engineering import delivery
from app.modules.generation import jobs
from tests.test_canvas import node, setup, tick
from tests.test_generation_billing import account, configure
from tests.test_generation_receipt_recovery import make_poll_due, non_eager
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def independent(studio, count=4, *, provider="mock", downstream=False):
    client, _, ids = studio
    path, _ = setup(client, ids)
    nodes = [node(f"branch{i}", "generate", ids["shot"]) for i in range(count)]
    for item in nodes:
        item["data"]["generate"]["provider"] = provider
    edges = []
    if downstream:
        nodes.append(node("last", "generate", ids["shot"]))
        edges = [{"id": "join", "source": "branch0", "target": "last"}]
    document = {"nodes": nodes, "edges": edges}
    response = client.put(path, json={"revision": 1, "name": "Parallel", "document": document})
    assert response.status_code == 200, response.text
    request = {"revision": 2, "request_key": str(uuid.uuid4())}
    run = post_ok(client, path + "/runs", request)
    return path, request, uuid.UUID(run["id"])


def defer(studio, monkeypatch):
    non_eager(studio, monkeypatch)
    monkeypatch.setattr(delivery, "publish", lambda *_a, **_kw: None)


def test_slow_first_branch_does_not_block_independent_siblings(studio, monkeypatch):
    _, sessions, _ = studio
    defer(studio, monkeypatch)
    _, _, rid = independent(studio, count=4, downstream=True)
    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(lambda _: tick(sessions, str(rid), 3), range(3)))
    tick(sessions, str(rid), 5)
    with sessions() as db:
        run = db.get(CanvasRun, rid)
        assert run.status == "running"
        assert len(run.waiting_job_ids) == 4
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == 4
        assert run.steps["last"]["status"] == "waiting"
        assert not worker.candidates(db)
        active = [uuid.UUID(run.steps[f"branch{i}"]["job_id"]) for i in range(4)]
    for job_id in active[1:]:
        with sessions() as db:
            jobs.execute(db, job_id)
    with sessions() as db:
        assert worker.candidates(db) == [rid]
        statements = []

        @event.listens_for(db.connection(), "before_cursor_execute")
        def trace(_conn, _cursor, statement, *_):
            statements.append(statement)

        assert worker.advance(db, rid)
        assert len(statements) <= 5  # run, identity, outstanding jobs, outputs, single update
        assert sum("generation_job." in s for s in statements) == 1
    tick(sessions, str(rid))
    with sessions() as db:
        run = db.get(CanvasRun, rid)
        assert run.waiting_job_ids == active[:1]
        assert run.steps["last"]["status"] == "waiting"
        assert run.steps["branch1"]["status"] == "succeeded"
        jobs.execute(db, active[0])
    tick(sessions, str(rid), 2)
    with sessions() as db:
        run = db.get(CanvasRun, rid)
        assert run.steps["last"]["status"] == "running"
        jobs.execute(db, uuid.UUID(run.steps["last"]["job_id"]))
    tick(sessions, str(rid), 3)
    with sessions() as db:
        assert db.get(CanvasRun, rid).status == "succeeded"
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == 5


def test_idle_graphs_do_not_rewrite_steps_or_starve_following_batches(studio, monkeypatch):
    _, sessions, _ = studio
    defer(studio, monkeypatch)
    _, _, rid = independent(studio, count=1)
    tick(sessions, str(rid), 2)
    with sessions.begin() as db:
        parked = db.get(CanvasRun, rid)
        for i in range(128):
            db.add(CanvasRun(
                project_id=parked.project_id, canvas_id=parked.canvas_id, request_key=uuid.uuid4(),
                created_by=parked.created_by, revision=1, waiting_job_ids=parked.waiting_job_ids,
                snapshot=parked.snapshot, steps=parked.steps,
                next_inspection_at=parked.next_inspection_at,
                updated_at=datetime.now(UTC) - timedelta(minutes=i + 1),
            ))
        latest = CanvasRun(
            project_id=parked.project_id, canvas_id=parked.canvas_id, request_key=uuid.uuid4(),
            created_by=parked.created_by, revision=1, snapshot=parked.snapshot, steps={},
        )
        db.add(latest)
        db.flush()
        latest_id = latest.id
    with sessions() as db:
        statements = []

        @event.listens_for(db.connection(), "before_cursor_execute")
        def trace(_conn, _cursor, statement, *_):
            statements.append(statement)

        assert worker.candidates(db) == [latest_id]
        assert len(statements) == 1 and "canvas_run.snapshot" not in statements[0]
        assert "canvas_run.steps" not in statements[0]
        run = db.get(CanvasRun, rid)
        run.next_inspection_at = datetime.now(UTC) - timedelta(seconds=1)
        db.flush()
        assert rid in worker.candidates(db)


def test_unknown_submit_is_never_resent_and_only_owner_can_resume(studio, monkeypatch):
    client, sessions, ids = studio
    defer(studio, monkeypatch)
    path, request, rid = independent(studio, count=1)
    control = path + f"/runs/{rid}/control"
    tick(sessions, str(rid))
    post_ok(client, control, {"action": "pause"})
    with sessions() as db:
        run = db.get(CanvasRun, rid)
        other = SimpleNamespace(
            project=SimpleNamespace(id=run.project_id), user=SimpleNamespace(id=uuid.uuid4())
        )
        with pytest.raises(Conflict):
            service.start_run(db, other, run.canvas_id, schemas.StartRun(**request))
        with pytest.raises(Forbidden):
            service.control(db, other, run.canvas_id, rid, "resume")
    post_ok(client, control, {"action": "resume"})
    with sessions.begin() as db:
        job = db.scalar(select(GenerationJob))
        job.status = "failed"
        job.routing_state = {"phase": "submission_unknown"}
    tick(sessions, str(rid))
    assert client.post(control, json={"action": "retry"}).status_code == 409
    tick(sessions, str(rid), 3)
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == 1
        assert db.get(CanvasRun, rid).status == "failed"


def test_accepted_image_is_received_without_another_paid_submit(studio, monkeypatch):
    client, sessions, _ = studio
    model = configure(studio)
    defer(studio, monkeypatch)
    path, _, rid = independent(studio, count=1, provider=model["provider_name"])
    tick(sessions, str(rid))
    posted = []
    submit, poll = MockProvider.submit, MockProvider.poll

    def capture(self, request):
        handle = submit(self, request)
        posted.append(handle.external_job_id)
        return handle

    def offline(*_):
        raise TimeoutError

    monkeypatch.setattr(MockProvider, "submit", capture)
    monkeypatch.setattr(MockProvider, "poll", offline)
    with sessions() as db:
        jid = db.scalar(select(GenerationJob.id))
    for i in range(9):
        with sessions() as db:
            if i:
                make_poll_due(db, jid)
            jobs.execute(db, jid, receipt_only=i > 0)
    with sessions() as db:
        assert db.get(EngineeringDelivery, jid).last_error == "ReceiptPaused"
    tick(sessions, str(rid))
    assert account(studio) == (875, 125)
    post_ok(client, path + f"/runs/{rid}/control", {"action": "retry"})
    monkeypatch.setattr(MockProvider, "poll", poll)
    tick(sessions, str(rid))
    with sessions() as db:
        run = db.get(CanvasRun, rid)
        step = run.steps["branch0"]
        assert step["status"] == "running", run.error
        assert step["previous_jobs"] == [str(jid)]
        follow = uuid.UUID(step["job_id"])
        assert db.get(EngineeringDelivery, follow).state == "awaiting_poll"
        jobs.execute(db, follow, receipt_only=True)
        assert db.get(GenerationJob, follow).external_job_id == posted[0]
    tick(sessions, str(rid), 3)
    with sessions() as db:
        assert db.get(CanvasRun, rid).status == "succeeded"
        assert len(posted) == 1 and db.scalar(select(func.count()).select_from(Generation)) == 1
    assert account(studio) == (875, 0)
