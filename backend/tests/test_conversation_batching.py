"""Read-only, bounded PostgreSQL conversation projections with persisted mock media."""

# ruff: noqa: F811

import json
import uuid
from contextlib import contextmanager

import pytest
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy import event, select

from app.core.errors import AppError, Conflict, NotFound
from app.models.attachment import Attachment
from app.models.conversation import ConversationMessage
from app.models.harness import ProductionRun, ProductionTask
from app.models.work import CreativeWork
from app.modules.attachments import service as attachments
from app.modules.conversation import live, production, schemas, service
from app.modules.generation import references
from tests.test_conversation_media_progress import attach_job, persisted_job, saved_output
from tests.test_harness_context import context
from tests.test_harness_conversation import conversation, start
from tests.test_media_workflow import studio  # noqa: F401


@contextmanager
def sql(db):
    statements = []

    def capture(conn, cursor, statement, *args):
        statements.append(statement)

    engine = db.get_bind()
    event.listen(engine, "before_cursor_execute", capture)
    try:
        yield statements
    finally:
        event.remove(engine, "before_cursor_execute", capture)


def message(cid, ordinal, **fields):
    return ConversationMessage(
        conversation_id=cid, ordinal=ordinal, request_key=uuid.uuid4(), **fields
    )


def add_pair(db, ids, c, ordinal):
    job = persisted_job(db, ids, status="succeeded")
    output = saved_output(db, ids, job)
    run = ProductionRun(
        project_id=c.project_id,
        created_by=c.created_by,
        request_key=uuid.uuid4(),
        conversation_id=c.id,
        goal="mock",
        status="succeeded",
    )
    db.add(run)
    db.flush()
    task = ProductionTask(run_id=run.id, key="main", goal="test")
    attach_job(task, job)
    task.status = "succeeded"
    legacy = message(
        c.id,
        ordinal,
        role="assistant",
        execution_kind="generation",
        execution_id=job.id,
        status="running",
    )
    current = message(
        c.id,
        ordinal + 1,
        role="assistant",
        execution_kind="production",
        execution_id=run.id,
        status="running",
    )
    db.add_all([legacy, current, task])
    db.flush()
    return output, run


def test_read_cost_depends_on_page_not_runs_and_does_not_overwrite_workers(studio):
    _, sessions, ids = studio
    with sessions() as db:
        c = conversation(db, ids)
        db.add(message(c.id, 1, role="user", content="initial"))
        first, run = add_pair(db, ids, c, 2)
        expected = [str(first.id)]
        ctx = context(db, ids)
        with sql(db) as single:
            service.detail(db, ctx, c.id)
        for ordinal in range(4, 34, 2):
            output, _ = add_pair(db, ids, c, ordinal)
            expected.append(str(output.id))
        with sql(db) as multiple:
            data = service.detail(db, ctx, c.id)
        assert len(single) == len(multiple) <= 12
        assert all(stmt.startswith("SELECT") for stmt in multiple)
        assert not db.dirty
        replies = data["messages"][1:]
        assert all(m["status"] == "completed" for m in replies)
        assert [[item["id"] for item in m["context"]["outputs"]] for m in replies] == [
            [ident] for ident in expected for _ in range(2)
        ]

        with sql(db) as older:
            page = service.detail(db, ctx, c.id, before=2)
        assert len(older) == 2
        assert [m["ordinal"] for m in page["messages"]] == [1]

        # A terminal run can keep a stale projected status after a worker restart.
        work = CreativeWork(project_id=c.project_id, created_by=c.created_by, title="project")
        db.add(work)
        run.status = "running"
        db.flush()
        change = schemas.Update(work_id=work.id)
        with pytest.raises(Conflict):
            service.update(db, ctx, c.id, change)
        run.status = "failed"
        db.flush()
        assert service.update(db, ctx, c.id, change)["work_id"] == work.id


