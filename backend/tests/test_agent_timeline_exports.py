"""Real PostgreSQL, guarded durable delivery and FFmpeg. No external adapters."""

# ruff: noqa: F811
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import func, select

from app.core.config import settings
from app.core.errors import CapabilityUnsupported, Conflict, Forbidden
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask
from app.models.material import GeneratedMaterialState
from app.models.storage import Blob
from app.models.timeline import Cut, Timeline
from app.models.work import WorkTimeline
from app.modules.engineering import delivery
from app.modules.generation import jobs
from app.modules.harness import job_authorization, resources, runtime, service, timeline_tools
from app.modules.harness.timeline_tools import EXPORT, READ
from app.modules.timeline import editing, schemas
from app.modules.timeline import service as timelines
from app.modules.tools.contracts import ToolContext
from app.modules.tools.invocation import invoke
from tests.test_agent_authoring import Author
from tests.test_harness_context import context
from tests.test_harness_editing_tools import png, sound, source, work
from tests.test_harness_runtime import plan, seeded
from tests.test_media_workflow import studio  # noqa: F401


def line(studio, *, repeated=2):
    _, sessions, ids = studio
    pic = source(sessions, ids, png("teal"))
    overlay = source(sessions, ids, png("gold"))
    music = source(sessions, ids, sound(), "audio", duration_ms=2000)
    with sessions() as db:
        ctx = context(db, ids)
        timeline = timelines.create_timeline(db, ctx, schemas.TimelineIn(name="海边"))
        doc = schemas.TimelineDocumentIn(
            revision=timeline.revision,
            items=[{"generation_id": pic["id"], "duration_ms": 500} for _ in range(repeated)],
            visuals=[
                {
                    "generation_id": overlay["id"],
                    "id": uuid.uuid4(),
                    "start_ms": 0,
                    "duration_ms": 700,
                }
            ],
            audio=[{"generation_id": music["id"], "duration_ms": 900, "fade_out_ms": 200}],
            subtitles=[{"start_ms": 0, "end_ms": 700, "text": "归港"}],
        )
        saved = editing.save_document(db, ctx, timeline.id, doc)
        args = {"timeline_id": str(timeline.id), "revision": saved["revision"]}
        db.commit()
    return args, (pic, overlay, music)


def start(studio, args, **policy):
    specs = plan(
        (
            "export",
            {
                "kind": "tool",
                "tool": EXPORT,
                "arguments": args,
                "expected_output": "artifact",
                "output_requirements": {
                    "media_type": "video",
                    "width": 1280,
                    "height": 720,
                    "duration_ms": 1000,
                    "has_audio": True,
                    "has_video": True,
                },
            },
        )
    )
    sessions, _, rid = seeded(studio, specs=specs, **policy)
    with sessions() as db:
        ticket = service.claim(db, rid)
        assert ticket
        db.commit()
    return rid, ticket


def export_jobs():
    return select(GenerationJob).where(GenerationJob.target_type == "timeline")


