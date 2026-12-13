"""The Temporal activity boundary. Only control data crosses this interface."""

import asyncio
import contextvars
import logging
import math
import uuid

from temporalio import activity
from temporalio.exceptions import ApplicationError

from app.core.config import settings
from app.core.database import SessionLocal
from app.core.errors import Forbidden
from app.models.harness import ProductionRun
from app.modules.harness import resources, runtime, service, wake

log = logging.getLogger(__name__)


def next_delay(rows, ready, *, wait_hints=None):
    current = service.now()
    hints = wait_hints or {}
    delays = [3600]
    if ready:
        delays.append(60)
    for task in rows:
        if task.status == "running":
            deadline = task.lease_expires_at or current
            delays.append((deadline - current).total_seconds() + 1)
        elif task.status == "queued":
            state = hints[task.id] if task.id in hints else task.state
            after = state.get("retry_after", 0) - current.timestamp()
            if after > 0:
                delays.append(after)
        elif task.status == "waiting_job":
            # media.generate emits an immediate transactional completion signal.
            # Only stretch the fallback sweep once a running receipt is stable.
            # This does not change provider polling or consume an action slot.
            state = hints[task.id] if task.id in hints else task.state
            data = state.get("job_receipt", {}).get("data", {})
            since = state.get("job_receipt_observed_at")
            stable = (
                state.get("waiting_tool") == "media.generate"
                and data.get("job_id") == state.get("waiting_job_id")
                and data.get("status") == "running"
                and isinstance(since, (float, int))
                and current.timestamp() - since >= 300
            )
            delays.append(300 if stable else 60)
        elif task.status in {"waiting_candidate", "waiting_transcription", "waiting_import"}:
            delays.append(60)
        elif task.status == "uncertain":
            delays.append(120)
    return max(1, math.ceil(min(delays)))


def inspect_run(sessions, run_id):
    with sessions() as db:
        try:
            wait_hints = {}
            run, rows = service.maintain(
                db, run_id, orchestrator="temporal", wait_hints=wait_hints,
            )
        except Forbidden:
            runtime.revoke(db, run_id)
            run, rows = db.get(ProductionRun, run_id), []
        if not run:
            return {"status": "absent", "terminal": True}
        if run.conversation_id and (db.is_modified(run) or any(db.is_modified(t) for t in rows)):
            from app.modules.conversation.production import publish

            db.flush()
            publish(db, run)
        if run.status in service.TERMINAL:
            wake.retire(db, run_id)
            result = {"status": run.status, "terminal": True}
        else:
            ready = len(service.dispatchable(run, rows, hints=wait_hints))
            delay = next_delay(rows, ready, wait_hints=wait_hints)
            if ready:
                ready = min(ready, resources.available_slots(db, run))
                if not ready:
                    # Cross-run capacity releases don't signal this workflow. Space
                    # out contending runs without reserving a slot in the queue.
                    delay = min(delay, 10 + run.id.int % 11)
            result = {
                "status": run.status,
                "terminal": False,
                "ready": ready,
                "parallel": run.policy["max_parallel"],
                "delay": delay,
                "action_timeout": settings.production_action_timeout_seconds,
            }
        db.commit()
        return result


def dispatch_run(sessions, run_id):
    ticket = runtime._schedule(sessions, run_id, allow_dispatch=True, orchestrator="temporal")
    if ticket:
        runtime.execute(ticket, sessions)
    return bool(ticket)


def _bounded_call(fn, sessions, run_id):
    try:
        return fn(sessions, uuid.UUID(run_id))
    except Exception as exc:
        # Raw SQL, provider errors and stack locals must never enter workflow history.
        log.warning("production activity %s interrupted (%s)", fn.__name__, type(exc).__name__)
        raise ApplicationError(
            "Production storage or worker unavailable", type="Interrupted"
        ) from None


class Activities:
    def __init__(self, sessions=SessionLocal, *, action_pool=None):
        self.sessions = sessions
        self.action_pool = action_pool

    @activity.defn(name="production.inspect.v1")
    async def inspect(self, run_id: str) -> dict:
        return await asyncio.to_thread(_bounded_call, inspect_run, self.sessions, run_id)

    @activity.defn(name="production.dispatch.v1")
    async def dispatch(self, run_id: str) -> bool:
        # A long model call must never occupy the last thread used by inspection,
        # signal delivery or readiness. Propagate locale and activity context.
        task = asyncio.get_running_loop().run_in_executor(
            self.action_pool,
            contextvars.copy_context().run,
            _bounded_call,
            dispatch_run,
            self.sessions,
            run_id,
        )
        try:
            while True:
                activity.heartbeat()
                done, _ = await asyncio.wait([task], timeout=15)
                if done:
                    return task.result()
        finally:
            # Prevent queued work from starting after activity cancellation. A
            # thread already executing is still fenced by its database lease.
            task.cancel()
