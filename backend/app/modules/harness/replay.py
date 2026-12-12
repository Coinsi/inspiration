"""Check a candidate worker against a run's retained Temporal histories, read only."""

import asyncio
import json
from datetime import timedelta
from uuid import UUID

from temporalio.api.enums.v1 import EventType
from temporalio.worker import Replayer

from app.core.config import settings
from app.modules.harness.temporal_flow import ProductionFlow
from app.modules.harness.temporal_worker import connect, failure_code, workflow_id


class ReplayError(Exception):
    """Operator-safe error. Never include history, endpoints or activity arguments."""


def check_identity(name, row):
    if (
        row.id != name
        or row.namespace != settings.temporal_namespace
        or row.task_queue != settings.temporal_task_queue
        or row.workflow_type != "InspirationProductionV1"
        or not row.run_id
    ):
        raise ReplayError("Unexpected workflow identity or Temporal destination")


async def replay_run(run_id: UUID, *, limit=128, client=None):
    if not 1 <= limit <= 256:
        raise ReplayError("Choose a history limit between 1 and 256")
    name = workflow_id(UUID(str(run_id)))
    timeout = timedelta(seconds=settings.temporal_rpc_timeout_seconds)
    try:
        client = client or await connect()
        # Visibility can lag a new execution. Pin the latest one via Describe too.
        latest = await client.get_workflow_handle(name).describe(rpc_timeout=timeout)
        visible = client.list_workflows(
            query=f"WorkflowId = '{name}'",
            page_size=min(100, limit + 1),
            limit=limit + 1,
            rpc_timeout=timeout,
        )
        rows = {row.run_id: row async for row in visible}
        rows[latest.run_id] = latest
        if len(rows) > limit:
            raise ReplayError("Too many retained histories. Increase --max-histories")
        for row in rows.values():
            check_identity(name, row)
        counts = []

        async def histories():
            # Read one history at a time. No worker polls, activity registrations,
            # signals, updates or start calls are involved.
            for row in sorted(rows.values(), key=lambda item: item.start_time):
                handle = client.get_workflow_handle(name, run_id=row.run_id)
                history = await handle.fetch_history(rpc_timeout=timeout)
                if not history.events or history.run_id != row.run_id:
                    raise ReplayError("Missing or inconsistent workflow history")
                start = history.events[0].workflow_execution_started_event_attributes
                if (
                    start.workflow_type.name != row.workflow_type
                    or start.task_queue.name != row.task_queue
                    or not start.input.payloads
                    or json.loads(start.input.payloads[0].data) != str(run_id)
                ):
                    raise ReplayError("Workflow history belongs to another production run")
                if not any(
                    e.event_type == EventType.EVENT_TYPE_WORKFLOW_TASK_COMPLETED
                    for e in history.events
                ):
                    raise ReplayError("No completed workflow task in this history yet")
                counts.append({
                    "execution": row.run_id,
                    "events": len(history.events),
                    "status": row.status.name if row.status else None,
                })
                yield history

        async with asyncio.timeout(30 + 15 * len(rows)):
            await Replayer(workflows=[ProductionFlow]).replay_workflows(histories())
    except ReplayError:
        raise
    except Exception as exc:
        raise ReplayError(f"Temporal replay failed ({failure_code(exc)})") from None
    return {
        "run_id": str(run_id),
        "replayed": len(counts),
        "events": sum(item["events"] for item in counts),
        "retained_histories": counts,
    }