def test_real_export_is_unselected_fully_decoded_and_accounted_once(studio):
    _, sessions, ids = studio
    args, refs = line(studio)
    with sessions() as db:
        for track, n in {"items": 2, "subtitles": 1, "audio": 1, "visuals": 1}.items():
            result = invoke(
                db, context(db, ids), ToolContext(), READ, {**args, "track": track, "limit": 1}
            )
            assert result.status == "succeeded", result.error
            assert result.data["duration_ms"] == 1000 and result.data["tracks"][track] == n
            assert result.data["next_offset"] == (1 if n > 1 else None)
            if track == "items":
                assert result.data["items"][0]["resolved_generation_id"] == refs[0]["id"]
            if track == "subtitles":
                assert result.data["items"][0]["text"] == "归港"
        assert not db.scalar(export_jobs())
    rid, ticket = start(studio, args)
    runtime.execute(ticket, sessions)
    with sessions() as db:
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert task.status == "waiting_job", (task.error, task.result)
        (job,) = db.scalars(export_jobs()).all()
        assert task.state["waiting_tool"] == EXPORT
        assert job.status == "succeeded", job.error
        assert job.provider == "local" and job.actual_cost == 0
        assert job.input_snapshot["options"]["timeline_revision"] == args["revision"]
        assert job.input_snapshot["clips"][0]["blob_hash"] == refs[0]["expected_blob_hash"]
        assert delivery.policy(job) == "local_replay"
        row = db.get(delivery.EngineeringDelivery, job.id)
        assert row.state == "acknowledged" and row.dispatch_run_id == rid
        assert not db.scalar(select(Cut))
        validate = service.claim(db, rid)
        assert validate and task.state["validation_job_id"] == str(job.id)
        db.commit()
    runtime.execute(validate, sessions)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert run.status == task.status == "succeeded", (run.error, task.error, task.result)
        assert task.result["data"]["technical_validated"]
        (check,) = task.state["technical_checks"]
        assert check["expected"]["duration_tolerance_ms"] == 125
        assert check["expected"]["duration_ms"] == 1000
        assert check["coverage"]["full_decode"] is True
        job = db.scalar(export_jobs())
        output = db.scalar(select(Generation).where(Generation.job_id == job.id))
        assert not output.is_selected and output.output_type == "video"
        size = db.get(Blob, output.output_blob_hash).size_bytes
        assert 0 < size < 512 * 1024 * 1024
        used = resources.summary(run)
        for key in ("output_storage_bytes", "media_transfer_bytes"):
            assert used[key]["measured"] == size and used[key]["reserved_or_unknown"] == 0
        assert len(run.context["preview_reservations"]) == 1


def test_expired_attempt_and_editor_save_cannot_recompile_or_duplicate_export(studio, monkeypatch):
    _, sessions, ids = studio
    args, _ = line(studio)
    monkeypatch.setattr(settings, "celery_eager", False)
    rid, ticket = start(studio, args)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        attempt = db.get(ProductionAttempt, uuid.UUID(ticket["attempt_id"]))
        attempt.operation = {
            "phase": "tool",
            "tool": EXPORT,
            "request_key": ticket["attempt_id"],
            "arguments": args,
        }
        task_ctx = runtime.tool_context(run, ticket, task)
        db.commit()
        result = invoke(db, context(db, ids), task_ctx, EXPORT, args)
        assert result.status == "succeeded", result.error
        job_id = uuid.UUID(result.data["job_id"])
        doc = db.get(Timeline, uuid.UUID(args["timeline_id"]))
        doc.revision += 1
        doc.subtitles = []
        db.commit()
        repeated = invoke(db, context(db, ids), task_ctx, EXPORT, {**args, "height": 720})
        assert repeated.status == "succeeded" and repeated.data["reused"]
        assert repeated.data["job_id"] == str(job_id)
        denied = invoke(db, context(db, ids), task_ctx, EXPORT, {**args, "mute": True})
        assert denied.status == "failed"
        db.rollback()
        task.lease_expires_at = service.now() - timedelta(seconds=3)
        db.commit()
    with sessions() as db:
        assert service.claim(db, rid) is None
        db.commit()
        assert service.claim(db, rid) is None
        db.commit()
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert task.status == "waiting_job"
        assert task.state["waiting_job_id"] == str(job_id) and task.state["waiting_tool"] == EXPORT
        assert db.scalar(select(func.count()).select_from(export_jobs().subquery())) == 1
        job = db.get(GenerationJob, job_id)
        assert job.input_snapshot["options"]["subtitles"][0]["text"] == "归港"
        job_authorization.validate_job(db, job)
        assert db.get(ProductionAttempt, uuid.UUID(ticket["attempt_id"])).status == "reconciled"