def test_batch_history_and_reference_window_keep_order_and_ownership(studio):
    _, sessions, ids = studio
    with sessions() as db:
        c = conversation(db, ids)
        ctx = context(db, ids)
        outputs = [add_pair(db, ids, c, n)[0] for n in range(1, 26, 2)]
        refs = [{"generation_id": o.id} for o in outputs]
        with sql(db) as reads:
            result = references.resolve_many(db, c.project_id, refs)
        assert len(reads) == 3
        assert [item["id"] for item in result] == [o.id for o in outputs]

        missing = str(uuid.uuid4())
        history = {
            "messages": [
                {
                    "media_outputs": [
                        *[{"id": str(o.id), "blob_hash": o.output_blob_hash} for o in outputs],
                        {"id": missing},
                    ]
                }
            ]
        }
        resolved, omitted = production._history_references(db, ctx, history)
        assert [r["id"] for r in resolved] == [str(o.id) for o in reversed(outputs[1:])]
        assert omitted == [
            {"id": missing, "reason": "historical_media_unavailable"},
            {"id": str(outputs[0].id), "reason": "history_reference_window"},
        ]
        private = [
            Attachment(
                project_id=c.project_id,
                created_by=c.created_by,
                request_key=uuid.uuid4(),
                title="image",
                filename="image.png",
                fingerprint="test",
                kind="image",
                size_bytes=100,
                status="ready",
                blob_hash=outputs[0].output_blob_hash,
            )
            for _ in range(7)
        ]
        user_message = message(c.id, 100, role="user", content="attach")
        db.add_all([*private, user_message])
        db.flush()
        ordered = [a.id for a in reversed(private)]
        with sql(db) as bound:
            results = attachments.bind(db, ctx, ordered, c.id, user_message.id, limit=len(ordered))
        assert len([stmt for stmt in bound if stmt.startswith("SELECT")]) <= 3
        assert [str(item["id"]) for item in results] == list(map(str, ordered))
        with pytest.raises(NotFound):
            references.resolve_many(
                db, c.project_id, [*refs, {"attachment_id": private[0].id}], user_id=uuid.uuid4()
            )


def test_unchanged_live_snapshots_skip_projection_but_reauthorize(studio, monkeypatch):
    client, sessions, ids = studio
    monkeypatch.setattr(live, "SessionLocal", sessions)
    with sessions() as db:
        c = conversation(db, ids)
        cid, pid = c.id, c.project_id
        reply = message(cid, 1, role="assistant", content="first", status="running")
        db.add(reply)
        db.commit()
        credentials = HTTPAuthorizationCredentials(
            scheme="Bearer", credentials=client.headers["Authorization"].split(" ", 1)[1]
        )
        state = live.StreamState()
        assert live.snapshot(credentials, pid, cid, state)
        assert state.interval == 0.5
        state.refresh_at = float("inf")
        with sql(db) as idle:
            assert live.snapshot(credentials, pid, cid, state) is None
        assert len(idle) == 1
        assert not any("conversation_message.content" in stmt for stmt in idle)
        with pytest.raises(AppError):
            live.snapshot(credentials, ids["other"], cid, state)
        reply.content, reply.status = "worker result", "succeeded"
        db.commit()
        current = json.loads(live.snapshot(credentials, pid, cid, state))
        assert current["messages"][0]["content"] == "worker result"
        assert state.interval == 2.0
        state.refresh_at = 0
        assert live.snapshot(credentials, pid, cid, state)


def test_other_user_replay_key_never_forks_or_blocks_an_active_turn(studio):
    _, sessions, ids = studio
    with sessions() as db:
        c = conversation(db, ids)
        _, run, _ = start(db, ids, c)
        key = uuid.uuid4()
        db.add(
            ProductionRun(
                project_id=c.project_id,
                created_by=uuid.uuid4(),
                request_key=uuid.uuid5(c.id, str(key)),
                goal="unrelated",
            )
        )
        db.flush()
        reply, resumed, _ = start(db, ids, c, ordinal=4, request_key=key, content="continue")
        assert resumed.id == run.id
        assert reply.context["guidance_id"]


