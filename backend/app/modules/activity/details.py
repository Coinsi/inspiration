"""User-facing results and recovery affordances; existing commands enforce permissions."""

import uuid
from urllib.parse import quote

from sqlalchemy import select

from app.core.errors import AppError, NotFound
from app.core.localization import display, label_ref, msg, render_labels
from app.core.permissions import can
from app.models.agent import AgentRun
from app.models.canvas import CanvasRun
from app.models.conversation import Conversation, ConversationMessage
from app.models.identity import AuditLog
from app.models.library import LibraryMedia, MediaVersion
from app.models.media_index import MediaIndex
from app.models.media_processing import MediaProcessingRun
from app.models.narrative import CreativeToolTask, ScriptGenerationTask
from app.models.transcription import TranscriptionRun
from app.modules.activity.catalog import queries

MODELS = {
    "agent": AgentRun,
    "canvas": CanvasRun,
    "import": MediaVersion,
    "index": MediaIndex,
    "processing": MediaProcessingRun,
    "transcription": TranscriptionRun,
    "creative": CreativeToolTask,
    "adaptation": ScriptGenerationTask,
}
LABELS = {
    "pause": label_ref("activity.pause"),
    "resume": label_ref("activity.resume"),
    "cancel": label_ref("activity.stop"),
    "retry": label_ref("activity.retryUnfinished"),
}


def object_links(db, ctx, targets):
    """Fetch display fields only, with the same isolation as the object readers."""
    from app.models.asset import Asset
    from app.models.narrative import Chapter, Novel, Scene, Script
    from app.models.setting import Setting
    from app.models.shot import Shot

    models = {
        "script": Script,
        "shot": Shot,
        "asset": Asset,
        "scene": Scene,
        "chapter": Chapter,
        "setting": Setting,
    }
    keys, grouped = [], {}
    for kind, raw in targets:
        try:
            key = (kind, uuid.UUID(str(raw)))
            if kind in models:
                grouped.setdefault(kind, set()).add(key[1])
            else:
                key = None
        except (ValueError, TypeError):
            key = None
        keys.append(key)
    links = {}
    root = f"/projects/{ctx.project.id}"
    for kind, ids in grouped.items():
        model = models[kind]
        fields = [
            getattr(model, name) for name in ("id", "title", "name", "code") if hasattr(model, name)
        ]
        if kind == "scene":
            fields.append(Scene.script_id)
        query = select(*fields).where(model.id.in_(ids))
        if kind == "chapter":
            query = query.join(Novel).where(
                Novel.project_id == ctx.project.id, Novel.deleted_at.is_(None)
            )
        else:
            query = query.where(model.project_id == ctx.project.id)
            if hasattr(model, "deleted_at"):
                query = query.where(model.deleted_at.is_(None))
        for obj in db.execute(query):
            path = {
                "script": f"/scripts/{obj.id}",
                "shot": f"/shots?shot={obj.id}",
                "asset": f"/assets/{obj.id}",
                "scene": f"/scripts/{getattr(obj, 'script_id', '')}",
            }.get(kind)
            links[kind, obj.id] = {
                "label": getattr(obj, "title", None)
                or getattr(obj, "name", None)
                or getattr(obj, "code", kind),
                "path": root + path if path else None,
            }
    unavailable = {"label": display("activity.objectUnavailable"), "path": None}
    return [links.get(key, unavailable) for key in keys]


def object_link(db, ctx, kind, object_id):
    return object_links(db, ctx, [(kind, object_id)])[0]


