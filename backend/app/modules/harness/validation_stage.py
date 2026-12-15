"""Technical delivery worker: detached decoding, then lease-fenced publication."""

import copy
import uuid
from time import monotonic

from sqlalchemy import select

from app.core.config import settings
from app.core.errors import Conflict
from app.core.localization import msg
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.modules.harness import service, validation_feedback, video_timing
from app.modules.harness.technical_validation import (
    MAX_SECONDS,
    matching_receipts,
    prepare_validations,
    record_validations,
    validate_prepared,
)
from app.modules.tools.registry import fingerprint


def _cancellation(ticket, sessions):
    from app.modules.generation.media_engine import cancellation_probe

    task_id, lease = uuid.UUID(ticket["task_id"]), uuid.UUID(ticket["lease_token"])

    def expired():
        with sessions() as db:
            owned = db.scalar(select(ProductionTask.id).where(
                ProductionTask.id == task_id, ProductionTask.status == "running",
                ProductionTask.lease_token == lease,
                ProductionTask.lease_expires_at > service.now(),
            ))
            return owned is None

    return cancellation_probe(expired)


def _validate_slice(prepared, prior, canceled, deadline):
    """Leave room for a lock wait, one full decode and a fenced publication."""
    reserve = min(MAX_SECONDS * 2 + 30, settings.production_action_timeout_seconds * 0.75)
    checks = []
    attempted = False
    for item, previous in zip(prepared, matching_receipts(prepared, prior), strict=True):
        if previous is None and item.cached_receipt is None:
            # Always make progress even when the configured timeout is short.
            if attempted and deadline - monotonic() <= reserve:
                break
            attempted = True
        check = validate_prepared(item, prior_receipt=previous, canceled=canceled)
        checks.append(check)
        if check["status"] != "passed":
            break
    return checks


def _publish_slice(db, ticket, locked, ctx, prepared, checks, key):
    """Persist a successful prefix. An incomplete selection never unblocks dependents."""
    _, task, _ = locked
    checks = record_validations(db, ctx, prepared[:len(checks)], checks)
    if len(checks) < len(prepared) and all(c["status"] == "passed" for c in checks):
        service.finish_attempt(
            db, ticket, locked=locked, status="validating_job",
            state={
                **task.state, "validation_progress": {"key": key, "checks": checks},
            },
            result={"validated_files": len(checks), "total_files": len(prepared)},
        )
        return None
    return checks


def _prior_checks(task, key):
    progress = task.state.get("validation_progress")
    if progress:
        if key != progress["key"]:
            raise Conflict(msg("harness.theScopeOrRequirementsForDeliveryDuringTheAcceptance"))
        return progress["checks"]
    return []


def execute_finish_validation(ticket, sessions, *, deadline):
    """Validate a fixed final selection against its coordinator's requirements."""
    from app.modules.harness import checkpoint
    from app.modules.harness.evidence import collect_receipts
    from app.modules.harness.verification import artifact_outputs

    with sessions() as db:
        run = db.get(ProductionRun, uuid.UUID(ticket["run_id"]))
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        ctx = service.execution_context(db, run)
        request = copy.deepcopy(task.state["validation_finish"])
        _, refs = checkpoint.delivery_action(request["action"])
        if request["requirements"] != task.specification.get("output_requirements", {}):
            raise Conflict(
                msg("harness.deliveryAndAcceptanceRequirementsHaveChangedPleaseReconfirmThe")
            )
        receipts = collect_receipts(db, run, task, jobs_only=True)
        outputs = artifact_outputs(db, ctx, receipts, refs)
        prepared = prepare_validations(
            db, ctx, outputs, expected=request["requirements"], delivery=True
        )
        key = fingerprint(request)
        prior = _prior_checks(task, key) or task.state.get("finish_technical_checks", [])

    checks = _validate_slice(prepared, prior, _cancellation(ticket, sessions), deadline)
    with sessions() as db:
        locked = service.lock_active_attempt(db, ticket)
        if not locked:
            service.finish_attempt(db, ticket, locked=locked, result={"technical_checks": checks})
            db.commit()
            return
        run, task, _ = locked
        ctx = service.execution_context(db, run)
        if (
            task.state.get("validation_finish") != request
            or task.specification.get("output_requirements", {}) != request["requirements"]
        ):
            raise Conflict(msg('harness.theScopeOrRequirementsForDeliveryDuringTheAcceptance'))
        # Edges may have been invalidated while the decoder was working. The
        # completed physical check never restores authority to obsolete outputs.
        receipts = collect_receipts(db, run, task, jobs_only=True)
        artifact_outputs(db, ctx, receipts, refs)
        checks = _publish_slice(db, ticket, locked, ctx, prepared, checks, key)
        if checks is None:
            db.commit()
            return
        passed = len(checks) == len(prepared) and all(c["status"] == "passed" for c in checks)
        state = copy.deepcopy(task.state)
        state.pop("validation_progress", None)
        state.pop("validation_finish", None)
        state["finish_technical_checks"] = checks
        if passed:
            # Replay is persisted: after a crash or pause no model has to repeat
            # its choice, and Finish still performs the creative/human gates.
            checkpoint.bind_delivery(state, request["action"], request["requirements"])
        error = (
            None
            if passed
            else {
                "code": "TECHNICAL_VALIDATION_FAILED",
                **validation_feedback.failure(checks[-1], index=len(checks)),
                "retryable": False,
            }
        )
        service.finish_attempt(
            db,
            ticket,
            locked=locked,
            status="queued" if passed else "failed",
            state=state,
            result={"technical_checks": checks},
            error=error,
        )
        db.commit()