@pytest.mark.parametrize(
    "reason", ["role", "trashed", "tracks", "paused", "reservation", "output_cap"]
)
def test_worker_checks_all_inputs_again_before_render(studio, monkeypatch, reason):
    _, sessions, ids = studio
    args, refs = line(studio)
    monkeypatch.setattr(settings, "celery_eager", False)
    rid, ticket = start(studio, args)
    runtime.execute(ticket, sessions)
    with sessions() as db:
        job = db.scalar(export_jobs())
        run = db.get(ProductionRun, rid)
        if reason == "role":
            context(db, ids).membership.role = "artist"
        elif reason == "trashed":
            db.add(
                GeneratedMaterialState(
                    generation_id=uuid.UUID(refs[1]["id"]), deleted_at=datetime.now(UTC)
                )
            )
        elif reason == "tracks":
            options = {**job.input_snapshot["options"], "audio": []}
            job.input_snapshot = {**job.input_snapshot, "options": options}
        elif reason == "output_cap":
            snapshot = job.input_snapshot
            job.input_snapshot = {
                **snapshot,
                "harness_resource_limits": {
                    **snapshot["harness_resource_limits"],
                    "output_bytes": 1024**3,
                },
            }
        elif reason == "paused":
            run.status = "paused"
        else:
            run.context = {**run.context, "resource_reservations": {}}
        job_id = job.id
        db.commit()
    with sessions() as db:
        jobs.execute(db, job_id)
        job = db.get(GenerationJob, job_id)
        assert job.status == ("pending" if reason == "paused" else "failed"), job.error
        assert not db.scalar(select(Generation).where(Generation.job_id == job_id))
        if reason == "paused":
            assert not delivery._ready_batch(db, datetime.now(UTC) + timedelta(minutes=1), 10)


def test_approval_revision_work_link_and_budget_are_checked_before_delivery(studio, monkeypatch):
    _, sessions, ids = studio
    args, _ = line(studio)
    wid = work(studio)
    with sessions() as db:
        ctx = context(db, ids)
        parsed = timeline_tools.ExportTimeline.model_validate(args)
        scope = ToolContext(work_id=uuid.UUID(str(wid)))
        with pytest.raises(Forbidden):
            timeline_tools.preflight(db, ctx, scope, parsed)
        target = db.get(Timeline, parsed.timeline_id)
        scope.input_context["project_files"] = [
            {
                "kind": "timeline",
                "id": str(target.id),
                "expected_updated_at": target.updated_at.isoformat(),
            }
        ]
        assert timeline_tools.preflight(db, ctx, scope, parsed)["model_charge_points"] == 0
        with pytest.raises(Conflict):
            timeline_tools.preflight(db, ctx, scope, parsed.model_copy(update={"revision": 9999}))
        assert invoke(db, ctx, scope, EXPORT, args).status == "failed"  # no active lease
        assert not db.scalar(export_jobs())
    monkeypatch.setattr(settings, "celery_eager", False)
    rid, ticket = start(studio, args, max_preview_jobs=0)
    runtime.execute(ticket, sessions)
    with sessions() as db:
        assert not db.scalar(export_jobs())
        assert not db.get(ProductionRun, rid).context.get("preview_reservations")


def test_chat_created_edit_appears_in_its_work_and_can_be_exported(studio, monkeypatch):
    author = Author(studio, monkeypatch)
    wid = uuid.UUID(str(work(studio)))
    image = source(author.sessions, author.ids, png("teal"))
    with author.sessions() as db:
        db.get(ProductionRun, author.run_id).work_id = wid
        db.commit()
    (line,) = author.save(
        "project.create_timeline",
        name="归港",
        clips=[
            {"generation_id": image["id"], "duration_ms": 1200},
        ],
    )
    with author.sessions() as db:
        assert db.get(WorkTimeline, (wid, uuid.UUID(line["id"])))
        args = timeline_tools.ExportTimeline(timeline_id=line["id"], revision=line["revision"])
        details = timeline_tools.preflight(
            db, context(db, author.ids), ToolContext(work_id=wid), args
        )
        assert details["duration_ms"] == 1200


