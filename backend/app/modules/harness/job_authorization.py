"""Live authorization at production job side-effect boundaries.

Snapshots preserve intent, not permission. No agent kernel or in-memory role is
trusted here. The helper reads metadata only and never commits, invokes providers,
creates resources, or adopts outputs. Callers release reads before slow I/O.
"""

import uuid
from types import SimpleNamespace

from app.core.errors import Conflict, Forbidden
from app.core.localization import msg
from app.core.permissions import require
from app.models.asset import Asset
from app.models.creation import Creation
from app.models.engineering import EngineeringChange
from app.models.harness import ProductionRun, ProductionTask
from app.models.shot import Shot
from app.models.timeline import Timeline
from app.models.work import CreativeWork
from app.modules.harness.context import revalidate_context

_TARGETS = {
    "asset": Asset,
    "creation": Creation,
    "shot": Shot,
    "timeline": Timeline,
    "work": CreativeWork,
}
_EFFECTS = {
    "media.generate": "generate",
    "media.process": "candidate",
    "media.export_timeline": "preview",
    "engineering.preview": "preview",
}


def _target(db, ctx, kind, ident):
    cls = _TARGETS.get(kind)
    row = db.get(cls, ident, populate_existing=True) if cls else None
    if not row or row.project_id != ctx.project.id or getattr(row, "deleted_at", None):
        raise Forbidden(msg('harness.productionObjectivesAreNoLongerAvailableExecutionHasBeen'))
    return row


def _references(db, ctx, pins):
    """One live read per kind. Never collapse two hashes for the same source."""
    from app.modules.harness import media_context
    from app.modules.harness.context import ContextReference

    refs = []
    for kind, ident, blob_hash in dict.fromkeys(pins):
        if kind not in {"generation", "media_version", "attachment"}:
            raise Forbidden(msg("harness.theProductionTaskLacksVerifiableFixedMediaSources"))
        if not blob_hash:
            raise Forbidden(msg("harness.theProductionTaskLacksADetailedMediaSummary"))
        refs.append(ContextReference(kind=kind, id=ident, expected_blob_hash=blob_hash))
    # ctx was freshly authorized by validate_job. The queries scope soft-deleted
    # identities, generation targets, attachment owners and refresh all blob metadata.
    sources = media_context._sources(db, ctx, refs)
    for ref in refs:
        if ref.kind == "generation" and (source := sources.get((ref.kind, ref.id))):
            if not source[1]:
                raise Forbidden(
                    msg("harness.productionObjectivesAreNoLongerAvailableExecutionHasBeen")
                )
        media_context._resolve(db, ctx, ref, sources=sources)


class SubmissionPaused(Exception):
    """The unsubmitted job remains in the durable queue until the run resumes."""


def _run(db, ctx, job, snapshot, origin, tool, *, receiving):
    if not origin.get("run_id") and not origin.get("task_id"):
        # Local deterministic tools retain their ordinary non-agent business API.
        if tool != "media.process" or job.provider != "local":
            raise Forbidden(
                msg("harness.theProductionTaskLacksASustainableAccountabilityForExecution")
            )
        return
    run = db.get(
        ProductionRun,
        uuid.UUID(str(origin.get("run_id"))),
        populate_existing=True,
        with_for_update=not receiving and tool == "media.generate",
    )
    task = db.get(ProductionTask, uuid.UUID(str(origin.get("task_id"))), populate_existing=True)
    if (
        not run
        or not task
        or task.run_id != run.id
        or run.created_by != ctx.user.id
        or run.project_id != ctx.project.id
        or (not receiving and run.status in {"canceled", "superseded", "failed", "succeeded"})
        or (not receiving and task.status in {"canceled", "superseded", "failed", "succeeded"})
        or (origin.get("plan_revision") is not None and task.revision != origin["plan_revision"])
    ):
        raise Forbidden(msg('harness.theProductionTaskHasBeenCanceledOrItsAttribution'))
    if (
        not receiving
        and (tool == "media.generate" or (job.provider == "local" and job.status == "submitted"))
        and (run.status == "paused" or run.context.get("guidance_pending"))
    ):
        raise SubmissionPaused()
    if not receiving and _EFFECTS[tool] not in run.policy.get("effects", []):
        raise Forbidden(msg('harness.thisProductionNoLongerGrantsAuthorizationForThisTool'))
    allowed = task.specification.get("allowed_tools")
    if not receiving and allowed is not None and tool not in allowed:
        raise Forbidden(msg('harness.thisWorkflowNoLongerAllowsTheExecutionOfThis'))
    work_id = snapshot.get("engineering_work_id") or snapshot.get("work_id")
    if job.target_type == "work":
        work_id = str(job.target_id)
    if not receiving and run.work_id and str(run.work_id) != str(work_id):
        raise Forbidden(msg('harness.theProductionTaskIsNoLongerConsideredAnAuthorized'))
    if tool == "media.export_timeline":
        from app.modules.harness.timeline_tools import validate_render

        validate_render(db, ctx, run, job, snapshot, origin["request_key"])
    if tool == "media.generate":
        from app.modules.harness import compiled_plans
        from app.modules.harness.plan_contracts import generation_allowed

        if not receiving and not generation_allowed(run, task):
            raise Forbidden(msg("harness.generationPlanRequired"))
        if not receiving:
            compiled_plans.check_destination(run, task, job.target_type, job.target_id)
        compiled_plans.validate_job(db, ctx, task, job, snapshot, receiving=receiving)
        entry = run.context.get("budget_reservations", {}).get(str(origin["request_key"]))
        if not entry or entry.get("job_id") != str(job.id):
            raise Forbidden(msg('harness.theTaskRequiresACostReservationThatIsConsistent'))
    limits = snapshot.get("harness_resource_limits") or {}
    if limits:
        entry = run.context.get("resource_reservations", {}).get(limits.get("reservation_key"))
        if (
            not entry
            or entry.get("job_id") not in {None, str(job.id)}
            or entry.get("reserved", {}).get("output_storage_bytes") != limits.get("output_bytes")
        ):
            raise Forbidden(msg('harness.resourceReservationForTheProductionTaskHasExpired'))
    return task


