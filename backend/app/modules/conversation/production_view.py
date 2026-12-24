"""Narrow, read-only PostgreSQL projections for a live conversation.

A single refresh can span many finished nodes. Never transfer their prompt
snapshots, action histories or raw tool outputs just to display progress. Each
wide JSONB state is unpacked once. Ordered locators still go through the normal
job ownership, material availability and output checks in production.py.
"""

import uuid
from types import SimpleNamespace

from sqlalchemy import case, func, select, true
from sqlalchemy.dialects.postgresql import JSONB, array

from app.core.jsonb import jsonb_pick, jsonb_project, jsonb_record
from app.models.generation import GenerationJob as Job
from app.models.harness import ProductionRun as Run
from app.models.harness import ProductionTask as Task
from app.modules.harness.evidence_view import leaf_receipts
from app.modules.harness.service import task_order


def _job(source):
    return func.jsonb_build_object(
        "status",
        source["status"],
        "tool",
        source["tool"],
        "data",
        func.jsonb_build_object(
            "job_id",
            source["data"]["job_id"],
            "preview_job_id",
            source["data"]["preview_job_id"],
        ),
        type_=JSONB,
    )


def _has_job(value):
    return value["data"].has_any(array(["job_id", "preview_job_id"]))


_STATE = (
    "retries",
    "receipt_retries",
    "waiting_job_id",
    "waiting_candidate",
    "validation_job_id",
    "clip_timing",
    "guidance_id",
    "guidance_confirmation",
    "pending_plan_estimate",
    "review_id",
    "generation_brief",
    "saved_resources",
    "book_reading",
    "reading_view",
    "media_quote",
    "agent_checkpoint",
    "turn_intent",
    "draft_sources",
    "delivered_batch",
    "image_choices",
    "goals",
    "matched_skills",
    "web_sources",
    "search_targets",
    "search_no_match",
    "cloud_reads",
    "connection_request",
    "connected_sources",
    "appended",
    "checkpoint",
)
_CONTEXT = (
    "guidance_pending",
    "stage_pause",
    "pending_plan_task_id",
    "generation_context_version",
    "direct_request",
    "scope",
    "prepared_work",
    "profile",
    "use_memory",
    "use_history",
    "auto_memory",
    "allow_sandbox",
    "allow_web",
    "search_focus",
    "cloud_documents",
    "automation", "automation_revoked", "automation_version", "approved_media_count",
    "side_for",
    "can_route", "main_revision", "main_event",
    "quote_only",
)


def task_query(run_ids):
    # Count attempts before filtering obsolete work or guidance. This single
    # indexed scan does not unpack any superseded checkpoint or result.
    scoped = (
        select(
            Task.id, Task.run_id, Task.parent_id, Task.role, Task.key, Task.kind, Task.goal,
            Task.status, Task.attempts, Task.created_at, Task.updated_at, Task.plan_position,
            Task.error, Task.specification, Task.dependencies, Task.state, Task.result,
            Task.model_preview, Task.interrupted_preview,
            func.sum(Task.attempts).over(partition_by=Task.run_id).label("total_actions"),
        )
        .where(Task.run_id.in_(run_ids))
        .subquery("scoped_steps")
    )
    visible = scoped.c
    state = jsonb_record(
        visible.state, *_STATE, "children", "steps", "review", "question", "job_receipt", "outline"
    )
    result = jsonb_record(
        visible.result, "message", "status", "tool", "data", "receipts", "verified_outputs",
        "validated_files", "total_files", "route", "library_draft",
    )
    s, r = state.c, result.c
    steps = jsonb_project(
        s.steps,
        lambda item: func.jsonb_build_object("receipt", _job(item["receipt"])),
        condition=lambda item: _has_job(item["receipt"]),
    )
    receipts = leaf_receipts(
        visible.dependencies, s.children, jsonb_project(r.receipts, _job, condition=_has_job)
    )
    return (
        select(
            visible.id,
            visible.run_id,
            visible.parent_id,
            visible.role,
            visible.key,
            visible.kind,
            visible.goal,
            visible.status,
            visible.attempts, visible.total_actions,
            visible.created_at,
            visible.updated_at,
            visible.error,
            visible.specification["tool"].astext.label("tool"),
            visible.specification[("arguments", "request_type")].astext.label("request_type"),
            *(s[k] for k in _STATE),
            case(
                (s.outline.is_not(None), func.jsonb_strip_nulls(
                    jsonb_pick(
                        s.outline, "tools", "index", "film", "batch", "progress",
                        "joining", "joining_images", "delivery", "export",
                    ), type_=JSONB
                ))
            ).label("outline"),
            case((s.outline.is_not(None), s.children)).label("children"),
            case((visible.status == "waiting_review", s.review)).label("review"),
            case((visible.status == "waiting_input", s.question)).label("question"),
            case((visible.status == "running", visible.model_preview)).label("model_preview"),
            case((visible.parent_id.is_(None), visible.interrupted_preview)).label(
                "interrupted_preview"
            ),
            case((_has_job(s.job_receipt), _job(s.job_receipt))).label("job_receipt"),
            steps.label("steps"),
            case((visible.parent_id.is_(None), r.message)).label("message"),
            r.route,
            r.library_draft,
            case(
                (
                    visible.parent_id.is_(None),
                    jsonb_project(r.verified_outputs, lambda item: jsonb_pick(item, "reference")),
                )
            ).label("verified_outputs"),
            r.validated_files, r.total_files,
            r.status.label("result_status"),
            r.tool.label("result_tool"),
            jsonb_pick(r.data, "job_id", "preview_job_id").label("result_data"),
            receipts.label("receipts"),
        )
        .select_from(scoped)
        .join(state, true())
        .join(result, true())
        .where(visible.status != "superseded")
        .order_by(*task_order(visible))
    )