def test_frozen_timeline_and_manual_requirements_are_both_enforced():
    snap = {
        "clips": [{"duration_ms": 2200}, {"duration_ms": 300}],
        "options": {"aspect_ratio": "9:16", "height": 1080, "mute": True},
    }
    expected = timeline_tools.output_requirements(snap)
    assert expected == {
        "media_type": "video",
        "width": 1080,
        "height": 1920,
        "duration_ms": 2500,
        "duration_tolerance_ms": 125,
        "has_video": True,
        "has_audio": True,
    }
    assert timeline_tools.output_requirements(
        snap, {"duration_ms": 2490, "duration_tolerance_ms": 20}
    ) == {**expected, "duration_ms": 2490, "duration_tolerance_ms": 20}
    for incompatible in ({"width": 1920}, {"has_audio": False}, {"duration_ms": 3300}):
        with pytest.raises(CapabilityUnsupported):
            timeline_tools.output_requirements(snap, incompatible)
    item = timeline_tools._item(
        {
            "note": "x" * 50000,
            "transition": {"duration_ms": 100, "type": "dissolve", "extra": "x" * 50000},
        }
    )
    assert item["note_truncated"] and len(item["note"]) == 400
    assert item["transition"] == {"duration_ms": 100, "type": "dissolve"}


def test_plan_preflight_never_decodes_legacy_overlay_or_mutates_blob(studio, monkeypatch):
    from app.modules.generation import video_tools

    _, sessions, ids = studio
    args, (_, overlay, _) = line(studio)
    with sessions() as db:
        blob = db.get(Blob, overlay["expected_blob_hash"])
        db.get(Generation, uuid.UUID(overlay["id"])).output_type = "video"
        blob.duration_ms = None
        db.commit()
        monkeypatch.setattr(video_tools, "metadata", lambda *_: pytest.fail("unexpected decode"))
        with pytest.raises(CapabilityUnsupported):
            timeline_tools.preflight(
                db, context(db, ids), ToolContext(), timeline_tools.ExportTimeline(**args)
            )
        assert blob.duration_ms is None and not db.dirty
        assert not db.scalar(export_jobs())


class WorkerGone(BaseException):
    """Process lost after committing intent but before entering the tool."""


def crash_before_enqueue(monkeypatch, sessions, ticket):
    with monkeypatch.context() as mp:

        def gone(*_, **__):
            raise WorkerGone()

        mp.setattr(runtime, "invoke", gone)
        with pytest.raises(WorkerGone):
            runtime.execute(ticket, sessions)
    with sessions() as db:
        attempt = db.get(ProductionAttempt, uuid.UUID(ticket["attempt_id"]))
        assert attempt.operation["phase"] == "tool"
        db.get(ProductionTask, attempt.task_id).lease_expires_at = service.now() - timedelta(
            seconds=2
        )
        key = attempt.operation["request_key"]
        db.commit()
        assert service.claim(db, uuid.UUID(ticket["run_id"])) is None
        db.commit()
        return key


@pytest.mark.parametrize("case", ["recover", "exhausted", "revision", "reservation"])
def test_only_unbound_local_jobs_can_recover_before_enqueue(studio, monkeypatch, case):
    _, sessions, _ = studio
    args, _ = line(studio)
    monkeypatch.setattr(settings, "celery_eager", False)
    rid, ticket = start(studio, args, max_retries=1)
    key = crash_before_enqueue(monkeypatch, sessions, ticket)
    with sessions() as db:
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert task.status == "uncertain" and not db.scalar(export_jobs())
        if case == "revision":
            task.revision += 1
        elif case == "reservation":
            run = db.get(ProductionRun, rid)
            run.context = {**run.context, "preview_reservations": {key: {}}}
        db.commit()
        next_ticket = service.claim(db, rid)
        db.commit()
        if case in {"revision", "reservation"}:
            assert next_ticket is None and task.status == "uncertain"
            assert not db.scalar(export_jobs())
            return
        assert next_ticket and next_ticket["attempt_id"] != ticket["attempt_id"]
    if case == "exhausted":
        assert crash_before_enqueue(monkeypatch, sessions, next_ticket) == key
        with sessions() as db:
            assert not service.claim(db, rid)
            assert not db.scalar(export_jobs())
            assert db.get(ProductionTask, uuid.UUID(ticket["task_id"])).status == "uncertain"
        return
    runtime.execute(ticket, sessions)
    runtime.execute(next_ticket, sessions)
    with sessions() as db:
        (job,) = db.scalars(export_jobs()).all()
        assert job.input_snapshot["harness_origin"]["request_key"] == key
        assert db.get(ProductionTask, uuid.UUID(ticket["task_id"])).status == "waiting_job"