def _engineering_sources(db, ctx, snapshot):
    from app.modules.engineering.documents import closure

    work_id = uuid.UUID(str(snapshot["engineering_work_id"]))
    _target(db, ctx, "work", work_id)
    change = db.get(
        EngineeringChange, uuid.UUID(str(snapshot["engineering_change_id"])), populate_existing=True
    )
    if not change or change.work_id != work_id or change.status == "rejected":
        raise Forbidden(msg('harness.theProjectCandidateIsNoLongerAvailableRenderingAnd'))
    sources = list(change.snapshot.get("resources", []))
    if change.snapshot.get("manifest_ref"):
        sources.extend(
            node["payload"]
            for node in closure(db, work_id, change.snapshot["manifest_ref"])
            if node["kind"] == "resource"
        )
    kinds = {"library": "media_version", "generation": "generation"}
    pins = [
        (kinds.get(item["source_kind"]), item["source_id"], item["blob_hash"]) for item in sources
    ]
    # Legacy editable timeline documents also freeze their generation references.
    if snapshot.get("operation") == "render":
        opts = snapshot.get("options", {})
        for item in [*snapshot.get("clips", []), *opts.get("audio", []), *opts.get("visuals", [])]:
            if item.get("generation_id"):
                pins.append(("generation", item["generation_id"], item.get("blob_hash")))
    _references(db, ctx, pins)


