"""Standalone worker: python -m app.modules.harness.temporal_worker."""

import asyncio
import logging
import signal
from contextlib import AsyncExitStack, asynccontextmanager, suppress
from datetime import timedelta

from temporalio.client import Client
from temporalio.common import WorkflowIDConflictPolicy, WorkflowIDReusePolicy
from temporalio.worker import Worker

from app.core.config import settings
from app.core.database import SessionLocal
from app.modules.harness import wake
from app.modules.harness.temporal_activities import Activities
from app.modules.harness.temporal_flow import ProductionFlow

log = logging.getLogger(__name__)


def workflow_id(run_id):
    return f"inspiration-production-{run_id}"


async def connect():
    return await Client.connect(
        settings.temporal_address,
        namespace=settings.temporal_namespace,
        tls=settings.temporal_tls or bool(settings.temporal_api_key),
        api_key=settings.temporal_api_key or None,
        connect_timeout=timedelta(seconds=settings.temporal_rpc_timeout_seconds),
    )


async def deliver(client, delivery, queue):
    try:
        await client.start_workflow(
            ProductionFlow.run,
            str(delivery.run_id),
            id=workflow_id(delivery.run_id),
            task_queue=queue,
            start_signal="wake",
            id_conflict_policy=WorkflowIDConflictPolicy.USE_EXISTING,
            id_reuse_policy=WorkflowIDReusePolicy.ALLOW_DUPLICATE,
            rpc_timeout=timedelta(seconds=settings.temporal_rpc_timeout_seconds),
        )
    except Exception as exc:
        return delivery, type(exc).__name__[:80]
    return delivery, None


async def pump(client, sessions=SessionLocal):
    queue = settings.temporal_task_queue
    rows = await asyncio.to_thread(wake.take, sessions)
    if rows:
        results = await asyncio.gather(*(deliver(client, row, queue) for row in rows))
        await asyncio.to_thread(wake.settle, sessions, results)
        if failed := sum(error is not None for _, error in results):
            log.warning("Temporal signals delayed for %s runs", failed)
    return len(rows)


async def relay(client, sessions):
    loop = asyncio.get_running_loop()
    check_at = 0
    while True:
        try:
            if loop.time() >= check_at:
                if await client.service_client.check_health(
                    timeout=timedelta(seconds=settings.temporal_rpc_timeout_seconds)
                ):
                    await asyncio.to_thread(
                        wake.mark_healthy, sessions, settings.temporal_task_queue
                    )
                check_at = loop.time() + 10
            count = await pump(client, sessions)
            await asyncio.sleep(0 if count == wake.BATCH else 0.75)
        except Exception as exc:
            log.warning("Temporal relay unavailable (%s)", type(exc).__name__)
            await asyncio.sleep(3)


@asynccontextmanager
async def workers(client, sessions=SessionLocal, *, enable_relay=True):
    # Register exactly the same domain tools as the API, without starting its lifespan.
    from app.main import app  # noqa: F401

    actions = Activities(sessions)
    queue = settings.temporal_task_queue
    async with AsyncExitStack() as stack:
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
        publisher = asyncio.create_task(relay(client, sessions)) if enable_relay else None
        try:
            yield
        finally:
            if publisher:
                publisher.cancel()
                with suppress(asyncio.CancelledError):
                    await publisher


async def serve():
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        with suppress(NotImplementedError):
            loop.add_signal_handler(sig, stop.set)
    while not stop.is_set():
        try:
            client = await connect()
            async with workers(client):
                log.info("Temporal production worker ready")
                await stop.wait()
        except Exception as exc:
            log.error("Temporal worker restarting (%s)", type(exc).__name__)
            with suppress(TimeoutError):
                await asyncio.wait_for(stop.wait(), 5)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    asyncio.run(serve())