def test_chat_processing_resumes_pre_dispatch_without_a_second_decision(studio, monkeypatch):
    from app.modules.harness import kernel

    author = Author(studio, monkeypatch)
    work_id = work(studio)
    ref = source(author.sessions, author.ids, png("blue"))
    monkeypatch.setattr(settings, "celery_eager", False)
    with author.sessions() as db:
        db.get(ProductionRun, author.run_id).work_id = uuid.UUID(str(work_id))
        db.commit()
    author.action(kind="tool", tool="capabilities.discover", arguments={"names": ["media.process"]})
    calls = []

    def decide(*_):
        calls.append(True)
        return {
            "kind": "tool",
            "tool": "media.process",
            "arguments": {
                "work_id": str(work_id),
                "source": ref,
                "operation": {"mode": "image.adjust"},
            },
        }

    monkeypatch.setitem(kernel._KERNELS, "mock", decide)
    with author.sessions() as db:
        ticket = service.claim(db, author.run_id)
        db.commit()
    key = crash_before_enqueue(monkeypatch, author.sessions, ticket)
    with author.sessions() as db:
        next_ticket = service.claim(db, author.run_id)
        db.commit()
        assert next_ticket
    runtime.execute(next_ticket, author.sessions)
    assert calls == [True]
    with author.sessions() as db:
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert task.status == "waiting_job", (task.state, task.error)
        (job,) = db.scalars(
            select(GenerationJob).where(GenerationJob.target_type == "work")
        ).all()
        assert job.input_snapshot["harness_origin"]["request_key"] == key
        assert not task.state.get("pending_model_context")


def test_measured_sources_bridge_the_rendition_queue_without_decoding(
    studio, tmp_path, monkeypatch
):
    from app.modules.generation import video_tools
    from app.modules.harness import technical_validation
    from app.modules.harness.studio_changes import Sequence
    from app.modules.harness.timeline_changes import TimelineUpdate
    from tests.test_harness_technical_validation import video
    from tests.test_screenplay_performance import measured

    _, sessions, ids = studio
    shot = source(sessions, ids, video(tmp_path / "take.mp4"), "video")
    music = source(sessions, ids, sound(1), "audio")
    with sessions.begin() as db:
        ctx = context(db, ids)
        for ref in (shot, music):
            check = technical_validation.validate_output(db, ctx, ref)
            assert check["technical_ready"]
            if ref is shot:
                check_video = check["metadata"]
            assert db.get(Blob, ref["expected_blob_hash"]).duration_ms is None

    def no_probe(*_):
        pytest.fail("a reviewed edit must not re-read the media")

    monkeypatch.setattr(video_tools, "probe_video_blob", no_probe)
    with sessions() as db:
        ctx = context(db, ids)
        scope = ToolContext()
        clip = {"generation_id": shot["id"], "duration_ms": 600}
        counts = []
        for count in (1, 24):
            proposal = Sequence(name="航线", summary="试剪", clips=[clip] * count)
            with measured(db) as metrics:
                review = proposal.preview(db, ctx, scope, lock=False)
            assert review["duration_ms"] == count * 600
            (preview,) = review["clip_media"]
            assert preview == {
                "id": shot["id"], "blob_hash": shot["expected_blob_hash"],
                "media_type": "video", "duration_ms": check_video["duration_ms"],
            }
            counts.append(metrics["SELECT"])
        assert counts[0] == counts[1] <= 5, counts
        assert not db.dirty
        with pytest.raises(CapabilityUnsupported):
            Sequence(
                name="航线", summary="试剪", clips=[{**clip, "duration_ms": 1200}]
            ).preview(db, ctx, scope, lock=False)

        (line,) = proposal.apply(db, ctx, scope, review)
        ident = uuid.UUID(line["id"])
        current = editing.document(db, ctx.project.id, ident)
        item = current["items"][0]
        edit = TimelineUpdate(
            summary="调整入点", timeline_id=ident, revision=current["revision"],
            edits=[{"track": "items", "action": "update", "id": item["id"], "in_point_ms": 200}],
        )
        assert edit.preview(db, ctx, scope, lock=False)["duration_after_ms"] == 14400
        draft = schemas.TimelineDocumentIn(
            revision=current["revision"], items=current["items"],
            visuals=[{"generation_id": shot["id"], "id": uuid.uuid4(), "duration_ms": 500}],
            audio=[{"generation_id": music["id"], "duration_ms": 900}],
        )
        saved = editing.save_document(db, ctx, ident, draft)
        details = timeline_tools.preflight(
            db, ctx, scope,
            timeline_tools.ExportTimeline(timeline_id=ident, revision=saved["revision"]),
        )
        assert details["duration_ms"] == 14400
        for ref in (shot, music):
            assert db.get(Blob, ref["expected_blob_hash"]).duration_ms is None

        # A stale receipt cannot supply a length for repaired bytes.
        job = db.get(GenerationJob, db.get(Generation, uuid.UUID(shot["id"])).job_id)
        key = technical_validation.CACHE_KEY
        digest = shot["expected_blob_hash"]
        bad = {**job.cost_raw[key][digest], "source_fingerprint": "changed"}
        job.cost_raw = {**job.cost_raw, key: {digest: bad}}
        db.flush()
        with pytest.raises(CapabilityUnsupported):
            proposal.preview(db, ctx, scope, lock=False)
        with pytest.raises(CapabilityUnsupported):
            timeline_tools.preflight(
                db, ctx, scope,
                timeline_tools.ExportTimeline(timeline_id=ident, revision=saved["revision"]),
            )


