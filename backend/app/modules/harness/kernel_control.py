"""Explicit model replacement before resuming or retrying a production decision.

Switching changes future decisions only. Project data, completed tasks, tool
receipts, budgets and approval grants remain owned by the production system.
"""

import uuid

from pydantic import Field, field_validator
from sqlalchemy import or_, select
from sqlalchemy.orm import load_only

from app.core.errors import CapabilityUnsupported, Conflict, Forbidden
from app.core.localization import display, msg
from app.core.permissions import require
from app.models.harness import ProductionEvent
from app.models.harness import ProductionTask as Task
from app.modules.harness import (
    checkpoint,
    kernel,
    kernel_modalities,
    resources,
    retry,
    schemas,
    service,
)
from app.modules.harness.context import revalidate_context


class SwitchKernelRequest(schemas.Strict):
    engine: str = Field(min_length=1, max_length=64, pattern=r"^[a-zA-Z0-9_.-]+$")
    provider: str | None = Field(default=None, min_length=1, max_length=120)
    expected_revision: int = Field(ge=1)
    request_key: uuid.UUID
    protocol_version: int = Field(default=1, ge=1)

    @field_validator("provider")
    @classmethod
    def nonblank_provider(cls, value):
        if value is not None and not value.strip():
            raise ValueError(display('harness.theModelConfigurationNameCannotBeEmpty'))
        return value


def switch(db, ctx, run_id, request: SwitchKernelRequest | dict, *, view="full"):
    data = SwitchKernelRequest.model_validate(request)
    live = revalidate_context(db, ctx)
    require(live.role, "agent.run")
    db.flush()
    run = service.get_run(db, live, run_id, lock=True)
    if run.created_by != live.user.id:
        raise Forbidden(msg('harness.youCanOnlySwitchTheExecutionKernelForTasks'))

    payload = data.model_dump(mode="json")
    prior = db.scalar(
        select(ProductionEvent).where(
            ProductionEvent.run_id == run.id,
            ProductionEvent.request_key == data.request_key,
        )
    )
    if prior:
        if prior.kind != "user.switch_kernel" or prior.payload.get("request") != payload:
            raise Conflict(msg('harness.theSameRequestIdentifierCannotBeUsedForSwitchingTo'))
        return service.response(db, live, run, view)
    if run.revision != data.expected_revision:
        raise Conflict(
            msg("harness.taskStatusHasBeenUpdatedPleaseRefreshThePage"), {"revision": run.revision}
        )
    # A closed model-only failure is also quiescent. Updating the route
    # must not reopen its workflow or spend the user's manual retry.
    failed = run.status == "failed" and run.engine == data.engine == "cloud_llm"
    if run.status != "paused" and not failed:
        raise Conflict(msg('harness.pauseTheTaskFirstSwitchTheKernelAfterCompleting'))
    # Avoid loading completed media results, specifications and old prompts
    # when inspecting an otherwise idle graph with hundreds of steps.
    rows = db.scalars(
        select(Task)
        .where(
            Task.run_id == run.id,
            or_(
                Task.status == "running",
                Task.lease_token.is_not(None),
                Task.error["code"].astext == resources.MODEL_STOP,
                (Task.status == "failed") & Task.error.op("?")("model_service"),
                Task.status.not_in(service.TERMINAL) & (
                    Task.state.op("?")("pending_action") | Task.state.op("?")("model_waits")
                ),
            ),
        )
        .options(load_only(
            Task.id, Task.kind, Task.status, Task.lease_token, Task.state, Task.error
        ))
        .execution_options(populate_existing=True)
    ).all()
    if failed and not any(
        t.status == "failed" and t.error.get("model_service") is True
        and retry.control_error(run, t).get("retryable") is True for t in rows
    ):
        raise Conflict(msg("harness.pauseTheTaskFirstSwitchTheKernelAfterCompleting"))
    if any(t.status == "running" or t.lease_token is not None for t in rows):
        # An expired lease is still unresolved work; do not implicitly reconcile or retry it.
        raise Conflict(msg('harness.thereAreStillStepsInProgressOrPendingVerificationPlease'))

    adapter = kernel.get_kernel(data.engine)
    if (
        data.protocol_version != kernel.PROTOCOL_VERSION
        or getattr(adapter, "protocol_version", kernel.PROTOCOL_VERSION) != kernel.PROTOCOL_VERSION
    ):
        raise CapabilityUnsupported(
            msg("harness.theExecutionEngineIsIncompatibleWithTheCurrentProject")
        )
    binding = {}
    origin = None
    if data.engine == "cloud_llm":
        resolved = kernel_modalities.resolve_cloud_input(
            db, live, data.provider, for_request=True
        )
        # Validate and pin the *same* concrete route that will make the next
        # decision, even when the selector is a weighted logical model.
        binding = kernel_modalities.route_binding(resolved)
        origin = retry.model_origin(resolved["config"])
    elif data.provider is not None:
        raise CapabilityUnsupported(
            msg("harness.thisKernelDoesNotUseTextModelConfigurationPleaseDo")
        )

    previous = {"engine": run.engine, "provider": run.model_provider}
    current = {"engine": data.engine, "provider": data.provider}
    run.context = {
        **{
            key: value for key, value in run.context.items()
            if key not in {"kernel_binding", "kernel_profile"}
        },
        **binding,
        # A manual pause normally permits read-only guidance. After a
        # model change even that lane waits for explicit permission to run.
        **({} if failed else {"awaiting_model_resume": True}),
    }
    if run.error.get("code") == resources.MODEL_STOP:
        run.error = {}
    discarded = []
    now = service.now().timestamp()
    for task in rows:
        if task.error.get("code") == resources.MODEL_STOP:
            task.error = {}
        retry.select_model_wait(task, origin, now)
        if (
            (task.kind == "agent" or "pending_model_context" in task.state)
            and task.status not in service.TERMINAL
            and "pending_action" in task.state
            and not checkpoint.pending_origin(task.state)
        ):
            task.state = {
                key: value for key, value in task.state.items()
                if key not in {"pending_action", "pending_memory_versions", "pending_model_context"}
            }
            discarded.append(str(task.id))
    # Keep tasks and their original revisions intact: a switch must never replay completed work.
    run.engine, run.model_provider = data.engine, data.provider
    run.revision += 1
    service.event(
        db,
        run,
        "user.switch_kernel",
        {
            "request": payload,
            "previous": previous,
            "current": current,
            "protocol_version": kernel.PROTOCOL_VERSION,
            "discarded_pending_action_tasks": discarded,
        },
        actor_id=live.user.id,
        request_key=data.request_key,
        notify=not failed,
    )
    db.flush()
    service.publish_transition(db, run)
    return service.response(db, live, run, view)