def tasks(db, run_ids):
    for row in db.execute(task_query(run_ids)).mappings():
        task = SimpleNamespace(**row)
        task.state = {
            k: row[k]
            for k in (
                *_STATE,
                "outline",
                "children",
                "review",
                "question",
                "model_preview",
                "interrupted_preview",
                "job_receipt",
                "steps",
            )
            if row[k] is not None
        }
        task.result = {
            "message": row.message,
            "route": row.route,
            "library_draft": row.library_draft,
            "validated_files": row.validated_files, "total_files": row.total_files,
            "tool": row.result_tool,
            "status": row.result_status,
            "data": row.result_data,
            "receipts": row.receipts or [],
            "verified_outputs": row.verified_outputs or [],
        }
        task.specification = {"tool": row.tool, "arguments": {"request_type": row.request_type}}
        yield task


def jobs(db, owner, ids):
    rows = db.execute(
        select(
            Job.id,
            Job.target_type,
            Job.target_id,
            Job.request_type,
            Job.input_snapshot["references"].label("input_references"),
            Job.status,
            Job.created_at,
            Job.updated_at,
            func.jsonb_build_object(
                "phase",
                Job.routing_state["phase"],
                "poll_receipt",
                jsonb_pick(
                    Job.routing_state["poll_receipt"],
                    "provider_status", "consecutive_errors", "download_errors",
                ),
                type_=JSONB,
            ).label("routing_state"),
        ).where(
            Job.project_id == owner.project_id, Job.created_by == owner.created_by, Job.id.in_(ids)
        )
    )
    return {row.id: row for row in rows}


def legacy_video_inputs(db, conversation, messages):
    """Fill older projected replies in one page-scoped read. Never rewrite history."""
    from app.modules.harness.media_tools import input_counts

    pending = {}
    for message in reversed(messages):
        if message.role != "assistant":
            continue
        for output in (message.context or {}).get("outputs", []):
            if output.get("type") != "video" or "input_counts" in output:
                continue
            raw = output.get("job_id") or (
                message.execution_id if message.execution_kind == "generation" else None
            )
            if not raw:
                continue
            try:
                job_id = uuid.UUID(str(raw))
            except ValueError:
                continue
            if job_id in pending or len(pending) < 64:
                pending.setdefault(job_id, []).append(output)
    if pending:
        for ident, refs in db.execute(
            select(Job.id, Job.input_snapshot["references"]).where(
                Job.project_id == conversation.project_id,
                Job.created_by == conversation.created_by,
                Job.request_type == "video", Job.status == "succeeded", Job.id.in_(pending),
            )
        ):
            if (counts := input_counts(refs)) is not None:
                for output in pending[ident]:
                    output["input_counts"] = counts


def run_query(conversation, ids):
    context = jsonb_record(
        Run.context, *_CONTEXT, "skills", "guidance_inbox", "conversation_request"
    )
    c = context.c
    return (
        select(
            Run.id,
            Run.project_id,
            Run.work_id,
            Run.created_by,
            Run.orchestrator,
            Run.model_provider,
            Run.engine,
            Run.revision,
            Run.event_sequence,
            Run.status,
            Run.created_at,
            Run.updated_at,
            Run.policy,
            Run.error,
            case((Run.status == "needs_plan_approval", Run.plan)).label("plan"),
            *(c[k] for k in _CONTEXT),
            jsonb_pick(c.conversation_request["media"], "request_type", "provider").label("media"),
            jsonb_project(
                c.skills, lambda item: jsonb_pick(item, "id", "revision", "name")
            ).label("skills"),
            jsonb_project(
                c.guidance_inbox, lambda item: jsonb_pick(item, "id", "status", "decision")
            ).label("guidance_inbox"),
        )
        .select_from(Run)
        .join(context, true())
        .where(
            Run.id.in_(ids),
            Run.conversation_id == conversation.id,
            Run.created_by == conversation.created_by,
            Run.project_id == conversation.project_id,
        )
    )


def runs(db, conversation, ids):
    for row in db.execute(run_query(conversation, ids)).mappings():
        run = SimpleNamespace(**row)
        run.context = {
            k: row[k]
            for k in (
                *_CONTEXT,
                "skills",
                "guidance_inbox",
            )
            if row[k] is not None
        }
        run.context["conversation_request"] = {"media": row.media}
        yield run
