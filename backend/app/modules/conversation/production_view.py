"""Narrow, read-only PostgreSQL projections for a live conversation.

A single refresh can span many finished nodes. Never transfer their prompt
snapshots, action histories or raw tool outputs just to display progress. Each
wide JSONB state is unpacked once. Ordered locators still go through the normal
job ownership, material availability and output checks in production.py.
"""

from types import SimpleNamespace

from sqlalchemy import case, column, func, select, true
from sqlalchemy.dialects.postgresql import JSONB, aggregate_order_by, array

from app.models.generation import GenerationJob as Job
from app.models.harness import ProductionRun as Run
from app.models.harness import ProductionTask as Task
from app.modules.harness.service import task_order


def _record(value, *keys):
    return (
        func.jsonb_to_record(value)
        .table_valued(*(column(k, JSONB) for k in keys))
        .render_derived(with_types=True)
        .lateral()
    )


def _array(source, projection, *, condition=None):
    """Map in storage order inside PostgreSQL without expanding the outer row set."""
    items = (
        func.jsonb_array_elements(source)
        .table_valued(column("item", JSONB), with_ordinality="ordinal")
        .render_derived()
    )
    value = items.c.item
    query = select(
        func.jsonb_agg(aggregate_order_by(projection(value), items.c.ordinal), type_=JSONB)
    ).select_from(items)
    if condition is not None:
        query = query.where(condition(value))
    return query.correlate_except(items).scalar_subquery()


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


def _pick(source, *keys):
    return func.jsonb_build_object(*(v for k in keys for v in (k, source[k])), type_=JSONB)


_STATE = (
    "waiting_job_id",
    "waiting_candidate",
    "validation_job_id",
    "guidance_id",
    "guidance_confirmation",
    "pending_plan_estimate",
    "review_id",
    "generation_brief",
    "saved_resources",
    "media_quote",
    "agent_checkpoint",
    "checkpoint",
)
_CONTEXT = (
    "guidance_pending",
    "pending_plan_task_id",
    "generation_context_version",
    "direct_request",
    "scope",
    "prepared_work",
    "profile",
    "use_memory",
    "allow_sandbox",
    "quote_only",
)


def task_query(run_ids):
    state = _record(
        Task.state, *_STATE, "steps", "review", "question", "job_receipt"
    )
    result = _record(
        Task.result, "message", "status", "tool", "data", "receipts", "verified_outputs"
    )
    s, r = state.c, result.c
    steps = _array(
        s.steps,
        lambda item: func.jsonb_build_object("receipt", _job(item["receipt"])),
        condition=lambda item: _has_job(item["receipt"]),
    )
    receipts = _array(r.receipts, _job, condition=_has_job)
    return (
        select(
            Task.id,
            Task.run_id,
            Task.parent_id,
            Task.role,
            Task.key,
            Task.kind,
            Task.goal,
            Task.status,
            Task.attempts,
            Task.created_at,
            Task.updated_at,
            Task.error,
            Task.specification["tool"].astext.label("tool"),
            Task.specification[("arguments", "request_type")].astext.label("request_type"),
            *(s[k] for k in _STATE),
            case((Task.status == "waiting_review", s.review)).label("review"),
            case((Task.status == "waiting_input", s.question)).label("question"),
            case((Task.status == "running", Task.model_preview)).label("model_preview"),
            case((_has_job(s.job_receipt), _job(s.job_receipt))).label("job_receipt"),
            steps.label("steps"),
            case((Task.parent_id.is_(None), r.message)).label("message"),
            case(
                (
                    Task.parent_id.is_(None),
                    _array(r.verified_outputs, lambda item: _pick(item, "reference")),
                )
            ).label("verified_outputs"),
            r.status.label("result_status"),
            r.tool.label("result_tool"),
            _pick(r.data, "job_id", "preview_job_id").label("result_data"),
            receipts.label("receipts"),
        )
        .select_from(Task)
        .join(state, true())
        .join(result, true())
        .where(Task.run_id.in_(run_ids), Task.status != "superseded")
        .order_by(*task_order())
    )


def tasks(db, run_ids):
    for row in db.execute(task_query(run_ids)).mappings():
        task = SimpleNamespace(**row)
        task.state = {
            k: row[k]
            for k in (
                *_STATE,
                "review",
                "question",
                "model_preview",
                "job_receipt",
                "steps",
            )
            if row[k] is not None
        }
        task.result = {
            "message": row.message,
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
            Job.status,
            Job.created_at,
            Job.updated_at,
            func.jsonb_build_object(
                "phase",
                Job.routing_state["phase"],
                "poll_receipt",
                _pick(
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


def run_query(conversation, ids):
    context = _record(Run.context, *_CONTEXT, "skills", "guidance_inbox", "conversation_request")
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
            _pick(c.conversation_request["media"], "request_type", "provider").label("media"),
            _array(c.skills, lambda item: _pick(item, "id", "revision", "name")).label("skills"),
            _array(c.guidance_inbox, lambda item: _pick(item, "id", "status", "decision")).label(
                "guidance_inbox"
            ),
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
