"""Public media stages derived from persisted receipts, without estimated progress."""

from datetime import UTC

from app.core.localization import label_ref, render_labels


def timestamp(value):
    if value is None:
        return None
    return value.replace(tzinfo=value.tzinfo or UTC).astimezone(UTC).isoformat()


_STAGES = {
    "queued": ("conversation.stageQueued", "conversation.stageQueuedNote"),
    "generating": ("conversation.stageGenerating", "conversation.stageGeneratingNote"),
    "materializing": ("conversation.stageMaterializing", "conversation.stageMaterializingNote"),
    "completed": ("conversation.stageCompleted", "conversation.stageCompletedNote"),
    "failed": ("conversation.stageFailed", "conversation.stageFailedNote"),
    "stopped": ("conversation.stageStopped", "conversation.stageStoppedNote"),
    "preparing_brief": ("conversation.stageBrief", "conversation.stageBriefNote"),
}
_KINDS = {
    "image": "conversation.kindImage",
    "video": "conversation.kindVideo",
    "audio": "conversation.kindAudio",
}


def localized_progress(row, locale=None):
    if not isinstance(row, dict):
        return row
    keys = _STAGES.get(row.get("stage") or row.get("phase"))
    kind = _KINDS.get(row.get("kind"))
    if not keys or not kind:
        return row
    label = label_ref(kind)
    return {**row, "title": render_labels(label_ref(keys[0], kind=label), locale),
            "message": render_labels(label_ref(keys[1], kind=label), locale)}


def project(kind, *, job=None, task=None, run=None, completed_outputs=0):
    if kind not in {"image", "video", "audio"}:
        return None
    if job is None and (
        (task is not None and task.status in {"waiting_input", "waiting_review"})
        or (run is not None and run.status == "paused")
    ):
        # No generation has been submitted: the conversational question/pause
        # is the actual state, not an indefinitely spinning image placeholder.
        return None
    phase = "queued"
    if job is not None:
        if job.status == "failed":
            phase = "failed"
        elif job.status == "canceled":
            phase = "stopped"
        elif job.status == "succeeded":
            phase = "completed" if completed_outputs else "materializing"
        elif (job.routing_state or {}).get("phase") == "generated":
            phase = "materializing"
        elif (job.routing_state or {}).get("poll_receipt", {}).get("provider_status") == "queued":
            phase = "queued"
        elif job.status in {"running", "submitted"}:
            # Some synchronous adapters generate inside submit(). Neither
            # dispatching nor accepted establishes an upstream queue percentage.
            phase = "generating"
    if task is not None and (
        task.status == "validating_job"
        or (task.status == "running" and task.state.get("validation_job_id"))
    ):
        phase = "materializing"
    if task is not None and task.status in {"failed", "uncertain"}:
        phase = "failed"
    elif task is not None and task.status == "canceled":
        phase = "stopped"
    if run is not None and run.status == "canceled":
        phase = "stopped"
    stage = phase
    if phase == "queued" and job is None and task is not None and run is not None:
        from app.modules.harness.generation_context import enabled

        if enabled(run, task) and not task.state.get("generation_brief"):
            stage = "preparing_brief"
    sources = [item for item in (run, task, job) if item is not None]
    # started_at is the durable request/task creation time, never a guessed
    # upstream start time; updated_at changes only with persisted state.
    created = [item.created_at for item in sources if item.created_at is not None]
    updated = [timestamp(item.updated_at) for item in sources if item.updated_at is not None]
    result = {
        "kind": kind,
        "phase": phase,
        "stage": stage,
        "started_at": min(map(timestamp, created)) if created else None,
        "updated_at": max(updated) if updated else None,
        "completed_outputs": completed_outputs,
    }
    if job is not None:
        result["job_id"] = str(job.id)
    if task is not None:
        result["task_id"] = str(task.id)
    return localized_progress(result, "zh")
