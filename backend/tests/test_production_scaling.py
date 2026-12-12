"""PostgreSQL regression checks for long-running production graphs."""
# ruff: noqa: F811

import uuid
from contextlib import contextmanager
from datetime import timedelta

import pytest
from sqlalchemy import event

from app.core.errors import Conflict
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask
from app.modules.harness import context, runtime, service
from tests.test_harness_context import context as make_context
from tests.test_harness_context import seed
from tests.test_harness_credit_retry import claim
from tests.test_harness_media_tools import setup_run
from tests.test_harness_runtime import registered_fixture_kernel, seeded  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401


@contextmanager
def queries(db):
    conn = db.connection()
    statements = []

    def record(conn, cursor, sql, *args):
        if sql.lstrip().upper().startswith(("SELECT", "WITH")):
            statements.append(sql)

    event.listen(conn, "before_cursor_execute", record)
    try:
        yield statements
    finally:
        event.remove(conn, "before_cursor_execute", record)


def test_locked_chat_replay_reads_only_the_original_control_event(studio):
    from app.modules.harness import schemas

    sessions, ids, rid = seeded(studio)
    with sessions() as db:
        ctx = make_context(db, ids)
        run = service.get_run(db, ctx, rid, lock=True)
        pause = schemas.Control(
            request_key=uuid.uuid4(), expected_revision=run.revision, action="pause"
        )
        service.control_locked(db, ctx, run, pause, server_revision=True)
        assert run.status == "paused" and run.revision != pause.expected_revision
        replay = pause.model_copy(update={"expected_revision": run.revision})
        with queries(db) as statements:
            service.control_locked(db, ctx, run, replay, server_revision=True)
        assert len(statements) == 1 and "production_event" in statements[0]
        # A client-supplied version is still part of the strict API contract.
        with pytest.raises(Conflict):
            service.control(db, ctx, rid, replay)


def test_last_permitted_action_can_finish_before_limit_check(studio):
    sessions, _, rid = seeded(studio, max_total_actions=1)
    ticket = claim(sessions, rid)
    assert ticket and not claim(sessions, rid)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        assert run.status == "running"
        assert service.finish_attempt(db, ticket, status="succeeded")
        assert run.status == "succeeded"


def test_recovered_attempt_is_fenced_against_late_completion(studio):
    sessions, _, rid = seeded(studio)
    ticket = claim(sessions, rid)
    with sessions() as db:
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        task.lease_expires_at = service.now() - timedelta(seconds=1)
        db.commit()
    assert not claim(sessions, rid)
    fresh = claim(sessions, rid)
    assert fresh
    with sessions() as db:
        attempt = db.get(ProductionAttempt, uuid.UUID(ticket["attempt_id"]))
        task = db.get(ProductionTask, attempt.task_id)
        saved = attempt.result
        task.lease_expires_at = service.now() - timedelta(seconds=1)
        db.flush()
        assert not service.finish_attempt(db, ticket, result={"stray": True})
        assert attempt.status == "reconciled" and attempt.result == saved
        assert task.status == "running" and str(task.lease_token) == fresh["lease_token"]


def test_stale_worker_cannot_renew_or_complete_after_cancel(studio):
    sessions, _, rid = seeded(studio)
    ticket = claim(sessions, rid)
    with sessions() as stale:
        run = stale.get(ProductionRun, rid)
        task = stale.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        with sessions() as writer:
            writer.get(ProductionRun, rid).status = "canceled"
            canceled = writer.get(ProductionTask, task.id)
            canceled.status, canceled.lease_token = "canceled", None
            writer.commit()
        assert not service.finish_attempt(stale, ticket, status="succeeded")
        assert run.status == "canceled" and task.status == "canceled"
        assert not service.renew_lease(stale, ticket)


def test_wrong_attempt_cannot_renew_or_execute(studio):
    sessions, _, rid = seeded(studio)
    ticket = claim(sessions, rid)
    with sessions() as db:
        bad = {**ticket, "attempt_id": str(uuid.uuid4())}
        assert not service.renew_lease(db, bad)
        assert runtime._get_locked(db, bad) is None
        assert service.renew_lease(db, ticket)