def validate_job(db, job, snapshot=None, *, phase="submit"):
    """Revalidate an application-owned job before provider, CAS and publication.

    Accepted paid work may finish into an unselected immutable candidate after
    plan cancellation/supersession. Live actor or source revocation still forbids
    CAS and publication; no current task/engineering selection is advanced here.
    Legacy jobs without harness_origin keep their
    existing API behavior; malformed new provenance is rejected, not bypassed.
    """
    snapshot = snapshot if snapshot is not None else job.input_snapshot or {}
    if "harness_origin" not in snapshot:
        return
    origin = snapshot["harness_origin"]
    if not isinstance(origin, dict) or not origin.get("request_key"):
        raise Forbidden(msg('harness.invalidProductionTaskExecutionSource'))
    uuid.UUID(str(origin["request_key"]))
    tool = origin.get("tool", "media.generate")
    if tool not in _EFFECTS:
        raise Forbidden(msg('harness.theSourceOfTheProductionTaskToolsIsNot'))
    ctx = revalidate_context(
        db,
        SimpleNamespace(
            project=SimpleNamespace(id=job.project_id), user=SimpleNamespace(id=job.created_by)
        ),
    )
    permission = {
        "engineering.preview": "engineering.edit", "media.export_timeline": "timeline.edit"
    }
    require(ctx.role, permission.get(tool, "generation.trigger"))
    if tool == "media.process":
        require(ctx.role, "engineering.edit")
    _target(db, ctx, job.target_type, job.target_id)
    if phase not in {"submit", "receipt", "resume"}:
        raise Forbidden(msg('harness.unknownProductionExecutionStage'))
    receiving = phase != "submit"
    if receiving and (
        tool != "media.generate" or job.provider == "local" or not job.external_job_id
    ):
        raise Forbidden(msg('harness.onlyGenerationTasksThatHaveObtainedTheUpstreamHandleCan'))
    if phase == "resume":
        from app.modules.harness.recovery_tools import validate_resume_guard

        if not (job.routing_state or {}).get("harness_receipt_recovery"):
            raise Forbidden(msg('harness.oldTasksAreRestoredWithAClearAuthorizationTo'))
        validate_resume_guard(db, job)
    task = _run(db, ctx, job, snapshot, origin, tool, receiving=receiving)
    if tool == "media.export_timeline":
        return ctx  # validate_render authenticated all tracks against the render reservation.
    if tool == "media.process":
        if job.provider != "local" or snapshot.get("operation") not in {
            "refine",
            "video_frames",
            "video_trim",
            "video_audio",
        }:
            raise Forbidden(
                msg("harness.theLocalProcessingTaskCannotSwitchToUnauthorizedOperations")
            )
        ref = snapshot.get("source_reference", {})
        if ref.get("expected_blob_hash") != snapshot.get("source_blob"):
            raise Conflict(
                msg("harness.handleInconsistenciesBetweenTheSourceFileAndFixedReferences")
            )
        _references(db, ctx, [(ref.get("kind"), ref.get("id"), ref.get("expected_blob_hash"))])
    elif tool == "engineering.preview":
        if job.provider != "local" or snapshot.get("operation") not in {
            "render",
            "engineering_image",
            "engineering_render",
        }:
            raise Forbidden(
                msg("harness.engineeringPreviewCannotBeSwitchedToUnauthorizedOperationOr")
            )
        _engineering_sources(db, ctx, snapshot)
    else:
        if job.provider == "local" or snapshot.get("operation", "generate") not in {
            "generate", "inpaint"
        }:
            raise Forbidden(msg('harness.theMediaGenerationTaskCannotBeSwitchedToUnauthorized'))
        sources, refs = snapshot.get("reference_sources", []), snapshot.get("references", [])
        if len(sources) != len(refs):
            raise Forbidden(msg('harness.generateReferentialMaterialMissingVerifiableFixedSources'))
        spec = task.specification
        checked_story = (
            (spec.get("target_binding") or {}).get("story")
            or (spec.get("contract", {}).get("preflight") or {}).get("story")
        )
        _generation_sources(db, ctx, snapshot, sources, refs, checked_story=checked_story)
    return ctx


def _generation_sources(db, ctx, snapshot, sources, refs, *, checked_story=None):
    """Validate the full reference set once per side-effect boundary."""
    from sqlalchemy import select

    from app.models.storage import Blob
    from app.modules.generation.references import Reference, resolve_many

    selected, expected, assets = [], [], {}
    canvas = snapshot.get("canvas_origin")
    for source, ref in zip(sources, refs, strict=True):
        role = ref.get("role", "reference")
        if canvas and role == "ref":
            role = "reference"  # legacy explicit source_generation_id
        if source.get("role", "reference") != role:
            raise Conflict(msg("harness.thePurposeOfTheReferenceMaterialsDoesNotMatch"))
        if not ref.get("blob_hash"):
            raise Forbidden(msg("harness.theProductionTaskLacksADetailedMediaSummary"))
        # Only the server's shot compiler may supply an asset reference. The
        # binding above covers the exact source and bytes, including pinned
        # versions which may differ from the current project cover.
        if checked_story and source.get("shot_asset_id") and role == "reference":
            continue
        if canvas and source.get("asset_id") and role == "reference":
            assets.setdefault(uuid.UUID(source["asset_id"]), set()).add(ref["blob_hash"])
        else:
            selected.append(Reference.model_validate(source))
            expected.append(ref)
    if assets:
        pinned = dict(db.execute(
            select(Asset.id, Asset.representative_blob_hash)
            .join(Blob, Blob.hash == Asset.representative_blob_hash)
            .where(
                Asset.project_id == ctx.project.id, Asset.id.in_(assets),
                Asset.deleted_at.is_(None), Blob.mime.like("image/%"), Blob.size_bytes > 0,
            )
        ).all())
        if any({pinned.get(ident)} != hashes for ident, hashes in assets.items()):
            raise Conflict(msg("canvas.inputsChanged"))
    media = resolve_many(
        db,
        ctx.project.id,
        selected,
        user_id=ctx.user.id,
        allow_audio=snapshot.get("request_type") == "video",
    )
    if any(
        item["blob_hash"] != ref["blob_hash"] or item["kind"] != ref.get("kind", "image")
        for item, ref in zip(media, expected, strict=True)
    ):
        raise Conflict(msg("harness.theMaterialContentDoesNotMatchTheFixedReferenceAnd"))
