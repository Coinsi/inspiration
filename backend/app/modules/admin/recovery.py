"""Narrow admin interventions. No replay of the original user or generation command."""

import hashlib
import uuid
from datetime import UTC, datetime, timedelta
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from app.core import audit
from app.core.config import settings
from app.core.errors import Conflict, NotFound
from app.core.localization import msg
from app.models.harness import ProductionEvent, ProductionRun, ProductionTask
from app.modules.admin import tasks, trace
from app.modules.harness import service, validation_stage, wake


class Intervention(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    action: Literal["wake", "recheck_media"]
    request_key: uuid.UUID
    revision: int = Field(ge=1)
    sequence: int = Field(ge=0)
    reason: str = Field(min_length=1, max_length=300)


def apply(db, actor, run_id, data):
    run = db.scalar(
        select(ProductionRun)
        .where(ProductionRun.id == run_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if not run:
        raise NotFound(msg("admin.taskNotFound"))
    key = uuid.uuid5(actor.id, "admin." + str(data.request_key))
    action = "admin.run." + data.action
    fingerprint = hashlib.sha256(data.model_dump_json().encode()).hexdigest()
    previous = db.scalar(
        select(ProductionEvent).where(
            ProductionEvent.run_id == run_id, ProductionEvent.request_key == key
        )
    )
    if previous:
        if previous.kind != action or previous.payload.get("hash") != fingerprint:
            raise Conflict(
                msg("harness.theSameRequestIdentifierCannotBeUsedForDifferentOperations")
            )
        return {"sequence": previous.sequence, "replayed": True}
    stale = msg("harness.taskStatusHasBeenUpdatedPleaseRefreshThePageService")
    if (
        data.revision != run.revision
        or data.sequence != run.event_sequence
        or (run.orchestrator == "temporal" and run.temporal_target != settings.temporal_target)
    ):
        raise Conflict(stale)
    service.execution_context(db, run)  # The owner must still have access.
    if data.action == "recheck_media":
        if run.status != "failed":
            raise Conflict(stale)
        # recheck_clip requires exactly one step and the original immutable output.
        rows = list(
            db.scalars(
                select(ProductionTask)
                .where(ProductionTask.run_id == run.id)
                .limit(2)
                .with_for_update()
            )
        )
        validation_stage.recheck_clip(db, run, rows)
        run.revision += 1
    elif (
        run.orchestrator != "temporal"
        or not run.temporal_target
        or run.status not in ("queued", "running")
        or run.updated_at > datetime.now(UTC) - timedelta(minutes=tasks.STALE_MINUTES)
        or db.scalar(
            select(ProductionTask.id)
            .where(ProductionTask.run_id == run.id, ProductionTask.status == "uncertain")
            .limit(1)
        )
        or db.scalar(
            select(trace.Job.id).where(*trace.scoped_jobs(run), tasks.uncertain_job()).limit(1)
        )
    ):
        raise Conflict(stale)

    # The actor/reason are only visible in the global audit record.
    event = service.event(db, run, action, {"hash": fingerprint}, request_key=key, notify=False)
    if run.orchestrator == "temporal":
        wake.enqueue(db, run)
    audit.record(
        db,
        user_id=actor.id,
        action=action,
        target_type="production",
        target_id=run.id,
        detail={"reason": data.reason, "sequence": event.sequence},
    )
    db.flush()
    if data.action == "recheck_media":
        service.reconcile(db, run, rows)
        service.publish_transition(db, run)
    return {"sequence": event.sequence, "replayed": False}