def test_quota_failure_detail_is_bounded_and_invalid_keys_fail_closed(studio):
    _, sessions, ids = studio
    rid, task_ids = setup_run(sessions, ids, task_count=32)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        run.status = "failed"
        for task in service.tasks(db, run):
            task.status, task.error = "failed", {"code": "QUOTA_EXCEEDED"}
            db.add(
                ProductionAttempt(
                    task_id=task.id,
                    lease_token=task.lease_token,
                    number=1,
                    status="failed",
                    operation={"tool": "media.generate", "arguments": {"prompt": task.key}},
                )
            )
        db.commit()
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        with queries(db) as statements:
            rows = service.out(db, run)["tasks"]
        assert all(row["error"]["retryable"] for row in rows)
        assert len(statements) <= 4
        first = service.latest_attempts(db, task_ids[:1])[task_ids[0]]
        first.operation = {**first.operation, "request_key": "invalid"}
        db.flush()
        rows = service.out(db, run)["tasks"]
        assert [r["id"] for r in rows if not r["error"]["retryable"]] == task_ids[:1]


def test_batch_context_validates_omitted_refs_and_preserves_positions(studio):
    _, sessions, ids = studio
    with sessions() as db:
        ctx = make_context(db, ids)
        refs = [seed(db, ids, bytes([i]), "image", "image/png") for i in range(16)]
        with queries(db) as statements:
            packet = context.build_context(db, ctx, goal="compare", references=refs)
        assert len(packet["references"]) == 12 and len(packet["omitted"]) == 4
        assert len(statements) <= 3
        wrong = {**refs[-1], "expected_blob_hash": "0" * 64}
        with pytest.raises(Conflict):
            context.build_context(db, ctx, goal="compare", references=[*refs, wrong])
        batch = context.resolve_references(
            db,
            ctx,
            [wrong, refs[2], {}, refs[0], refs[2]],
            skip_unavailable=True,
        )
        assert batch[0] is batch[2] is None
        assert batch[1] == batch[4] and batch[3]["reference"]["id"] == refs[0]["id"]


def test_scheduler_skips_idle_graphs_and_observes_receipts_while_busy(studio):
    from app.models.generation import GenerationJob
    from app.modules.harness import scheduler, schemas

    _, sessions, ids = studio
    rid, task_ids = setup_run(sessions, ids, task_count=2)
    _, _, queued_id = seeded(studio)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        run.policy = schemas.Policy().model_dump()
        for i in range(36):
            inactive = ProductionRun(
                project_id=run.project_id,
                created_by=run.created_by,
                request_key=uuid.uuid4(),
                goal="manual",
                status="paused" if i % 2 else "needs_attention",
            )
            db.add(inactive)
            db.flush()
            db.add(
                ProductionTask(
                    run_id=inactive.id,
                    key="wait",
                    goal="manual",
                    status="waiting_input",
                )
            )
        job = GenerationJob(
            project_id=run.project_id,
            created_by=run.created_by,
            target_id=ids["shot"],
            provider="mock",
            request_type="video",
            status="running",
        )
        db.add(job)
        db.flush()
        job_id = job.id
        waiting, dependent = (db.get(ProductionTask, key) for key in task_ids)
        waiting.status = "waiting_job"
        waiting.state = {"waiting_job_id": str(job_id)}
        dependent.status, dependent.dependencies = "queued", [str(waiting.id)]
        db.commit()
    assert claim(sessions, rid) is None
    with sessions() as db:
        with queries(db) as statements:
            assert scheduler.candidates(db) == [queued_id]
        assert len(statements) == 1
        assert not scheduler.candidates(db, allow_dispatch=False)
        assert scheduler.candidates(db, allow_dispatch=False, sweep=True) == [rid]
        db.get(GenerationJob, job_id).routing_state = {"heartbeat": 123}
        db.commit()
        assert scheduler.candidates(db) == [queued_id]
        db.get(ProductionRun, rid).status = "needs_plan_approval"
        db.get(GenerationJob, job_id).status = "failed"
        db.commit()
        assert scheduler.candidates(db, allow_dispatch=False) == [rid]
        db.get(ProductionRun, rid).status = "running"
        db.commit()
        assert not runtime._schedule(sessions, rid, allow_dispatch=False)
        assert db.get(ProductionRun, rid).status == "failed"
        assert db.get(ProductionTask, task_ids[0]).status == "failed"
        assert db.get(ProductionTask, task_ids[1]).status == "blocked"


