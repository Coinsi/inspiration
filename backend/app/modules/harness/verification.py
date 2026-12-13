"""Deterministic result checks. A model assertion is never an artifact receipt."""

import uuid

from pydantic import ValidationError
from sqlalchemy import select

from app.core.errors import Conflict, NotFound
from app.core.localization import msg
from app.models.engineering import EngineeringChange
from app.models.generation import GenerationJob


class InvalidArtifactSelection(Conflict):
    """Only a model-supplied selector is invalid. No authorization or media check failed."""


class ArtifactValidationRequired(Conflict):
    def __init__(self, outputs):
        super().__init__("交付文件需要按本步骤的要求进行技术检查")
        self.references = [output["reference"] for output in outputs]


def job_result(db, ctx, job_id):
    job = db.get(GenerationJob, uuid.UUID(str(job_id)), populate_existing=True)
    if not job or job.project_id != ctx.project.id:
        raise Conflict(msg('harness.theGenerationTaskDoesNotBelongToTheCurrentProject'))
    from app.modules.harness.media_tools import observe_job

    return observe_job(db, ctx, job, check_storage=False)


def echoes_saved_resources(state, requested):
    """Recognize a verbatim copy of the last user-approved project locators.

    These links are already presented separately by the conversation. They
    cannot establish delivery, technical validity or adoption of any media.
    """
    if not requested:
        return False
    decision = state.get("review_decision") or {}
    applied = decision.get("applied")
    return (
        decision.get("decision") == "approve_tool"
        and isinstance(applied, dict) and applied.get("status") == "saved"
        and requested == applied.get("resources")
        and requested == state.get("saved_resources", [])[-len(requested):]
        and all(
            isinstance(item.get("kind"), str) and item["kind"] != "generation"
            and isinstance(item.get("id"), str) and item["id"] for item in requested
        )
    )


def _select_artifacts(available, requested):
    from app.modules.harness.context import ContextReference

    if not requested:
        return list(available.values())
    selected = {}
    for item in requested:
        try:
            ref = ContextReference.model_validate(item.get("reference", item))
        except (ValidationError, AttributeError):
            raise InvalidArtifactSelection(
                msg("harness.theDeliveryOptionsMustIncludeAFixedGeneratedRecordId")
            ) from None
        if (
            ref.kind != "generation"
            or not ref.expected_blob_hash
            or ref.start_ms is not None
            or ref.region is not None
        ):
            raise InvalidArtifactSelection(
                msg("harness.theDeliveryOptionsMustReferenceTheCompleteAndFinalized")
            )
        key = (str(ref.id), ref.expected_blob_hash)
        if key not in available:
            raise InvalidArtifactSelection(
                msg("harness.theSelectedDeliverableIsNotPartOfTheActual")
            )
        selected[key] = available[key]
    return list(selected.values())


def artifact_outputs(db, ctx, receipts, artifact_refs=None):
    """Resolve selected immutable output identities using real successful jobs."""
    from app.modules.generation.jobs import available_targets
    from app.modules.harness.checkpoint import link_key
    from app.modules.harness.media_tools import output_records

    available, ids = {}, {}
    for receipt in receipts:
        link = link_key(receipt)
        if link and link[0] == "job":
            ids[uuid.UUID(link[1])] = None
    if ids:
        rows = db.execute(
            select(
                GenerationJob.id,
                GenerationJob.status,
                GenerationJob.created_by,
                GenerationJob.target_type,
                GenerationJob.target_id,
            ).where(
                GenerationJob.id.in_(ids.keys()),
                GenerationJob.project_id == ctx.project.id,
            )
        ).all()
        if len(rows) != len(ids):
            raise Conflict(msg("harness.theGenerationTaskDoesNotBelongToTheCurrentProject"))
        # Project members may inspect one another's job history. Match the
        # owner rule used by the scheduler and chat when claiming a delivery.
        rows = [row for row in rows if row.created_by == ctx.user.id]
        targets = available_targets(db, ctx.project.id, rows)
        successful = []
        for row in rows:
            if (row.target_type, row.target_id) not in targets:
                raise NotFound(msg("generation.theTargetDoesNotExist"))
            if row.status == "succeeded":
                successful.append(row.id)
        outputs = output_records(db, ctx.project.id, successful)
        for job_id in ids:
            records = outputs.get(job_id, [])
            if all(r["record_ready"] for r in records):
                for output in records:
                    ref = output["reference"]
                    available[(ref["id"], ref["expected_blob_hash"])] = output
    # A finish-only retry may correct the selection of a real file. With no
    # completed, verified source it cannot produce one and must stop here.
    if not available:
        raise Conflict(msg('harness.thereAreNoResultsFromActualProductTestingSubmitting'))
    return _select_artifacts(available, artifact_refs)