def recheck_source(db, run, rows):
    """Check the exact source before offering a recheck, then again under the control lock."""
    try:
        return _verified_clip(db, run, rows)
    except (TypeError, ValueError, IndexError, KeyError, AttributeError) as exc:
        # Incomplete historical receipts cannot establish an immutable source.
        raise Conflict(msg("harness.recheckUnavailable")) from exc


def _verified_clip(db, run, rows):
    from app.modules.harness.media_tools import output_records

    unavailable = msg("harness.recheckUnavailable")
    # No coordinator, siblings or dependents can run after this check.
    if (
        run.status != "failed" or len(rows) != 1 or not run.conversation_id
        or run.context.get("direct_request") is not True or run.context.get("guidance_pending")
    ):
        raise Conflict(unavailable)
    task = rows[0]
    checks = task.state.get("technical_checks") or []
    receipt = (task.state.get("job_receipt") or {}).get("data") or {}
    outputs = receipt.get("outputs") or []
    job_id = task.error.get("job_id")
    if (
        task.status != "failed" or task.kind != "tool" or task.parent_id
        or task.error.get("code") != "TECHNICAL_VALIDATION_FAILED"
        or not job_id or receipt.get("job_id") != job_id or len(outputs) != 1
        or len(checks) != 1 or not validation_feedback.recheckable(checks[0])
        or task.state.get("validation_finish") or task.state.get("sandbox_execution_id")
    ):
        raise Conflict(unavailable)

    job = db.get(GenerationJob, uuid.UUID(job_id))
    origin = (job.input_snapshot.get("harness_origin") or {}) if job else {}
    if (
        not job or job.project_id != run.project_id or job.created_by != run.created_by
        or job.status != "succeeded" or job.request_type != "video"
        or origin.get("run_id") != str(run.id) or origin.get("task_id") != str(task.id)
    ):
        raise Conflict(unavailable)
    expected = video_timing.job_acceptance(run, task, job)
    refs = [outputs[0].get("reference") or {}]
    current = output_records(db, run.project_id, [job.id]).get(job.id, [])
    if (
        expected.get("duration_tolerance_ms") != video_timing.CHAT_MS
        or expected.get("duration_ms") != checks[0]["expected"]["duration_ms"]
        or refs[0].get("expected_blob_hash") != checks[0].get("blob_hash")
        or refs != [r["reference"] for r in current] or not current[0]["record_ready"]
    ):
        raise Conflict(unavailable)
    return task, job_id, refs


def recheck_clip(db, run, rows):
    """Reopen one failed direct clip for decoding only, under the run control lock."""
    task, job_id, refs = recheck_source(db, run, rows)
    # Never rebuild the original media.generate action. A repeated request is
    # deduplicated by the control event. The new expectation has its own cache key.
    task.state = {**task.state, "validation_job_id": job_id, "recheck_refs": refs}
    task.status, task.error = "validating_job", {}
    run.status, run.error = "running", {}