def test_scheduler_skips_locked_run_and_preserves_manual_pause(studio):
    from sqlalchemy import select, text

    from app.modules.harness import scheduler

    sessions, _, rid = seeded(studio)
    with sessions() as writer, sessions() as reader:
        run = writer.scalar(select(ProductionRun).where(ProductionRun.id == rid).with_for_update())
        reader.execute(text("SET LOCAL lock_timeout = '250ms'"))
        assert service.claim(reader, rid, skip_locked=True) is None
        run.status = "paused"
        writer.commit()
        assert scheduler.candidates(reader) == []
        assert not service.claim(reader, rid, skip_locked=True)


def test_transcription_progress_and_cancel_are_batched(studio):
    from app.models.transcription import TranscriptionRun
    from app.modules.harness import transcription_wait

    _, sessions, ids = studio
    rid, task_ids = setup_run(sessions, ids, task_count=16)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        source = seed(db, ids, b"audio", "audio", "audio/wav", duration_ms=5000)
        entries = {}
        for i, tid in enumerate(task_ids):
            row = TranscriptionRun(
                project_id=run.project_id,
                version_id=uuid.UUID(source["id"]),
                model_key="fixture",
                status="queued",
                created_by=run.created_by,
            )
            db.add(row)
            db.flush()
            task = db.get(ProductionTask, tid)
            task.status, task.lease_token, task.lease_expires_at = (
                "waiting_transcription",
                None,
                None,
            )
            task.state = {"waiting_transcription_id": str(row.id)}
            entries[str(i)] = {
                "task_id": str(tid),
                "transcription_id": str(row.id),
                "duration_ms": 5000,
                "source": source,
            }
        run.context = {"transcription_reservations": entries}
        db.commit()
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        with queries(db) as statements:
            assert len(transcription_wait.poll_waiting(db, run)) == len(task_ids)
        assert len(statements) <= 5
        from app.modules.harness import scheduler

        assert rid not in scheduler.candidates(db)
        with queries(db) as statements:
            canceled = transcription_wait.cancel_owned(db, run, task_ids[1:])
        assert len(statements) <= 3 and len(canceled) == len(task_ids) - 1
        assert entries["0"]["transcription_id"] not in canceled


def test_delivery_validation_reads_and_records_many_fixed_outputs_in_batches(studio):
    from app.models.generation import Generation, GenerationJob
    from app.modules.harness import technical_validation as validation
    from app.modules.harness.verification import artifact_outputs
    from app.storage import cas

    _, sessions, ids = studio
    with sessions() as db:
        ctx = make_context(db, ids)
        receipts, expected_ids = [], []
        for i in range(16):
            blob = cas.put_bytes(db, bytes([i]), "image/png")
            job = GenerationJob(
                project_id=ctx.project.id,
                target_id=ids["shot"],
                provider="mock",
                request_type="image",
                status="succeeded",
                created_by=ctx.user.id,
            )
            db.add(job)
            db.flush()
            generation = Generation(
                job_id=job.id,
                project_id=ctx.project.id,
                target_id=ids["shot"],
                provider="mock",
                output_type="image",
                output_blob_hash=blob.hash,
            )
            db.add(generation)
            db.flush()
            expected_ids.append(str(generation.id))
            receipts.append({"status": "succeeded", "data": {"job_id": str(job.id)}})
        db.commit()
    with sessions() as db:
        ctx = make_context(db, ids)
        with queries(db) as statements:
            outputs = artifact_outputs(db, ctx, receipts + receipts[:1])
            plans = validation.prepare_validations(db, ctx, outputs)
        assert len(statements) <= 7
        assert [p.reference["id"] for p in plans] == expected_ids
        checks = [validation._receipt(p) for p in plans]
        with queries(db) as statements:
            assert validation.record_validations(db, ctx, plans, checks) == checks
        assert len(statements) <= 5
        assert all(
            db.get(GenerationJob, p.job_id).cost_raw[validation.CACHE_KEY][p.blob_hash]
            for p in plans
        )


def test_cancel_unsent_jobs_is_batched_with_per_job_audits(studio):
    from sqlalchemy import func, select

    from app.models.generation import GenerationJob
    from app.models.identity import AuditLog
    from tests.test_harness_runtime import command

    sessions, ids, rid = seeded(studio)
    with sessions() as db:
        for i in range(33):
            db.add(
                GenerationJob(
                    project_id=ids["project"],
                    target_id=ids["shot"],
                    provider="mock",
                    created_by=ids["user"],
                    status="pending" if i < 32 else "submitted",
                    external_job_id="already-sent" if i == 32 else None,
                    input_snapshot={"harness_origin": {"run_id": str(rid)}},
                )
            )
        db.commit()
    with sessions() as db:
        with queries(db) as statements:
            command(db, ids, rid, "cancel")
        assert len(statements) <= 12
        assert (
            db.scalar(
                select(func.count())
                .select_from(GenerationJob)
                .where(GenerationJob.status == "canceled")
            )
            == 32
        )
        assert (
            db.scalar(
                select(func.count())
                .select_from(AuditLog)
                .where(AuditLog.action == "generation.cancel")
            )
            == 32
        )
        assert (
            db.scalar(
                select(GenerationJob.status).where(GenerationJob.external_job_id == "already-sent")
            )
            == "submitted"
        )


