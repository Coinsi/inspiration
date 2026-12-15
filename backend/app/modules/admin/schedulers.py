"""Read scheduler state without running, replaying or retrying any customer action."""

import asyncio
import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, Depends
from sqlalchemy import select

from app.core import audit
from app.core.config import settings
from app.core.database import get_db
from app.core.errors import Conflict
from app.core.localization import msg
from app.core.platform_permissions import platform_admin
from app.models.harness import ProductionRun as Run
from app.models.identity import User
from app.modules.admin import tasks
from app.modules.harness import operations

router = APIRouter()
DB = Depends(get_db, scope="function")
ADMIN = Depends(platform_admin)


@router.get("/operations/schedulers")
def schedulers(db=DB, actor: User = ADMIN):
    now = datetime.now(UTC)
    snapshot = operations.overview(db, now=now)
    # Ignore the empty, unconfigured destination when a site only uses local execution.
    targets = [
        t
        for t in snapshot["temporal"]
        if (
            t["active"]
            or t["wakes"]
            or t["worker_ready"]
            or (t["configured_here"] and snapshot["new_run_scheduler"] == "temporal")
        )
    ]
    signals = snapshot["check_signals"]
    issues = {uuid.UUID(i["run_id"]): i["issue"] for i in signals}
    records = (
        db.execute(
            select(
                Run.id, Run.project_id, Run.created_by.label("user_id"), Run.updated_at, Run.status
            ).where(Run.id.in_(issues))
        ).mappings()
        if issues
        else ()
    )
    found = {row["id"]: dict(row) for row in records}
    items = [
        {**found[key], "kind": "production", "issue": issue}
        for key, issue in issues.items()
        if key in found
    ]
    return {
        "as_of": now,
        "targets": targets,
        "items": tasks.describe(db, items),
        "sample_limit": 20,
    }


def prepare_inspection(run_id: uuid.UUID, db=DB, actor: User = ADMIN) -> uuid.UUID:
    try:
        operations.require_temporal(db, run_id)
    except ValueError as exc:
        raise Conflict(msg("admin.schedulerMismatch")) from exc
    audit.record(
        db, user_id=actor.id, action="admin.run.inspect", target_type="production", target_id=run_id
    )
    # The read-only RPC may time out. Release the database connection before waiting.
    db.commit()
    db.close()
    return run_id


INSPECTION = Depends(prepare_inspection)


def _timing(item):
    fields = (
        "attempt",
        "scheduled_ago_ms",
        "started_ago_ms",
        "schedule_to_start_ms",
        "last_heartbeat_ago_ms",
    )
    result = {k: item.get(k) for k in fields if type(item.get(k)) is int}
    result["state"] = (
        item.get("state")
        if item.get("state") in {"scheduled", "started", "cancel_requested"}
        else "unknown"
    )
    result["activity"] = (
        item.get("activity") if item.get("activity") in {"dispatch", "inspect"} else "other"
    )
    return result


@router.post("/runs/{run_id}/scheduler/check")
async def inspect_execution(ident: uuid.UUID = INSPECTION):
    from app.modules.harness import replay, temporal_status

    try:
        async with asyncio.timeout(min(15, max(2, settings.temporal_rpc_timeout_seconds + 2))):
            result = await temporal_status.inspect_pending(ident)
    except (TimeoutError, replay.ReplayError):
        result = {"status": "unavailable"}
    status = result.get("status")
    allowed = {
        "running",
        "completed",
        "failed",
        "canceled",
        "terminated",
        "continued_as_new",
        "timed_out",
        "unknown",
        "unavailable",
    }
    activities = result.get("activities") or []
    return {
        "as_of": datetime.now(UTC),
        "status": status if status in allowed else "unknown",
        "history_events": result.get("history_events")
        if type(result.get("history_events")) is int
        else None,
        "workflow_task": _timing(result["workflow_task"]) if result.get("workflow_task") else None,
        "pending": len(activities),
        "activities": [_timing(r) for r in activities[:20]],
    }