def execute_validation(ticket, sessions, *, deadline):
    from app.modules.harness.media_tools import observe_job

    with sessions() as db:
        run = db.get(ProductionRun, uuid.UUID(ticket["run_id"]))
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        ctx = service.execution_context(db, run)
        job = db.get(GenerationJob, uuid.UUID(task.state["validation_job_id"]))
        if not job or job.project_id != run.project_id or job.created_by != run.created_by:
            raise Conflict(msg('harness.unableToVerifyTheSourceOfTheResultsFor'))
        receipt = {
            "tool": "media.job_observe",
            "status": "succeeded",
            "data": observe_job(db, ctx, job, check_storage=False),
        }
        data = receipt["data"]
        if job.status != "succeeded" or not data["outputs"]:
            raise Conflict(msg('harness.theTaskHasNotYetProducedAnyAcceptableResults'))
        requirements = task.specification.get("output_requirements", {})
        required = requirements
        if (job.input_snapshot.get("harness_origin") or {}).get("tool") == "media.export_timeline":
            from app.modules.harness.timeline_tools import output_requirements

            required = output_requirements(job.input_snapshot, required)
        elif job.request_type == "video":
            required = video_timing.job_acceptance(run, task, job)
        refs = [r["reference"] for r in data["outputs"]]
        if task.state.get("recheck_refs") is not None and task.state["recheck_refs"] != refs:
            raise Conflict(msg("harness.recheckUnavailable"))
        prepared = prepare_validations(db, ctx, data["outputs"], expected=required)
        job_id = str(job.id)
        key = fingerprint([job_id, refs, required])
        prior = _prior_checks(task, key)

    # No DB transaction is held while decoding. Cancellation prevents publication
    # through the existing lease fence even if an external decoder finishes late.
    checks = _validate_slice(prepared, prior, _cancellation(ticket, sessions), deadline)
    with sessions() as db:
        locked = service.lock_active_attempt(db, ticket)
        if not locked:
            service.finish_attempt(
                db, ticket, locked=locked, result={"technical_checks": checks, "job_id": job_id}
            )
            db.commit()
            return
        run, task, attempt = locked
        from app.modules.harness.resources import settle_media

        ctx = service.execution_context(db, run)
        from app.modules.harness.media_tools import output_records

        # Decoding ran without a transaction. A repair may have replaced the
        # output set, or changed a formerly successful job in the meantime.
        ident = uuid.UUID(job_id)
        owned = db.scalar(
            select(GenerationJob.id)
            .where(
                GenerationJob.id == ident,
                GenerationJob.project_id == run.project_id,
                GenerationJob.created_by == run.created_by,
                GenerationJob.status == "succeeded",
            )
            .with_for_update()
        )
        if not owned:
            raise Conflict(msg("harness.unableToVerifyTheSourceOfTheResultsFor"))
        fresh = output_records(db, run.project_id, [ident]).get(ident, [])
        if (
            [r["reference"] for r in fresh] != refs or task.state.get("validation_job_id") != job_id
            or task.specification.get("output_requirements", {}) != requirements
        ):
            raise Conflict(msg("harness.theScopeOrRequirementsForDeliveryDuringTheAcceptance"))
        checks = _publish_slice(db, ticket, locked, ctx, prepared, checks, key)
        if checks is None:
            db.commit()
            return
        if "recheck_refs" not in task.state:
            settle_media(db, run, ident, outputs=fresh)
        passed = len(checks) == len(prepared) and all(c["status"] == "passed" for c in checks)
        for output, check in zip(data["outputs"][:len(checks)], checks, strict=True):
            output["technical_validation"] = check
            output["storage_accessible"] = check["status"] == "passed"
        data["materialized"] = passed
        data["technical_validated"] = passed
        data["unverified"] = (
            ["creative_quality"] if passed else ["technical_validation", "creative_quality"]
        )
        state = copy.deepcopy(task.state)
        state.pop("validation_progress", None)
        state.pop("validation_job_id", None)
        state.pop("waiting_job_id", None)
        state.pop("recheck_refs", None)
        state.pop("clip_timing", None)
        state["job_receipt"] = receipt
        state["technical_checks"] = checks
        from app.modules.harness.checkpoint import effective_steps, record

        state["steps"] = effective_steps([*state.get("steps", []), {"receipt": receipt}])[-20:]
        if passed:
            if len(checks) == 1 and (timing := video_timing.timing_notice(checks[0])):
                state["clip_timing"] = {"job_id": job_id, **timing}
            if state.get("outline", {}).get("export"):
                from app.modules.harness import assembly

                assembly.deliver(state, task, job, receipt)
            status, error = ("succeeded" if task.kind == "tool" else "queued"), None
        else:
            status, error = (
                "failed",
                {
                    "code": "TECHNICAL_VALIDATION_FAILED",
                    **validation_feedback.failure(checks[-1], index=len(checks)),
                    "retryable": False,
                    "job_id": job_id,
                },
            )
        record(state, receipt, attempt, status=status)
        service.finish_attempt(
            db, ticket, locked=locked, status=status, state=state, result=receipt, error=error
        )
        db.commit()
