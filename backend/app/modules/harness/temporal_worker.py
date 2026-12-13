"""Standalone worker: python -m app.modules.harness.temporal_worker."""

import argparse
import asyncio
import logging
import signal
from concurrent.futures import ThreadPoolExecutor
from contextlib import AsyncExitStack, asynccontextmanager, suppress
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from temporalio.api.enums.v1 import TaskQueueType
from temporalio.api.taskqueue.v1 import TaskQueue
from temporalio.api.workflowservice.v1 import DescribeTaskQueueRequest
from temporalio.client import Client
from temporalio.common import WorkflowIDConflictPolicy, WorkflowIDReusePolicy
from temporalio.service import RPCError
from temporalio.worker import Worker

from app.core.config import settings
from app.core.database import SessionLocal
from app.core.temporal_probe import ContainerHeartbeat
from app.modules.harness import wake, wake_listener
from app.modules.harness.temporal_activities import Activities
from app.modules.harness.temporal_flow import ProductionFlow
from app.modules.harness.temporal_logs import sdk_runtime

log = logging.getLogger(__name__)

# Explicit start input so even a replay by an older worker uses this boundary.
# A cold worker replays an entire segment before it can process a signal.
# Existing histories started with just the run ID keep their original default.
HISTORY_TURNS = 128
HEALTH_INTERVAL = 10
RELAY_RESTART_DELAY = 3


def workflow_id(run_id):
    return f"inspiration-production-{run_id}"


async def connect():
    return await Client.connect(
        settings.temporal_address,
        runtime=sdk_runtime(),
        namespace=settings.temporal_namespace,
        tls=settings.temporal_tls or bool(settings.temporal_api_key),
        api_key=settings.temporal_api_key or None,
        connect_timeout=timedelta(seconds=settings.temporal_rpc_timeout_seconds),
    )


def failure_code(exc):
    # Never put exception messages, payloads or endpoint details in the outbox.
    return f"RPCError.{exc.status.name}" if isinstance(exc, RPCError) else type(exc).__name__[:80]


async def deliver(client, delivery, queue):
    try:
        await client.start_workflow(
            ProductionFlow.run,
            args=[str(delivery.run_id), HISTORY_TURNS],
            id=workflow_id(delivery.run_id),
            task_queue=queue,
            # Time for one coordinator task, including cold replay. Does not
            # extend execution leases, model timeouts or external job deadlines.
            task_timeout=timedelta(seconds=30),
            start_signal="wake",
            id_conflict_policy=WorkflowIDConflictPolicy.USE_EXISTING,
            id_reuse_policy=WorkflowIDReusePolicy.ALLOW_DUPLICATE,
            rpc_timeout=timedelta(seconds=settings.temporal_rpc_timeout_seconds),
        )
    except Exception as exc:
        return delivery, failure_code(exc)
    return delivery, None


async def pump(client, sessions=SessionLocal):
    count, _ = await _pump_batch(client, sessions)
    return count


async def _pump_batch(client, sessions):
    queue = settings.temporal_task_queue
    rows, next_due = await asyncio.to_thread(wake.take_batch, sessions)
    if rows:
        results = await asyncio.gather(*(deliver(client, row, queue) for row in rows))
        following = await asyncio.to_thread(wake.settle, sessions, results)
        next_due = min(next_due, following) if next_due else following
        if failed := sum(error is not None for _, error in results):
            codes = sorted({code for _, code in results if code})
            log.warning("Temporal signals delayed for %s runs (%s)", failed, ", ".join(codes))
    return len(rows), next_due


async def queue_health(client, *, started=False):
    """Verify the configured namespace and both queues, even with no user runs."""
    queue = settings.temporal_task_queue

    async def describe(name, kind):
        return await client.workflow_service.describe_task_queue(
            DescribeTaskQueueRequest(
                namespace=client.namespace, task_queue=TaskQueue(name=name), task_queue_type=kind
            ),
            retry=True, timeout=timedelta(seconds=settings.temporal_rpc_timeout_seconds),
        )

    control, inspections, actions = await asyncio.gather(
        describe(queue, TaskQueueType.TASK_QUEUE_TYPE_WORKFLOW),
        describe(queue, TaskQueueType.TASK_QUEUE_TYPE_ACTIVITY),
        describe(queue + "-actions", TaskQueueType.TASK_QUEUE_TYPE_ACTIVITY),
    )
    # A fully occupied activity worker can legitimately stop polling while
    # still running long actions. Require both activity queues at startup and
    # keep checking control-plane pollers and RPC access throughout its lifetime.
    return bool(control.pollers and (started or (inspections.pollers and actions.pollers)))