def test_legacy_overlay_probe_reuses_authorized_records(studio, monkeypatch):
    from app.modules.generation import video_tools
    from tests.test_screenplay_performance import measured

    _, sessions, ids = studio
    refs = [source(sessions, ids, b"video" + bytes([n]), "video") for n in range(12)]
    calls = []

    def probe(blob):
        calls.append(blob.hash)
        return {"duration_ms": 1000}

    monkeypatch.setattr(video_tools, "probe_video_blob", probe)
    with sessions() as db:
        ctx = context(db, ids)
        layers = [
            schemas.VisualIn(
                id=uuid.uuid4(), generation_id=ref["id"], start_ms=i * 500, duration_ms=500
            )
            for i, ref in enumerate(refs)
        ]
        with measured(db) as queries:
            result = editing.resolve_visuals(db, ctx, layers, 6000)
        assert [item["blob_hash"] for item in result] == calls
        assert len(calls) == len(refs)
        assert queries["SELECT"] <= 5, queries


def test_manual_clip_previews_reuse_project_pins_and_keep_old_reviews_safe(studio):
    from app.modules.harness import authoring, review_history
    from app.modules.harness.studio_changes import Sequence

    _, sessions, ids = studio
    image = source(sessions, ids, png("teal"))
    args = Sequence(name="归港", summary="试剪", clips=[
        {"generation_id": image["id"], "duration_ms": ms} for ms in (1600, 500)
    ])
    scope = ToolContext(input_context={
        "conversation_id": str(uuid.uuid4()), "approval_key": str(uuid.uuid4()),
    })
    with sessions() as db:
        ctx = context(db, ids)
        expected = authoring.propose(db, ctx, scope, args)
        assert expected["clip_media"] == [{
            "id": image["id"], "media_type": "image",
            "duration_ms": None, "blob_hash": image["expected_blob_hash"],
        }]
        legacy = {k: v for k, v in expected.items() if k != "clip_media"}
        operation = {"tool": "project.create_timeline", "arguments": args.model_dump(mode="json")}
        before = review_history.fingerprint({**operation, "result": legacy})
        assert before == review_history.fingerprint({**operation, "result": expected})
        for field in ("fingerprint", "sources"):
            invalid = {**legacy, field: "0" * 64}
            assert before != review_history.fingerprint({**operation, "result": invalid})
            with pytest.raises(Conflict):
                authoring.approve(db, ctx, scope, args, invalid)
        with pytest.raises(Conflict):
            authoring.approve(db, ctx, scope, args, {**expected, "clip_media": []})
        assert db.scalar(select(func.count()).select_from(Timeline)) == 0
        assert authoring.approve(db, ctx, scope, args, legacy)["status"] == "saved"
        assert db.scalar(select(func.count()).select_from(Timeline)) == 1