def test_timeline_links_do_not_load_snapshots_per_work(studio):
    from app.models.engineering import EngineeringChange, EngineeringCommit
    from app.modules.conversation import works
    from tests.test_engineering_timeline import prepared

    _, sessions, ids, _, tid, _ = prepared(studio)
    with sessions() as db:
        ctx = context(db, ids)
        rows = [
            CreativeWork(project_id=ctx.project.id, created_by=ctx.user.id, title=f"work-{n}")
            for n in range(24)
        ]
        db.add_all(rows)
        db.flush()
        db.add(
            EngineeringCommit(
                work_id=rows[0].id,
                revision=1,
                parent_revision=0,
                snapshot={"timeline_captures": {str(tid): {"content": "history"}}},
                created_by=ctx.user.id,
            )
        )
        db.add(
            EngineeringChange(
                work_id=rows[1].id,
                created_by=ctx.user.id,
                request_key=uuid.uuid4(),
                fingerprint="test",
                base_revision=0,
                snapshot={},
                timeline_update={"timeline_id": str(tid)},
            )
        )
        db.flush()
        timeline_id = uuid.UUID(str(tid))
        with sql(db) as reads:
            linked = works.linked_works(timeline_id, ctx, db)
        assert len(reads) <= 2
        assert {work.id for work in linked} == {rows[0].id, rows[1].id}
        for work in rows[:2]:
            with sql(db) as reads:
                assert works.timeline_ids(db, work.id) == {timeline_id}
            assert len(reads) == 1


def test_opted_in_stream_reads_one_changed_row_and_recovers_full_page(studio, monkeypatch):
    client, sessions, ids = studio
    monkeypatch.setattr(live, "SessionLocal", sessions)
    credentials = HTTPAuthorizationCredentials(
        scheme="Bearer", credentials=client.headers["Authorization"].split(" ", 1)[1]
    )
    state = live.StreamState(updates=True)
    with sessions() as db:
        c = conversation(db, ids)
        cid, pid = c.id, c.project_id
        for ordinal in range(1, 101):
            db.add(message(cid, ordinal, role="user", content="history " * 1000))
        reply = message(cid, 101, role="assistant", content="first", status="running")
        db.add(reply)
        db.commit()
        full = live.snapshot(credentials, pid, cid, state)
        first = json.loads(full)
        assert state.event == "snapshot"
        assert len(first["messages"]) == 100 and first["has_older"]
        assert len(state.messages) == 100 and "history " not in repr(state)
        assert state.interval == 0.5
        with pytest.raises(AppError):
            live.snapshot(credentials, ids["other"], cid, state)
        state.refresh_at = float("inf")
        counted = []
        project = service._project_rows

        def count(db, conversation, rows, **kwargs):
            rows = list(rows)
            counted.append(len(rows))
            return project(db, conversation, rows, **kwargs)

        monkeypatch.setattr(service, "_project_rows", count)
        assert live.snapshot(credentials, pid, cid, state) is None
        assert not counted
        reply.content = "second"
        db.commit()
        delta = live.snapshot(credentials, pid, cid, state)
        changes = json.loads(delta)
        assert state.event == "changes" and changes["tail_id"] == str(reply.id)
        assert [m["content"] for m in changes["messages"]] == ["second"]
        assert counted == [1]
        assert len(delta) * 100 < len(full)
        print("SSE payload bytes for one changed message", len(full.encode()), len(delta.encode()))
        state.refresh_at = 0
        assert live.snapshot(credentials, pid, cid, state) is None
        assert counted == [1, 1]
        # A new send changes the page boundaries and must replace the entire snapshot.
        db.add(message(cid, 102, role="user", content="next"))
        db.commit()
        shifted = json.loads(live.snapshot(credentials, pid, cid, state))
        assert state.event == "snapshot" and counted[-1] == 100
        assert shifted["messages"][0]["ordinal"] == 3
        assert shifted["messages"][-1]["ordinal"] == 102
        # The earlier reply is still allowed to finish while the user is typing.
        reply.content, reply.status = "done", "completed"
        db.commit()
        delta = json.loads(live.snapshot(credentials, pid, cid, state))
        assert state.event == "changes" and counted[-1] == 1
        assert delta["messages"][0]["ordinal"] == 101
        assert delta["tail_id"] == shifted["messages"][-1]["id"]
        assert state.interval == 2
        state.refresh_at = 0
        with sql(db) as idle:
            assert live.snapshot(credentials, pid, cid, state) is None
        assert not any("conversation_message.content" in query for query in idle)
        reconnected = live.StreamState(updates=True)
        value = json.loads(live.snapshot(credentials, pid, cid, reconnected))
        assert reconnected.event == "snapshot" and len(value["messages"]) == 100
        assert value["messages"][-2]["content"] == "done"


