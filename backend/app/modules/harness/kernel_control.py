"""Explicit kernel replacement on a paused application-owned production graph.

Switching changes future decisions only. Project data, completed tasks, tool
receipts, budgets and approval grants remain owned by the production system.
"""

import uuid

from pydantic import Field, field_validator
from sqlalchemy import select

from app.core.errors import CapabilityUnsupported, Conflict, Forbidden
from app.core.localization import display, msg
from app.core.permissions import require
from app.models.harness import ProductionEvent
from app.modules.harness import checkpoint, kernel, schemas, service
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
    if run.status != "paused":
        raise Conflict(msg('harness.pauseTheTaskFirstSwitchTheKernelAfterCompleting'))
    rows = service.tasks(db, run)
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
    if data.engine == "cloud_llm":
        from app.modules.assist.service import _engine

        configured = _engine(db, run.project_id, "cloud_llm", data.provider, user_id=live.user.id)
        if not all(
            isinstance(value, str) and value.strip()
            for value in (configured.base_url, configured.api_key, configured.model)
        ):
            raise CapabilityUnsupported(
                msg("harness.theTextModelHasNotBeenFullyConfiguredPleaseCheck")
            )
        # Configuration is resolved for validation only. Never persist decrypted credentials.
    elif data.provider is not None:
        raise CapabilityUnsupported(
            msg("harness.thisKernelDoesNotUseTextModelConfigurationPleaseDo")
        )

    previous = {"engine": run.engine, "provider": run.model_provider}
    current = {"engine": data.engine, "provider": data.provider}
    run.context = {
        key: value
        for key, value in run.context.items()
        if key not in {"kernel_binding", "kernel_profile"}
    }
    discarded = []
    for task in rows:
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
    )
    db.flush()
    return service.response(db, live, run, view)