@dataclass
class DeliveryProgress:
    last_sweep: datetime | None = None
    probe: ContainerHeartbeat | None = None


async def health_monitor(client, sessions, progress):
    """Probe independently. Pollers alone cannot prove that signals can leave the DB."""
    published = None
    while True:
        delay = HEALTH_INTERVAL
        try:
            if await queue_health(client, started=published is not None):
                checked = progress.last_sweep
                if checked is not None and checked != published:
                    # Preserve the time of the sweep even after a slow health RPC.
                    await asyncio.to_thread(wake.mark_healthy, sessions, seen_at=checked)
                    if progress.probe:
                        # The DB row may belong to a healthy peer. Only update
                        # this process's private marker after its own DB round trip.
                        progress.probe.publish(checked)
                    published = checked
                elif checked is None:
                    # The initial RPC may win the race with the first outbox read.
                    delay = min(1, delay)
        except Exception as exc:
            log.warning("Temporal health probe failed (%s)", failure_code(exc))
        await asyncio.sleep(delay)


async def relay(client, sessions, *, probe=None):
    async with wake_listener.watch(sessions) as hints, asyncio.TaskGroup() as tasks:
        progress = DeliveryProgress(probe=probe)
        tasks.create_task(health_monitor(client, sessions, progress))
        while True:
            try:
                # Never clear a notification received during an in-flight RPC.
                hints.changed.clear()
                count, next_due = await _pump_batch(client, sessions)
                progress.last_sweep = datetime.now(UTC)
                if count < wake.BATCH:
                    await hints.wait(next_due)
            except Exception as exc:
                log.warning("Temporal delivery outbox unavailable (%s)", failure_code(exc))
                await asyncio.sleep(3)


async def supervise_relay(client, sessions, *, probe=None):
    """Restart the publisher independently, leaving ongoing action leases untouched."""
    while True:
        try:
            await relay(client, sessions, probe=probe)
        except Exception as exc:
            log.error("Temporal relay restarting (%s)", failure_code(exc))
        else:
            log.error("Temporal relay stopped unexpectedly, restarting")
        finally:
            if probe:
                with suppress(OSError):
                    probe.clear()
        await asyncio.sleep(RELAY_RESTART_DELAY)


@asynccontextmanager
async def workers(client, sessions=SessionLocal, *, enable_relay=True, probe=None):
    # Register exactly the same domain tools as the API, without starting its lifespan.
    from app.main import app  # noqa: F401

    queue = settings.temporal_task_queue
    async with AsyncExitStack() as stack:
        action_pool = ThreadPoolExecutor(
            max_workers=settings.temporal_worker_concurrency, thread_name_prefix="temporal-action"
        )
        stack.callback(action_pool.shutdown, wait=False, cancel_futures=True)
        actions = Activities(sessions, action_pool=action_pool)
        await stack.enter_async_context(
            Worker(
                client,
                task_queue=queue,
                workflows=[ProductionFlow],
                activities=[actions.inspect],
                max_concurrent_activities=4,
                graceful_shutdown_timeout=timedelta(seconds=15),
            )
        )
        await stack.enter_async_context(
            Worker(
                client,
                task_queue=queue + "-actions",
                activities=[actions.dispatch],
                max_concurrent_activities=settings.temporal_worker_concurrency,
                graceful_shutdown_timeout=timedelta(seconds=30),
            )
        )
        publisher = (
            asyncio.create_task(supervise_relay(client, sessions, probe=probe))
            if enable_relay else None
        )
        try:
            yield
        finally:
            if publisher:
                publisher.cancel()
                with suppress(asyncio.CancelledError):
                    await publisher


async def serve(*, probe=None):
    if probe:
        probe.clear()
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        with suppress(NotImplementedError):
            loop.add_signal_handler(sig, stop.set)
    while not stop.is_set():
        try:
            client = await connect()
            async with workers(client, probe=probe):
                log.info("Temporal production worker ready")
                await stop.wait()
        except Exception as exc:
            log.error("Temporal worker restarting (%s)", type(exc).__name__)
            with suppress(TimeoutError):
                await asyncio.wait_for(stop.wait(), 5)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--container-probe", action="store_true",
        help="Update this worker's marker in a private /run/inspiration-worker tmpfs.",
    )
    args = parser.parse_args()
    asyncio.run(serve(probe=ContainerHeartbeat() if args.container_probe else None))
