"""Deterministic orchestration. No ORM, user content, leases or credentials in history."""

import asyncio
from datetime import timedelta

from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError


@workflow.defn(name="InspirationProductionV1")
class ProductionFlow:
    """A durable, independently wakeable coordinator per application run."""

    def __init__(self):
        self.epoch = 0
        self.turns = 0
        self.state = "starting"
        self.pending: list[asyncio.Task] = []
        self.recheck = False

    @workflow.signal
    def wake(self):
        # Signals are just hints. The next transactional inspection reads all changes.
        self.epoch += 1

    @workflow.query
    def progress(self) -> dict:
        return {
            "status": self.state,
            "turns": self.turns,
            "in_flight": sum(not t.done() for t in self.pending),
        }

    async def _action(self, run_id: str, timeout: int):
        try:
            # Admission/lease is acquired by the activity when it actually starts,
            # never while queued. Side effects have application-owned retry rules.
            claimed = await workflow.execute_activity(
                "production.dispatch.v1",
                run_id,
                task_queue=workflow.info().task_queue + "-actions",
                start_to_close_timeout=timedelta(seconds=timeout),
                heartbeat_timeout=timedelta(seconds=60),
                retry_policy=RetryPolicy(maximum_attempts=1),
            )
            if not claimed:
                self.recheck = True
        except ActivityError:
            self.recheck = True
        finally:
            self.epoch += 1

    async def _wait(self, observed: int, seconds: int):
        try:
            await workflow.wait_condition(lambda: self.epoch != observed, timeout=seconds)
        except TimeoutError:
            pass

    async def _drain(self, *, withdraw: bool):
        # Only the coordinator's request is canceled. Already claimed work still
        # obeys its application lease and any accepted media retains its receipt.
        if withdraw:
            for task in self.pending:
                task.cancel()
        await asyncio.gather(*self.pending, return_exceptions=withdraw)
        self.pending.clear()

    @workflow.run
    async def run(self, run_id: str, rollover: int = 256) -> str:
        drain_checks = 0
        while True:
            self.pending = [t for t in self.pending if not t.done()]
            rotating = self.turns >= rollover or workflow.info().is_continue_as_new_suggested()
            if rotating and self.pending:
                if workflow.patched("inspect-while-draining-v1"):
                    # An offline action queue must not prevent cancellation. Stop
                    # adding actions, but keep inspecting signals while we drain.
                    # Bound extra history even during a prolonged queue outage.
                    drain_checks += 1
                    if drain_checks > 128:
                        await self._drain(withdraw=True)
                else:
                    await self._drain(withdraw=False)
            if rotating and not self.pending:
                await workflow.wait_condition(workflow.all_handlers_finished)
                # A signal received while draining is covered by the very first
                # inspection of the new history, including a late manual retry.
                workflow.continue_as_new(args=[run_id, rollover])
            observed = self.epoch
            if self.recheck:
                self.recheck = False
                await self._wait(observed, 3)
                observed = self.epoch
            self.turns += 1
            try:
                plan = await workflow.execute_activity(
                    "production.inspect.v1",
                    run_id,
                    start_to_close_timeout=timedelta(seconds=60),
                    retry_policy=RetryPolicy(maximum_attempts=4),
                )
            except ActivityError:
                self.state = "recovering"
                await self._wait(observed, 30)
                continue
            self.state = plan["status"]
            if plan["terminal"]:
                if self.pending:
                    await self._drain(withdraw=workflow.patched("withdraw-terminal-actions-v1"))
                if observed == self.epoch:
                    return self.state
                continue
            slots = 0 if rotating else min(plan["ready"], plan["parallel"] - len(self.pending))
            for _ in range(slots):
                self.pending.append(
                    asyncio.create_task(self._action(run_id, plan["action_timeout"]))
                )
            # Completion, user input, provider receipts and timers can all wake us.
            # No polling thread/connection is held during external or human waits.
            await self._wait(observed, plan["delay"])
