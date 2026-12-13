"""Check a candidate worker against a run's retained Temporal histories, read only."""

import asyncio
import json
from dataclasses import asdict, dataclass
from datetime import timedelta
from uuid import UUID

from temporalio.api.enums.v1 import EventType, TimeoutType
from temporalio.worker import Replayer

from app.core.config import settings
from app.modules.harness.temporal_flow import ProductionFlow
from app.modules.harness.temporal_logs import sdk_runtime
from app.modules.harness.temporal_worker import connect, failure_code, workflow_id


@dataclass
class CoordinatorStats:
    """Workflow task times from the same histories that are already being replayed."""

    started: int = 0
    completed: int = 0
    failed: int = 0
    timed_out: int = 0
    queue_timeouts: int = 0
    execution_timeouts: int = 0
    unclassified_timeouts: int = 0
    longest_queue_ms: int = 0
    longest_execution_ms: int = 0
    longest_completed_ms: int = 0

    def observe(self, events):
        # Event IDs restart with each history. A workflow has at most one open
        # coordinator task. Never combine a pending start with another segment.
        scheduled, running = None, None
        for event in events:
            kind = event.event_type
            if kind == EventType.EVENT_TYPE_WORKFLOW_TASK_SCHEDULED:
                scheduled = event.event_time.ToMilliseconds()
                running = None
                continue
            if kind == EventType.EVENT_TYPE_WORKFLOW_TASK_STARTED:
                running = event.event_time.ToMilliseconds()
                self.started += 1
                if scheduled is not None:
                    self.longest_queue_ms = max(self.longest_queue_ms, running - scheduled)
                scheduled = None
                continue
            if kind == EventType.EVENT_TYPE_WORKFLOW_TASK_COMPLETED:
                self.completed += 1
                if running is not None:
                    self.longest_completed_ms = max(
                        self.longest_completed_ms, event.event_time.ToMilliseconds() - running
                    )
            elif kind == EventType.EVENT_TYPE_WORKFLOW_TASK_FAILED:
                self.failed += 1
            elif kind == EventType.EVENT_TYPE_WORKFLOW_TASK_TIMED_OUT:
                self.timed_out += 1
                # A sticky queue can expire before a replacement worker ever
                # sees the task. Distinguish that from a slow cold replay.
                reason = event.workflow_task_timed_out_event_attributes.timeout_type
                if reason == TimeoutType.TIMEOUT_TYPE_SCHEDULE_TO_START or (
                    not reason and scheduled is not None and running is None
                ):
                    self.queue_timeouts += 1
                    if scheduled is not None:
                        self.longest_queue_ms = max(
                            self.longest_queue_ms, event.event_time.ToMilliseconds() - scheduled
                        )
                elif reason == TimeoutType.TIMEOUT_TYPE_START_TO_CLOSE or (
                    not reason and running is not None
                ):
                    self.execution_timeouts += 1
                else:
                    self.unclassified_timeouts += 1
            else:
                continue
            if running is not None:
                self.longest_execution_ms = max(
                    self.longest_execution_ms, event.event_time.ToMilliseconds() - running
                )
            scheduled, running = None, None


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
        counts, stats = [], CoordinatorStats()

        async def histories():
            # Read one history at a time. No worker polls, activity registrations,
            # signals, updates or start calls are involved.
            for row in sorted(rows.values(), key=lambda item: item.start_time):
                handle = client.get_workflow_handle(name, run_id=row.run_id)
                history = await handle.fetch_history(rpc_timeout=timeout)
                if not history.events or history.run_id != row.run_id:
                    raise ReplayError("Missing or inconsistent workflow history")
                stats.observe(history.events)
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
            replayer = Replayer(workflows=[ProductionFlow], runtime=sdk_runtime())
        await replayer.replay_workflows(histories())
    except ReplayError:
        raise
    except Exception as exc:
        raise ReplayError(f"Temporal replay failed ({failure_code(exc)})") from None
    return {
        "run_id": str(run_id),
        "replayed": len(counts),
        "events": sum(item["events"] for item in counts),
        "coordinator": asdict(stats),
        "retained_histories": counts,
    }