def test_stream_projects_unpublished_provider_change_without_a_stale_write(studio, monkeypatch):
    client, sessions, ids = studio
    monkeypatch.setattr(live, "SessionLocal", sessions)
    credentials = HTTPAuthorizationCredentials(
        scheme="Bearer", credentials=client.headers["Authorization"].split(" ", 1)[1]
    )
    state = live.StreamState(updates=True)
    with sessions() as db:
        c = conversation(db, ids)
        cid, pid = c.id, c.project_id
        reply, run, _ = start(
            db, ids, c, mode="standard", media={"provider": "mock", "request_type": "image"}
        )
        job = persisted_job(db, ids)
        task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == run.id))
        attach_job(task, job)
        run.status = "running"
        db.commit()
        original = reply.updated_at
        data = json.loads(live.snapshot(credentials, pid, cid, state))
        assert data["messages"][-1]["context"]["media_progress"]["phase"] == "generating"
        job.routing_state = {"phase": "generated"}
        db.commit()
        state.refresh_at = 0
        data = json.loads(live.snapshot(credentials, pid, cid, state))
        assert state.event == "changes"
        assert data["messages"][-1]["context"]["media_progress"]["phase"] == "materializing"
        assert reply.updated_at == original


def test_idle_stream_avoids_rereading_the_entire_waiting_graph(studio, monkeypatch):
    import time

    client, sessions, ids = studio
    monkeypatch.setattr(live, "SessionLocal", sessions)
    credentials = HTTPAuthorizationCredentials(
        scheme="Bearer", credentials=client.headers["Authorization"].split(" ", 1)[1]
    )
    state = live.StreamState(updates=True)
    with sessions() as db:
        c = conversation(db, ids)
        cid, pid = c.id, c.project_id
        reply, run, _ = start(
            db, ids, c, mode="standard", media={"provider": "mock", "request_type": "image"}
        )
        tasks = [db.scalar(select(ProductionTask).where(ProductionTask.run_id == run.id))]
        tasks.extend(ProductionTask(run_id=run.id, key=f"k{i}", goal="frame") for i in range(63))
        db.add_all(tasks)
        jobs = []
        for task in tasks:
            job = persisted_job(db, ids)
            attach_job(task, job)
            task.state = {**task.state, "private_note": "keep-off-the-wire" * 2000}
            jobs.append(job)
        run.status = "running"
        db.commit()
        original = reply.updated_at

        def tick():
            state.refresh_at = 0
            return live.snapshot(credentials, pid, cid, state)

        first = json.loads(tick())["messages"][-1]
        assert first["context"]["media_progress"]["batch"]["total"] == 64
        assert tick() is None
        started = time.perf_counter()
        with sql(db) as idle:
            intervals = []
            for _ in range(10):
                assert tick() is None
                intervals.append(state.interval)
        assert intervals == [1, 2] + [4] * 8
        print("64 idle receipts, ten SSE projection intervals", len(idle), "SQL",
              round(time.perf_counter() - started, 3), "seconds")
        with pytest.raises(AppError):
            live.snapshot(credentials, ids["other"], cid, state)
        assert "keep-off-the-wire" not in repr(state) and "must-not-be-projected" not in repr(state)
        # Do not rely on the displayed eight items or a message timestamp change.
        assert state.interval == 4.0
        jobs[-1].routing_state = {
            "phase": "accepted", "poll_receipt": {"provider_status": "queued"},
        }
        db.commit()
        delta, = json.loads(tick())["messages"]
        progress = delta["context"]["media_progress"]
        assert state.event == "changes" and progress["batch"]["counts"]["queued"] == 1
        assert state.interval == 0.5
        assert reply.updated_at == original
        assert tick() is None
        run.status = "paused"
        db.commit()
        assert json.loads(tick())["messages"][-1]["status"] == "paused"
        assert len(idle) == 10
        assert not any(
            "conversation_message.content" in q or "production_task.state" in q for q in idle
        )