def history(db, ctx, target_id):
    # Never expose raw audit details (provider configuration may contain sensitive data).
    labels = {
        "agent.approve": display('activity.approvedProposal'),
        "agent.reject": display('activity.theProposalWasRejected'),
        "agent.pause": display('activity.paused'),
        "agent.resume": display('activity.resumed'),
        "agent.cancel": display('activity.stopped'),
        "canvas.pause": display('activity.paused'),
        "canvas.resume": display('activity.resumed'),
        "canvas.retry": display('activity.failedToRetryFailedNodes'),
        "canvas.cancel": display('activity.stopped'),
        "transcription.edit": display('activity.savedSubtitlesDraft'),
        "transcription.publish": display('activity.subtitlesHaveBeenPublishedForRetrieval'),
        "transcription.retry": display('activity.continuedTranscription'),
        "transcription.cancel": display('activity.transcriptionStopRequested'),
        "library.processing.retry": display('activity.processingRetried'),
        "library.processing.cancel": display('activity.processingStopRequested'),
        "library.retry": display('activity.importRetried'),
    }
    rows = db.execute(
        select(AuditLog.id, AuditLog.action, AuditLog.created_at)
        .where(
            AuditLog.project_id == ctx.project.id,
            AuditLog.target_id == target_id,
            AuditLog.action.in_(labels),
        )
        .order_by(AuditLog.created_at.desc(), AuditLog.id.desc())
        .limit(31)
    ).all()
    return [
        {"id": str(a.id), "label": labels[a.action], "at": a.created_at} for a in rows[:30]
    ], len(rows) > 30