def verify_output(
    db,
    ctx,
    expected,
    receipts,
    *,
    work_id=None,
    requirements=None,
    artifact_refs=None,
    validation_receipts=None,
):
    if artifact_refs and expected != "artifact":
        raise InvalidArtifactSelection(msg('harness.onlyDuringTheActualProductDeliveryStepsCanYou'))
    if expected == "reply":
        return []
    verified = []
    candidates = {}
    for receipt in receipts:
        data = receipt.get("data")
        if receipt.get("status") != "succeeded" or not isinstance(data, dict):
            continue
        if expected == "observation" and receipt.get("tool") == "media.inspect":
            if data.get("coverage"):
                verified.append({"kind": "media_observation", "coverage": data["coverage"]})
        elif expected == "observation":
            from app.modules.tools.capabilities import get_capability

            if get_capability(receipt.get("tool")).effect == "read":
                verified.append(
                    {"kind": "tool_observation", "tool": receipt["tool"], "content_verified": False}
                )
        if (
            expected == "candidate"
            and receipt.get("tool")
            in {"engineering.propose", "engineering.compose", "engineering.selective_edit"}
            and (data.get("id") or data.get("change_id"))
        ):
            candidates[uuid.UUID(str(data.get("change_id") or data["id"]))] = None
    if candidates and work_id:
        changes = {
            change.id: change
            for change in db.execute(
                select(
                    EngineeringChange.id, EngineeringChange.base_revision,
                    EngineeringChange.fingerprint,
                ).where(
                    EngineeringChange.id.in_(candidates.keys()),
                    EngineeringChange.work_id == uuid.UUID(str(work_id)),
                    EngineeringChange.status != "rejected",
                )
            )
        }
        verified.extend(
            {
                "kind": "engineering_candidate", "id": str(ident),
                "base_revision": changes[ident].base_revision,
                "fingerprint": changes[ident].fingerprint,
            }
            for ident in candidates if ident in changes
        )
    if expected == "artifact":
        from app.modules.harness.technical_validation import prepare_validations, receipt_matches

        # Select only from freshly resolved receipts BEFORE applying final-film
        # requirements; intermediate pictures/audio are not the selected film.
        outputs = artifact_outputs(db, ctx, receipts, artifact_refs)
        missing = False
        inputs = prepare_validations(db, ctx, outputs, expected=requirements, delivery=True)
        for output, prepared in zip(outputs, inputs, strict=True):
            check = next(
                (r for r in validation_receipts or [] if receipt_matches(prepared, r)),
                prepared.cached_receipt,
            )
            if check is None:
                missing = True
                continue
            if check["status"] != "passed":
                raise Conflict(msg('harness.theSelectedDeliveryFileHasNotPassedTheComprehensive'))
            verified.append({**output, "technical_validation": check})
        if missing:
            raise ArtifactValidationRequired(outputs)
    if not verified:
        raise Conflict(msg('harness.thereAreNoResultsFromActualProductTestingSubmitting'))
    return verified
