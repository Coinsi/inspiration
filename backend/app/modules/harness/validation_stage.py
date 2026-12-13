"""Technical delivery worker: detached decoding, then lease-fenced publication."""

import copy
import uuid

from sqlalchemy import select

from app.core.errors import Conflict
from app.core.localization import msg
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.modules.harness import service
from app.modules.harness.error_copy import error_fields
from app.modules.harness.technical_validation import (
    prepare_validations,
    record_validations,
    validate_prepared,
)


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


def execute_finish_validation(ticket, sessions):
    """Validate a fixed final selection against its coordinator's requirements."""
    from app.modules.harness.evidence import collect_receipts
    from app.modules.harness.schemas import FinishAction
    from app.modules.harness.verification import artifact_outputs

    with sessions() as db:
        run = db.get(ProductionRun, uuid.UUID(ticket["run_id"]))
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        ctx = service.execution_context(db, run)
        request = copy.deepcopy(task.state["validation_finish"])
        action = FinishAction.model_validate(request["action"])
        if request["requirements"] != task.specification.get("output_requirements", {}):
            raise Conflict(
                msg("harness.deliveryAndAcceptanceRequirementsHaveChangedPleaseReconfirmThe")
            )
        receipts = collect_receipts(db, run, task, jobs_only=True)
        outputs = artifact_outputs(db, ctx, receipts, action.artifacts)
        prepared = prepare_validations(
            db, ctx, outputs, expected=request["requirements"], delivery=True
        )
        prior = task.state.get("finish_technical_checks", [])

    canceled = _cancellation(ticket, sessions)
    checks = [
        validate_prepared(
            item,
            prior_receipt=next((r for r in prior if r.get("blob_hash") == item.blob_hash), None),
            canceled=canceled,
        )
        for item in prepared
    ]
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
        artifact_outputs(db, ctx, receipts, action.artifacts)
        checks = record_validations(db, ctx, prepared, checks)
        passed = all(check["status"] == "passed" for check in checks)
        state = copy.deepcopy(task.state)
        state.pop("validation_finish", None)
        state["finish_technical_checks"] = checks
        if passed:
            # Replay is persisted: after a crash or pause no model has to repeat
            # its choice, and Finish still performs the creative/human gates.
            state["pending_action"] = action.model_dump(mode="json")
        error = (
            None
            if passed
            else {
                "code": "TECHNICAL_VALIDATION_FAILED",
                **error_fields(msg("worker.TECHNICAL_VALIDATION_FAILED.delivery")),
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


def execute_validation(ticket, sessions):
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
        required = task.specification.get("output_requirements", {})
        if (job.input_snapshot.get("harness_origin") or {}).get("tool") == "media.export_timeline":
            from app.modules.harness.timeline_tools import output_requirements

            required = output_requirements(job.input_snapshot, required)
        elif job.request_type == "video":
            from app.modules.harness import video_timing

            required = video_timing.acceptance(
                job.request_type, job.input_snapshot.get("provider_params") or {}, required
            )
        prepared = prepare_validations(db, ctx, data["outputs"], expected=required)
        job_id = str(job.id)

    # No DB transaction is held while decoding. Cancellation prevents publication
    # through the existing lease fence even if an external decoder finishes late.
    canceled = _cancellation(ticket, sessions)
    checks = [validate_prepared(item, canceled=canceled) for item in prepared]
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
        if [r["reference"] for r in fresh] != [r["reference"] for r in data["outputs"]]:
            raise Conflict(msg("harness.theScopeOrRequirementsForDeliveryDuringTheAcceptance"))
        settle_media(db, run, ident, outputs=fresh)
        checks = record_validations(db, ctx, prepared, checks)
        passed = all(check["status"] == "passed" for check in checks)
        for output, check in zip(data["outputs"], checks, strict=True):
            output["technical_validation"] = check
            output["storage_accessible"] = check["status"] == "passed"
        data["materialized"] = passed
        data["technical_validated"] = passed
        data["unverified"] = (
            ["creative_quality"] if passed else ["technical_validation", "creative_quality"]
        )
        state = copy.deepcopy(task.state)
        state.pop("validation_job_id", None)
        state.pop("waiting_job_id", None)
        state["job_receipt"] = receipt
        state["technical_checks"] = checks
        from app.modules.harness.checkpoint import effective_steps, record

        state["steps"] = effective_steps([*state.get("steps", []), {"receipt": receipt}])[-20:]
        if passed:
            if state.get("outline", {}).get("export"):
                from app.modules.harness import assembly

                assembly.deliver(state, task, job, receipt)
            status, error = ("succeeded" if task.kind == "tool" else "queued"), None
        else:
            status, error = (
                "failed",
                {
                    "code": "TECHNICAL_VALIDATION_FAILED",
                    **error_fields(msg("worker.TECHNICAL_VALIDATION_FAILED.result")),
                    "retryable": False,
                    "job_id": job_id,
                },
            )
        record(state, receipt, attempt, status=status)
        service.finish_attempt(
            db, ticket, locked=locked, status=status, state=state, result=receipt, error=error
        )
        db.commit()