def detail(db, ctx, kind, task_id):
    if kind not in MODELS:
        raise NotFound(msg('activity.taskNotFound'))
    q = queries(ctx)[kind]
    model = MODELS[kind]
    row = db.execute(q.where(model.id == task_id)).mappings().first()
    if not row:
        raise NotFound(msg('activity.taskNotFound'))
    run = db.get(model, task_id)
    root = f"/projects/{ctx.project.id}"
    result = {
        "summary": dict(row),
        "source": None,
        "result_note": "",
        "scope": [],
        "actions": [],
        "changes": [],
        "children": [],
        "progress": None,
        "recovery_note": "",
    }
    if kind in ("creative", "adaptation"):
        from app.modules.activity.story import fill_detail

        fill_detail(db, ctx, run, result)
        return result
    result["history"], result["more_history"] = history(db, ctx, task_id)

    def action(name, path, payload=None, note=""):
        result["actions"].append(
            {
                "name": name,
                "label": render_labels(LABELS[name]),
                "path": root + path,
                "payload": payload,
                "note": note,
            }
        )

    child_ids = []

    def child(job_id):
        try:
            child_ids.append(uuid.UUID(str(job_id)))
        except (TypeError, ValueError):
            return

    if kind == "agent":
        from app.modules.agent.service import owner

        try:
            owner(ctx, run)
            editable = True
        except AppError:
            editable = False
        message = db.scalar(
            select(ConversationMessage)
            .where(
                ConversationMessage.execution_kind == "project_agent",
                ConversationMessage.execution_id == run.id,
            )
            .limit(1)
        )
        resumable = True
        if message:
            conversation = db.get(Conversation, message.conversation_id)
            result["source"] = {
                "label": display('activity.backToConversation'),
                "path": f"{root}/workbench?conversation={conversation.id}",
            }
            newer = db.scalar(
                select(ConversationMessage.id)
                .where(
                    ConversationMessage.conversation_id == conversation.id,
                    ConversationMessage.ordinal > message.ordinal,
                )
                .limit(1)
            )
            resumable = not conversation.archived_at and not newer
        else:
            result["source"] = {
                "label": display("activity.viewRunAndReview"),
                "path": f"{root}/agent?run={run.id}",
            }
        result["result_note"] = run.result or (
            display('activity.proposedToWaitForConfirmationHasNotBeenApplied')
            if run.status == "waiting_review"
            else display('activity.theRecordingIsSavedTheCompletedResponseWillBe')
        )
        changes = [
            step.get("arguments") or {}
            for step in run.steps
            if step.get("tool") == "object.propose_edit"
        ]
        links = object_links(
            db, ctx, [(t.get("target_type"), t.get("target_id")) for t in [*run.scope, *changes]]
        )
        result["scope"] = links[: len(run.scope)]
        change_links = iter(links[len(run.scope) :])
        result["recovery_note"] = display(
            "activity.continuingWillPreserveTheCompletedStepsStoppingATask"
        )
        if not resumable:
            result["recovery_note"] = (
                display('activity.thisIsAnOldTaskOrArchivedConversationPlease')
            )
        for step in run.steps:
            if step.get("job_id"):
                child(step["job_id"])
            if step.get("tool") != "object.propose_edit":
                continue
            args = step.get("arguments") or {}
            preview = step.get("result") or {}
            result["changes"].append(
                {
                    "id": step["id"],
                    "label": args.get("summary") or display('activity.contentModification'),
                    "state": "applied"
                    if step.get("decision") == "approve" and step.get("applied")
                    else "rejected"
                    if step.get("decision") == "reject"
                    else "proposed",
                    "target": next(change_links),
                    "before": preview.get("before"),
                    "after": preview.get("after"),
                }
            )
        if editable:
            for name, states in (
                ("pause", ("queued", "thinking", "running", "waiting_job")),
                (
                    "cancel",
                    ("queued", "thinking", "running", "waiting_job", "waiting_review", "paused"),
                ),
            ):
                if run.status in states:
                    action(
                        name,
                        f"/agent/runs/{run.id}/control",
                        {"action": name},
                        display("activity.theCloudRequestsThatHaveBeenIssuedMayStill")
                        if name == "cancel"
                        else "",
                    )
            if (
                resumable
                and run.engine != "external"
                and run.status in ("paused", "failed")
                and run.turns < run.max_turns
            ):
                action(
                    "resume",
                    f"/agent/runs/{run.id}/control",
                    {"action": "resume"},
                    display('activity.continueFromTheSavedLocationSubsequentModelCallsMay'),
                )
            elif resumable and run.status in ("paused", "failed") and run.turns >= run.max_turns:
                result["recovery_note"] = (
                    display('activity.thisExecutionStepHasBeenUsedUpPleaseReturn')
                )
    elif kind == "canvas":
        result["source"] = {
            "label": display("activity.backToCanvas"),
            "path": f"{root}/canvas?canvas={run.canvas_id}",
        }
        result["result_note"] = (
            display('activity.runOnCanvasVersionRevisionNodeOutputsAreSaved', revision=run.revision)
        )
        result["scope"] = [
            {
                "label": display("activity.thisCanvasVersionRevision", revision=run.revision),
                "path": result["source"]["path"],
            }
        ]
        result["progress"] = {
            "completed": sum(s.get("status") == "succeeded" for s in run.steps.values()),
            "total": len(run.steps),
        }
        result["recovery_note"] = display(
            "activity.retryOnlyReExecutesFailedNodesWhileRetainingSuccessful"
        )
        for step in run.steps.values():
            if step.get("job_id"):
                child(step["job_id"])
            for previous in step.get("previous_jobs", []):
                child(previous)
        if run.snapshot.get("agent_run_id"):
            result["recovery_note"] = display("canvas.chatControl")
        elif can(ctx.role, "generation.trigger"):
            for name, states in {
                "pause": ("running",),
                "resume": ("paused",),
                "cancel": ("running", "paused", "failed"),
                "retry": ("failed",),
            }.items():
                if run.status in states:
                    action(
                        name,
                        f"/canvases/{run.canvas_id}/runs/{run.id}/control",
                        {"action": name},
                        display('activity.generationCharges'),
                    )
    else:
        version = run if kind == "import" else db.get(MediaVersion, run.version_id)
        media = db.get(LibraryMedia, version.media_id)
        result["source"] = {
            "label": display('activity.viewAssetHistory'),
            "path": f"{root}/materials?media={media.id}&version={version.id}&return="
            + quote(f"{root}/tasks?kind={kind}&task={task_id}", safe=""),
        }
        result["scope"] = [
            {
                "label": display(
                    "activity.nameVersionOrdinal", name=media.name, ordinal=version.ordinal
                ),
                "path": result["source"]["path"],
            }
        ]
        editable = can(ctx.role, "asset.edit") and media.deleted_at is None
        result["recovery_note"] = display('activity.theProcessedResultIsTheDesignatedVersionOfThis')
        if kind == "transcription":
            result["source"] = {
                "label": display('activity.viewCaptionDraft'),
                "path": f"{root}/transcriptions?version={version.id}&run={run.id}",
            }
            result["result_note"] = (
                (
                    display('activity.theSubtitlesHaveBeenPublishedForRetrieval')
                    if run.published_revision == run.revision
                    else display('activity.theSubtitlesAreStoredInATranscriptionDraftThey')
                )
                if run.status == "ready"
                else display('activity.completedSegmentsWillBeRetainedAndFailedOnesCan')
            )
            if editable:
                if run.status in ("queued", "processing") and not run.cancel_requested:
                    action("cancel", f"/transcriptions/{run.id}/control", {"action": "cancel"})
                if run.status in ("failed", "canceled"):
                    action("retry", f"/transcriptions/{run.id}/control", {"action": "retry"})
        elif kind == "processing":
            result["result_note"] = (
                display('activity.theRemoteCleanupResultsAreStoredInTheMaterial')
                if run.operation == "delete"
                else display('activity.thePreviewOrIndexIsStoredInTheMaterial')
            )
            if editable:
                if run.status == "failed":
                    action("retry", f"/library/processing/runs/{run.id}/retry")
                if (
                    run.operation != "delete"
                    and run.status in ("queued", "processing", "waiting")
                    and not run.cancel_requested
                ):
                    action("cancel", f"/library/processing/runs/{run.id}/cancel")
        elif kind == "index":
            result["result_note"] = (
                display('activity.theImageIndexBelongsToThisVersionItWill')
            )
            if editable and run.status in ("queued", "processing") and not run.cancel_requested:
                action("cancel", f"/library/indices/{run.id}/cancel")
            if editable and run.status in ("failed", "canceled"):
                action(
                    "retry",
                    f"/library/versions/{version.id}/index",
                    note=display('activity.continueWithTheCurrentIndexModelOrCreateA'),
                )
        else:
            result["result_note"] = (
                display('activity.theOriginalFileAndPreviewAreStoredInThe')
            )
            if editable and run.status == "failed":
                action("retry", f"/library/versions/{version.id}/retry")
            if run.status == "uploading":
                result["recovery_note"] = display(
                    "activity.theFileIsStillBeingUploadedPleaseReturnTo"
                )
        if kind in ("index", "transcription"):
            result["progress"] = {"completed": run.completed, "total": run.total}
        if getattr(run, "cancel_requested", False) and run.status not in (
            "ready",
            "failed",
            "canceled",
        ):
            result["recovery_note"] = display(
                "activity.requestStoppedWaitingForTheCurrentStepToComplete"
            )
        if media.deleted_at:
            result["source"] = {
                "label": display("activity.openTrash"),
                "path": f"{root}/materials?tab=trash",
            }
            result["recovery_note"] = display(
                "activity.materialsAreInTheRecycleBinAndTheProcessing"
            )
    result["children"] = list({j["id"]: j for j in result["children"]}.values())
    if child_ids:
        from app.models.generation import GenerationJob

        statuses = dict(
            db.execute(
                select(GenerationJob.id, GenerationJob.status).where(
                    GenerationJob.project_id == ctx.project.id,
                    GenerationJob.id.in_(set(child_ids)),
                )
            ).all()
        )
        result["children"] = [
            {"id": str(key), "status": statuses[key]}
            for key in dict.fromkeys(child_ids)
            if key in statuses
        ]
    return result
