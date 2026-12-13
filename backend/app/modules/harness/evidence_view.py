"""Project only the receipt fields used by delivery from large completed tasks."""

from types import SimpleNamespace

from sqlalchemy import case, func, select, true
from sqlalchemy.dialects.postgresql import JSONB

from app.core.jsonb import jsonb_pick, jsonb_project, jsonb_record
from app.models.harness import ProductionTask as Task


def _object(*fields):
    return func.jsonb_build_object(*fields, type_=JSONB)


def _output(value):
    return _object(
        "kind", value["kind"],
        "reference", jsonb_pick(value["reference"], "kind", "id", "expected_blob_hash"),
        "technical_validation", jsonb_pick(value["technical_validation"], "status"),
    )


def _receipt(value, jobs_only):
    data = value["data"]
    keys = ["job_id", "preview_job_id"]
    extra = []
    if not jobs_only:
        keys.extend((
            "change_id", "transcription_id", "id", "status", "technical_validated", "is_mock"
        ))
        inspect = value["tool"].astext == "media.inspect"
        validated = (
            (data["technical_validated"].astext == "true")
            & (func.jsonb_typeof(data["outputs"]) == "array")
        )
        extra = [
            "reference", case((inspect, data["reference"])),
            "coverage", case((inspect, data["coverage"])),
            "outputs", case((validated, jsonb_project(data["outputs"], _output))),
        ]
    fields = [item for key in keys for item in (key, data[key])]
    projected = _object(
        "tool", value["tool"], "status", value["status"], "locator_only", value["locator_only"],
        "data", _object(*fields, *extra),
    )
    valid = (value["status"].astext == "succeeded") & (func.jsonb_typeof(data) == "object")
    return case((valid, func.jsonb_strip_nulls(projected, type_=JSONB)))


def sources(db, run_id, ids, *, jobs_only):
    """Keep direct receipts. Never grant a link through a stale parent aggregate."""
    state = jsonb_record(
        Task.state, "steps", "children", "job_receipt", "agent_checkpoint", "checkpoint"
    )
    result = jsonb_record(Task.result, "tool", "status", "data", "receipts", "locator_only")
    s, r = state.c, result.c
    steps = jsonb_project(s.steps, lambda item: _receipt(item["receipt"], jobs_only))
    direct = _object(
        "tool", r.tool, "status", r.status, "data", r.data, "locator_only", r.locator_only,
    )
    # Old leaf steps can predate the checkpoint index and have only receipts.
    # For a composite the same field is a copy of *previous* dependencies.
    # Current children and dependencies are already read via the live graph.
    leaf = (
        (func.jsonb_array_length(Task.dependencies) == 0)
        & (func.coalesce(func.jsonb_array_length(s.children), 0) == 0)
    )
    legacy = case((leaf, jsonb_project(r.receipts, lambda item: _receipt(item, jobs_only))))
    query = (
        select(
            Task.id, Task.status, s.agent_checkpoint, s.checkpoint, steps.label("steps"),
            _receipt(s.job_receipt, jobs_only).label("job_receipt"),
            _receipt(direct, jobs_only).label("direct"),
            legacy.label("legacy"),
        )
        .select_from(Task).join(state, true()).join(result, true())
        .where(Task.run_id == run_id, Task.id.in_(ids), Task.status == "succeeded")
    )
    for row in db.execute(query):
        evidence = {**(row.direct or {}), "receipts": [r for r in row.legacy or [] if r]}
        yield SimpleNamespace(
            id=row.id,
            status=row.status,
            result=evidence,
            state={
                "steps": [{"receipt": receipt} for receipt in row.steps or [] if receipt],
                "job_receipt": row.job_receipt,
                "checkpoint": row.agent_checkpoint or row.checkpoint,
            },
        )