def test_live_wait_reconciles_unstamped_changes_and_late_output(studio, monkeypatch):
    from sqlalchemy import update

    from app.models.generation import GenerationJob

    client, sessions, ids = studio
    monkeypatch.setattr(live, "SessionLocal", sessions)
    credentials = HTTPAuthorizationCredentials(
        scheme="Bearer", credentials=client.headers["Authorization"].split(" ", 1)[1]
    )
    state = live.StreamState(updates=True)
    with sessions() as db:
        c = conversation(db, ids)
        cid, pid = c.id, c.project_id
        _, run, _ = start(
            db, ids, c, mode="standard", media={"provider": "mock", "request_type": "image"}
        )
        job = persisted_job(db, ids)
        task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == run.id))
        attach_job(task, job)
        run.status = "running"
        db.commit()

        def tick():
            state.refresh_at = 0
            data = live.snapshot(credentials, pid, cid, state)
            return json.loads(data)["messages"][-1]["context"] if data else None

        assert tick()["media_progress"]["stage"] == "generating"
        assert tick() is None
        deadline = state.resync_at
        # Simulate a legacy writer explicitly preserving the modification timestamp.
        db.execute(
            update(GenerationJob).where(GenerationJob.id == job.id).values(
                routing_state={"phase": "generated"}, updated_at=GenerationJob.updated_at,
            )
        )
        db.commit()
        assert tick() is None and state.resync_at == deadline
        state.resync_at = 0
        assert tick()["media_progress"]["stage"] == "materializing"
        job.status = "succeeded"
        db.commit()
        tick()
        assert not state.watches
        assert tick() is None
        # Only the related generation appears. No job, task or message write.
        generation = saved_output(db, ids, job)
        db.commit()
        output, = tick()["outputs"]
        assert output["id"] == str(generation.id)
        assert not state.watches


def test_hidden_tab_activity_is_one_bounded_read_without_transcripts(studio):
    from app.models.identity import User

    client, sessions, ids = studio
    with sessions.begin() as db:
        ctx = context(db, ids)
        chats = [conversation(db, ids) for _ in range(32)]
        keys = [chat.id for chat in chats]
        other = User(username="neighbor", email="neighbor@example.com", display_name="Other")
        db.add(other)
        db.flush()
        chats[1].created_by = other.id
        chats[2].project_id = ids["other"]
        for index, chat in enumerate(chats):
            job = persisted_job(db, ids, status="succeeded" if index == 3 else "running")
            if index == 4:
                job.created_by = other.id
            if index == 5:
                job.project_id = ids["other"]
            db.add(message(
                chat.id, 2, role="assistant", status="running", execution_kind="generation",
                execution_id=job.id, content="private" * 8192, context={"secret": "x" * 32000},
            ))
            db.add_all(
                message(chat.id, i, role="assistant", status="completed", content="old")
                for i in range(3, 103)
            )
        db.flush()
        with sql(db) as statements:
            rows = service.tab_activity(db, ctx, [*keys, keys[0]])
        assert len(rows) == 27
        assert {r["id"] for r in rows} == {keys[0], *keys[6:]}
        assert {r["status"] for r in rows} == {"busy"}
        assert len(statements) == 1
        for field in ("content", "progress", "context", "input_snapshot", "routing_state"):
            assert "." + field not in statements[0]

        with sql(db) as statements:
            page = service.conversation_page(db, ctx, archived=False, offset=0, q="")
        assert len(statements) == 1 and len(page) == 30
        assert {r["id"] for r in page} == set(keys) - {keys[1], keys[2]}
        assert {r["id"] for r in page if r.get("activity") == "busy"} == {keys[0], *keys[6:]}
        for field in ("content", "progress", "context", "input_snapshot", "routing_state"):
            assert "." + field not in statements[0]

    url = f"/api/v1/projects/{ids['project']}/conversations/activity"
    restored = client.get(url.removesuffix("/activity"))
    assert restored.status_code == 200
    assert sum(r.get("activity") == "busy" for r in restored.json()) == 27
    result = client.get(url, params={"ids": [str(cid) for cid in keys]})
    assert result.status_code == 200
    assert len(result.json()) == 27
    assert len(result.content) < 2048 and "private" not in result.text
    assert client.get(url, params={"ids": [str(keys[0])] * 33}).status_code == 422
    assert client.get(url).status_code == 422