def test_legacy_worker_skips_busy_runs_and_propagates_external_failure(studio, monkeypatch):
    from sqlalchemy import text

    from app.models.agent import AgentRun
    from app.models.generation import GenerationJob
    from app.modules.agent import worker

    _, sessions, ids = studio
    monkeypatch.setattr(worker, "SessionLocal", sessions)
    with sessions() as db:
        engine = db.get_bind()
        monkeypatch.setattr(worker, "engine", engine)
        job = GenerationJob(
            project_id=ids["project"],
            target_id=ids["shot"],
            provider="mock",
            created_by=ids["user"],
            status="running",
        )
        db.add(job)
        db.flush()
        job_id = job.id
        runs = [
            AgentRun(
                project_id=ids["project"],
                created_by=ids["user"],
                request_key=uuid.uuid4(),
                engine="external",
                goal="external",
                status="waiting_job",
                scope=[],
                steps=[
                    {
                        "id": "step",
                        "tool": "generation.request",
                        "status": "waiting",
                        "job_id": str(job_id),
                    }
                ],
            )
            for _ in range(2)
        ]
        db.add_all(runs)
        db.flush()
        assert not worker._candidates(db)
        job.status, job.error = "failed", "rejected"
        db.commit()
        first, second = worker._candidates(db)
    with engine.begin() as connection:
        key = (first.int ^ worker.QUEUE_LOCK) & ((1 << 63) - 1)
        connection.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": key})
        assert worker.run_once()
        with sessions() as db:
            assert db.get(AgentRun, first).status == "waiting_job"
            failed = db.get(AgentRun, second)
            assert failed.status == "failed" and failed.error == "rejected"
    assert worker.run_once()
    assert not worker.run_once()


def test_lost_receipt_after_commit_is_recovered_without_second_submission(studio, monkeypatch):
    from sqlalchemy import func, select

    from app.core.config import settings
    from app.models.generation import GenerationJob
    from tests.test_harness_runtime import plan

    monkeypatch.setattr(settings, "celery_eager", False)
    operation = {
        "kind": "tool",
        "tool": "media.generate",
        "arguments": {"prompt": "sea", "provider": "mock", "request_type": "video"},
        "expected_output": "artifact",
    }
    sessions, _, rid = seeded(
        studio, plan(("video", operation)), budget_points=1000, effects=["read", "generate"]
    )
    invoke = runtime.invoke

    def lose_after_dispatch(*args, **kwargs):
        result = invoke(*args, **kwargs)
        assert result.status == "succeeded"
        raise RuntimeError("simulated lost reply")

    monkeypatch.setattr(runtime, "invoke", lose_after_dispatch)
    ticket = claim(sessions, rid)
    runtime.execute(ticket, sessions)
    with sessions() as db:
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert task.status == "uncertain" and task.error["retryable"] is False
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == 1
        assert not service.claim(db, rid)
        assert task.status == "waiting_job"
        assert task.state["waiting_job_id"] == str(db.scalar(select(GenerationJob.id)))
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == 1


def test_validation_does_not_publish_outputs_invalidated_during_decode(studio, monkeypatch):
    from app.models.generation import GenerationJob
    from app.modules.harness import validation_stage
    from tests.test_harness_validation_stage import completed, png

    sessions, _, rid, tid, jid = completed(studio, png("green"))
    ticket = claim(sessions, rid)
    validate = validation_stage.validate_prepared

    def invalidate(item, **kwargs):
        receipt = validate(item, **kwargs)
        assert receipt["status"] == "passed"
        with sessions() as db:
            db.get(GenerationJob, jid).status = "failed"
            db.commit()
        return receipt

    monkeypatch.setattr(validation_stage, "validate_prepared", invalidate)
    runtime.execute(ticket, sessions)
    with sessions() as db:
        assert db.get(ProductionTask, tid).status == "failed"
        assert db.get(ProductionRun, rid).status == "failed"


