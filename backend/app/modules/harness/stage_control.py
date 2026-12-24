"""Safe points for long-running conversational productions."""

from app.core.errors import Conflict
from app.core.localization import msg

ACTIONS = {"pause_after_stage", "clear_stage_pause", "revise_stage"}
EDITABLE = {"queued", "waiting_plan", "waiting_review", "waiting_input"}


def _coordinator(rows):
    return next((
        t for t in rows if not t.parent_id and t.role == "coordinator"
        and t.status != "superseded" and t.state.get("outline")
    ), None)


def _can_revise(task):
    outline = task.state["outline"]
    pos = outline["index"]
    return (
        task.status in EDITABLE and pos < len(outline["tools"])
        and not any(outline.get(k) for k in ("joining", "joining_images", "delivery", "export"))
        and not task.state.get("children") and not task.state.get("authorized_receipt_job_id")
        and not task.state.get("waiting_job_id")
    )


def progress(run, rows):
    """Small, non-sensitive projection. No new queries for the chat stream."""
    normal = [t for t in rows if t.role != "impact" and t.status != "superseded"]
    task = _coordinator(normal)
    draining = run.status == "paused" and any(t.status == "running" for t in normal)
    pending = sum(t.status in {"waiting_job", "validating_job"} for t in normal)
    if not task and run.status != "paused":
        return None
    result = {"draining": draining, "in_flight": pending}
    if not task:
        return result
    outline = task.state["outline"]
    tools, done = outline["tools"], outline["index"]
    if tools[-1] in {"media.plan", "media.export_timeline"} and task.status != "succeeded":
        done = min(done, len(tools) - 1)
    schedule = run.context.get("stage_pause") or {}
    result.update(
        tools=tools, completed=done,
        scheduled=schedule.get("stage") if schedule.get("task") == str(task.id) else None,
        can_revise=(
            _can_revise(task) and not run.context.get("guidance_pending")
            and (task.status != "queued" or run.status == "paused")
        ),
        **(outline.get("progress") or {}),
    )
    if task.status in {"waiting_children", "blocked"}:
        ids = set(task.state.get("children", []))
        result.update(
            batch_total=len(ids),
            batch_done=sum(t.status == "succeeded" and str(t.id) in ids for t in normal),
        )
    return result


def unschedule(run):
    if run.context.get("stage_pause"):
        run.context = {k: v for k, v in run.context.items() if k != "stage_pause"}


def manage(run, rows, data):
    task = _coordinator(rows)
    if (
        not task or run.status not in {
            "queued", "running", "needs_attention", "needs_plan_approval", "paused",
        } or run.context.get("guidance_pending")
    ):
        raise Conflict(msg("harness.stageChanged"))
    outline = task.state["outline"]
    if data.action == "clear_stage_pause":
        unschedule(run)
        return
    if data.action == "pause_after_stage":
        if not outline["index"] < data.stage < len(outline["tools"]):
            raise Conflict(msg("harness.stageChanged"))
        run.context = {
            **run.context,
            "stage_pause": {"task": str(task.id), "stage": data.stage},
        }
        return
    if (
        data.stage != outline["index"] + 1 or not _can_revise(task)
        or (task.status == "queued" and run.status != "paused")
    ):
        raise Conflict(msg("harness.stageChanged"))
    _revise(run, task, data.message.strip())
    remember(run, data, [task.id], [])


def revise_local(run, rows, data):
    """A validated local direction can amend the current unsubmitted stage in place."""
    if len(data.task_ids) != 1:
        return False
    task = next((t for t in rows if t.id == data.task_ids[0]), None)
    if (
        not task or task.parent_id or task.role != "coordinator" or not task.state.get("outline")
        or not _can_revise(task)
    ):
        return False
    _revise(run, task, data.message.strip())
    remember(run, data, [task.id], [])
    return True


def remember(run, data, affected, aggregators):
    run.context = {
        **run.context,
        "facts": [
            *run.context.get("facts", []),
            {
                "id": str(data.request_key),
                "kind": "user_decision",
                "source_id": str(data.request_key),
                "sequence": run.event_sequence + 1,
                "text": data.message,
                "scope": "project" if not data.task_ids and data.action == "steer"
                else "selected_tasks",
                "evidence": {
                    "task_ids": [str(v) for v in affected],
                    "propagation_task_ids": [str(v) for v in aggregators],
                },
                "required": True,
            },
        ],
    }


def _revise(run, task, message):
    from app.modules.harness import compiled_plans, draft_parts
    from app.modules.harness.outline import schedule_read

    # Keep completed hand-offs and the pinned sources. A previous review, a
    # quote and an unexecuted model action cannot authorize a revised plan.
    stale = {
        "review", "review_id", "question", "pending_action", "pending_model_context",
        "pending_memory_versions", "pending_retry", "pending_plan", "pending_media_plan",
        "pending_quote_pins", "pending_plan_estimate", "decision_feedback", "decision_retries",
        "plan_grant", "generation_grant", "repeat_asset",
        *compiled_plans.PENDING.values(),
    }
    state = {k: v for k, v in task.state.items() if k not in stale}
    if prior := state.get("answer"):
        state["prior_answers"] = [*state.get("prior_answers", []), prior[:1000]][-8:]
    state["answer"] = message
    outline = state["outline"]
    # Preserve checkpointed writing when the author steers a continuation.
    # A media draft is a price-sensitive recipe; rebuild every page with the
    # revised constraints rather than inheriting an old model on earlier pages.
    if (state.get("draft_parts") or {}).get("tool") in {"media.plan", "media.target_plan"}:
        state.pop("draft_parts")
        outline = state["outline"] = draft_parts.reset_progress(outline)
    schedule_read(state, outline)
    task.state, task.status = state, "queued"
    task.model_preview = task.interrupted_preview = None
    task.result, task.error = {}, {}
    run.plan = {}
    run.context = {
        **{k: v for k, v in run.context.items() if k != "pending_plan_task_id"},
        "automation_revoked": True,
    }
    if run.status == "paused":
        run.context = {**run.context, "resume_status": "queued"}
    else:
        run.status = "queued"


def at_boundary(db, run, rows):
    """Called inside reconciliation after saves and validated batch joins."""
    schedule = run.context.get("stage_pause")
    if not schedule or run.status in {"paused", "canceled", "failed", "succeeded"}:
        return
    task = next((t for t in rows if str(t.id) == schedule["task"]), None)
    if not task or task.status == "superseded":
        unschedule(run)
        return
    if task.state.get("outline", {}).get("index", 0) < schedule["stage"]:
        return
    from app.modules.harness.service import event

    unschedule(run)
    run.context = {**run.context, "resume_status": "queued"}
    run.status = "paused"
    run.revision += 1
    event(db, run, "stage.paused", schedule)