def test_hidden_tab_tracks_real_run_and_ignores_stale_or_mislinked_messages(studio):
    _, sessions, ids = studio
    with sessions.begin() as db:
        ctx = context(db, ids)
        first, second = conversation(db, ids), conversation(db, ids)
        run = ProductionRun(
            conversation_id=first.id, created_by=ids["user"], project_id=first.project_id,
            goal="private", request_key=uuid.uuid4(), status="needs_plan_approval",
        )
        db.add(run)
        db.flush()
        for chat in (first, second):
            db.add(message(
                chat.id, 1, role="assistant", status="running",
                execution_kind="production", execution_id=run.id,
            ))
        db.add(message(second.id, 2, role="user", status="running"))
        db.flush()
        for state, public in (
            ("needs_plan_approval", "needs_review"), ("running", "busy"),
            ("paused", "paused"), ("needs_attention", "needs_review"),
            ("succeeded", None), ("canceled", None), ("failed", None),
        ):
            run.status = state
            db.flush()
            expected = [{"id": first.id, "status": public}] if public else []
            assert service.tab_activity(db, ctx, [first.id, second.id]) == expected
            page = service.conversation_page(db, ctx, archived=False, offset=0, q="")
            assert {row["id"]: row.get("activity") for row in page} == {
                first.id: public, second.id: None,
            }


def test_mixed_live_receipts_follow_target_blob_and_permissions_with_one_probe(studio, monkeypatch):
    """A batch can sit for days after its first successful receipt."""
    import time

    from app.core.errors import Forbidden
    from app.models.identity import Membership
    from app.models.shot import Shot
    from app.models.storage import Blob

    client, sessions, ids = studio
    monkeypatch.setattr(live, "SessionLocal", sessions)
    credentials = HTTPAuthorizationCredentials(
        scheme="Bearer", credentials=client.headers["Authorization"].split(" ", 1)[1]
    )
    state = live.StreamState(updates=True)
    with sessions() as db:
        c = conversation(db, ids)
        cid, pid = c.id, c.project_id
        reply, run, _ = start(
            db, ids, c, mode="standard", media={"provider": "mock", "request_type": "image"}
        )
        tasks = [db.scalar(select(ProductionTask).where(ProductionTask.run_id == run.id))]
        tasks.extend(
            ProductionTask(run_id=run.id, key=f"mixed{i}", goal="frame") for i in range(63)
        )
        db.add_all(tasks)
        jobs, outputs = [], []
        for i, task in enumerate(tasks):
            job = persisted_job(db, ids, status="succeeded" if i < 8 else "running")
            attach_job(task, job)
            if i < 8:
                outputs.append(saved_output(db, ids, job))
                task.status = "succeeded"
                task.state = {}
            jobs.append(job)
        run.status = "running"
        db.commit()
        original = reply.updated_at

        def tick():
            state.refresh_at = 0
            data = live.snapshot(credentials, pid, cid, state)
            return json.loads(data)["messages"][-1]["context"] if data else None

        assert len(tick()["outputs"]) == 8
        assert tick() is None
        started = time.perf_counter()
        with sql(db) as idle:
            for _ in range(10):
                assert tick() is None
        print("64 receipts, eight delivered, ten SSE probes", len(idle), "SQL",
              round(time.perf_counter() - started, 3), "seconds")
        assert len(idle) == 10
        assert not any(
            "conversation_message.content" in q or "production_task.state" in q for q in idle
        )

        # No related run, message or job writes. Resync before a forced reload
        # would mask any missing source. Preserve the previous observation.
        state.resync_at = float("inf")
        blob = db.get(Blob, outputs[0].output_blob_hash)
        blob.width = 640
        db.commit()
        assert tick()["outputs"][0]["width"] == 640
        outputs[0].thumbnail_hash = blob.hash
        db.commit()
        posters = {item["id"]: item["thumbnail_hash"] for item in tick()["outputs"]}
        assert posters.pop(str(outputs[0].id)) == blob.hash
        assert all(value is None for value in posters.values())
        target = db.get(Shot, jobs[0].target_id)
        target.deleted_at = run.created_at
        db.commit()
        assert not tick().get("outputs")
        target.deleted_at = None
        db.commit()
        assert len(tick()["outputs"]) == 8
        jobs[-1].status = "succeeded"
        db.commit()
        tick()
        assert tick() is None
        late = saved_output(db, ids, jobs[-1])
        db.commit()
        assert str(late.id) in {item["id"] for item in tick()["outputs"]}
        assert tick() is None
        membership = db.scalar(select(Membership).where(
            Membership.project_id == pid, Membership.user_id == run.created_by,
        ))
        membership.role = "viewer"
        db.commit()
        with pytest.raises(Forbidden):
            tick()
        assert reply.updated_at == original