def test_revocation_before_model_submission_prevents_paid_call(studio, monkeypatch):
    from app.modules.harness import kernel_modalities

    sessions, ids, rid = seeded(studio)
    ticket = claim(sessions, rid)
    original = kernel_modalities.validate_media_parts

    def revoke(*args, **kwargs):
        result = original(*args, **kwargs)
        with sessions() as db:
            db.delete(make_context(db, ids).membership)
            db.commit()
        return result

    monkeypatch.setattr(kernel_modalities, "validate_media_parts", revoke)
    monkeypatch.setattr(
        runtime.kernel,
        "decide_with_usage",
        lambda *args: pytest.fail("Revoked user sent data to a model"),
    )
    runtime.execute(ticket, sessions)
    with sessions() as db:
        assert db.get(ProductionRun, rid).status == "failed"
        assert db.get(ProductionTask, uuid.UUID(ticket["task_id"])).error["code"] == "FORBIDDEN"


def test_recent_shot_batches_are_one_page_and_isolate_job_pointers(studio):
    from app.models.generation import GenerationJob
    from app.models.shot import Shot, ShotBatch, ShotBatchItem
    from app.modules.generation import shot_batches

    _, sessions, ids = studio
    with sessions() as db:
        ctx = make_context(db, ids)
        shot = db.get(Shot, uuid.UUID(ids["shot"]))
        scene = shot.scene_id
        for i in range(10):
            batch = ShotBatch(
                project_id=ctx.project.id,
                scene_id=scene,
                created_by=ctx.user.id,
                options={"provider": "mock"},
                request_key=uuid.uuid4(),
            )
            job = GenerationJob(
                project_id=ctx.project.id if i else ids["other"],
                created_by=ctx.user.id,
                target_id=shot.id,
                provider="mock",
                request_type="image",
                status="failed",
                input_snapshot={"large": "x" * 4000},
                error="local" if i else "SECRET",
            )
            db.add_all([batch, job])
            db.flush()
            db.add(ShotBatchItem(batch_id=batch.id, shot_id=shot.id, job_id=job.id, state="watch"))
        db.commit()
    with sessions() as db:
        ctx = make_context(db, ids)
        with queries(db) as statements:
            rows = shot_batches.batches(scene, ctx=ctx, db=db)
        assert len(rows) == 10 and len(statements) == 2
        assert sum(row["items"][0]["action"] == "retry" for row in rows) == 9
        assert "SECRET" not in str(rows)


def test_scheduler_keeps_reconciling_with_all_local_workers_busy(studio, monkeypatch):
    import threading
    import time

    from app.models.generation import GenerationJob

    sessions, ids, busy_id = seeded(studio)
    started, release, finished = threading.Event(), threading.Event(), threading.Event()

    def busy(ticket, factory):
        assert ticket["run_id"] == str(busy_id)
        started.set()
        try:
            if release.wait(30):
                with factory() as db:
                    service.finish_attempt(db, ticket, status="succeeded")
                    db.commit()
        finally:
            finished.set()

    monkeypatch.setattr(runtime, "execute", busy)
    stop = runtime.start(concurrency=1, sessions=sessions)
    try:
        assert started.wait(10)
        rid, tids = setup_run(sessions, ids, task_count=2)
        with sessions() as db:
            run = db.get(ProductionRun, rid)
            run.status = "needs_plan_approval"
            job = GenerationJob(
                project_id=run.project_id,
                created_by=run.created_by,
                target_id=ids["shot"],
                provider="mock",
                request_type="video",
                status="failed",
            )
            db.add(job)
            db.flush()
            waiting = db.get(ProductionTask, tids[0])
            waiting.status = "waiting_job"
            waiting.state = {"waiting_job_id": str(job.id)}
            broken = db.get(ProductionTask, tids[1])
            broken.status = "waiting_candidate"
            broken.state = {"waiting_candidate": {"change_id": "invalid"}}
            db.commit()
        until = time.monotonic() + 10
        while time.monotonic() < until:
            with sessions() as db:
                run = db.get(ProductionRun, rid)
                assert run.status == "needs_plan_approval"
                if all(t.status == "failed" for t in service.tasks(db, run)):
                    assert not finished.is_set()
                    break
            time.sleep(0.1)
        else:
            pytest.fail("A busy decision worker blocked reconciliation")
    finally:
        release.set()
        stop()
        if started.is_set():
            assert finished.wait(10)
