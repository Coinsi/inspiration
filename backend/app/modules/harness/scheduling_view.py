"""Read-only projections shared by Temporal inspection and admission."""

from sqlalchemy import case, func, true
from sqlalchemy.dialects.postgresql import JSONB

from app.core.jsonb import jsonb_record
from app.models.harness import ProductionTask as Task

_QUEUE = ("retry_after", "waiting_capacity")
_RECEIPT = (
    "waiting_job_id", "waiting_job_fingerprint", "waiting_tool",
    "job_receipt_observed_at", "job_receipt",
)


def _waiting(columns):
    data = columns.job_receipt["data"]
    return func.jsonb_build_object(
        "waiting_job_id", columns.waiting_job_id,
        "waiting_job_fingerprint", columns.waiting_job_fingerprint,
        "waiting_tool", columns.waiting_tool,
        "job_receipt_observed_at", columns.job_receipt_observed_at,
        # jsonb_to_record maps both absent and JSON null to SQL NULL. A stale
        # key of either value must be removed by poll_waiting on a live job.
        "has_missing_output", func.jsonb_exists(Task.state, "missing_output_since"),
        "job_receipt", func.jsonb_build_object("data", func.jsonb_build_object(
            "job_id", data["job_id"], "status", data["status"],
        )),
        type_=JSONB,
    )


def with_hints(query, *, include_waits):
    """Extract only fields needed by the scheduler without repeated decompression.

    Guard the input to the lateral function itself. An admission-only query
    should never fetch the wide states of tasks already waiting on media.
    """
    queued = Task.status.in_(("queued", "validating_job"))
    waiting = Task.status == "waiting_job"
    active = queued | waiting if include_waits else queued
    keys = _QUEUE + _RECEIPT if include_waits else _QUEUE
    record = jsonb_record(case((active, Task.state)), *keys)
    queue = func.jsonb_strip_nulls(
        func.jsonb_build_object(
            "retry_after", record.c.retry_after,
            "waiting_capacity", record.c.waiting_capacity,
        ),
        type_=JSONB,
    )
    branches = [(queued, queue)]
    if include_waits:
        branches.append((waiting, _waiting(record.c)))
    return query.outerjoin(record, true()).add_columns(case(*branches).label("schedule_hint"))
