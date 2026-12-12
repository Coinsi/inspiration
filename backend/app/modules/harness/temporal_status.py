"""One read-only Temporal Describe RPC for a specific application run.

Activity inputs, heartbeat details, host names and failure messages may be
sensitive. Return timing and known activity types only. Never request a worker
query (it could be the worker that is down), or download the workflow history.
"""

import time
from datetime import timedelta

from app.core.config import settings
from app.modules.harness.replay import ReplayError, check_identity
from app.modules.harness.temporal_worker import connect, failure_code, workflow_id

_TYPES = {"production.dispatch.v1": "dispatch", "production.inspect.v1": "inspect"}


def _timing(item, now, *, activity):
    def timestamp(key):
        if item.HasField(key):
            return getattr(item, key).ToMilliseconds()

    def age(value):
        if value is not None:
            return max(0, now - value)

    scheduled = timestamp("scheduled_time")
    started = timestamp("last_started_time" if activity else "started_time")
    enum = item.DESCRIPTOR.fields_by_name["state"].enum_type
    state = enum.values_by_number.get(item.state)
    state = state.name.split("_STATE_")[-1].lower() if state else "unknown"
    # A retry can have an old last_started_time while the new attempt is queued.
    current = state == "started" and started is not None
    result = {
        "state": state,
        "attempt": item.attempt,
        "scheduled_ago_ms": age(scheduled),
        "started_ago_ms": age(started) if current else None,
        "schedule_to_start_ms": (
            started - scheduled if current and scheduled is not None and started >= scheduled
            else None
        ),
    }
    if activity:
        result["activity"] = _TYPES.get(item.activity_type.name, "other")
        result["last_heartbeat_ago_ms"] = age(timestamp("last_heartbeat_time"))
    return result


async def inspect_pending(run_id, *, client=None):
    """The caller has checked scheduler ownership and closed its database session."""
    name = workflow_id(run_id)
    try:
        client = client or await connect()
        row = await client.get_workflow_handle(name).describe(
            rpc_timeout=timedelta(seconds=settings.temporal_rpc_timeout_seconds)
        )
        check_identity(name, row)
        raw = row.raw_description
        now = int(time.time() * 1000)
        return {
            "status": row.status.name.lower() if row.status else "unknown",
            "history_events": row.history_length,
            "workflow_task": (
                _timing(raw.pending_workflow_task, now, activity=False)
                if raw.HasField("pending_workflow_task") else None
            ),
            "activities": [_timing(item, now, activity=True) for item in raw.pending_activities],
        }
    except ReplayError:
        raise
    except Exception as exc:
        # The DB snapshot remains useful before the first signal, after retention
        # expires and during cluster outages. Never include the raw RPC message.
        return {"status": "unavailable", "error": failure_code(exc)}
