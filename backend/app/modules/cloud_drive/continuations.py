"""One OAuth completion may release exactly one suspended, owner-scoped search."""

import uuid

from pydantic import BaseModel, ConfigDict
from sqlalchemy import select

from app.core.errors import Conflict
from app.core.localization import msg
from app.models.conversation import Conversation
from app.models.harness import ProductionRun, ProductionTask
from app.modules.harness import service


class Continuation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    run_id: uuid.UUID
    task_id: uuid.UUID
    request_id: uuid.UUID


def locate(db, user_id, provider, target: Continuation):
    # Follow the existing send lock order. Never wake a replacement, another user's
    # conversation or a manually paused/canceled task on a late browser callback.
    conversation = db.scalar(
        select(Conversation)
        .join(ProductionRun, ProductionRun.conversation_id == Conversation.id)
        .where(
            ProductionRun.id == target.run_id,
            ProductionRun.created_by == user_id,
            ProductionRun.project_id == Conversation.project_id,
            Conversation.created_by == user_id,
            Conversation.archived_at.is_(None),
        )
        .with_for_update(of=Conversation)
    )
    if not conversation:
        raise Conflict(msg("drive.staleRequest"))
    run = db.get(ProductionRun, target.run_id, with_for_update=True, populate_existing=True)
    if (
        not run
        or run.created_by != user_id
        or run.conversation_id != conversation.id
        or run.status != "needs_attention"
        or run.context.get("guidance_pending")
    ):
        raise Conflict(msg("drive.staleRequest"))
    task = db.scalar(
        select(ProductionTask)
        .where(
            ProductionTask.id == target.task_id,
            ProductionTask.run_id == run.id,
            ProductionTask.status == "waiting_input",
        )
        .execution_options(populate_existing=True)
    )
    pending = task and task.state.get("connection_request")
    if (
        not pending
        or pending["provider"] != provider
        or pending["request_id"] != str(target.request_id)
    ):
        raise Conflict(msg("drive.staleRequest"))
    service.execution_context(db, run)
    return run, task


def release(db, pair, consent):
    from app.modules.tools.registry import fingerprint

    run, task = pair
    state = dict(task.state)
    pending = state.pop("connection_request")
    action = state.pop("connection_action")
    state.pop("question", None)
    provider = pending["provider"]
    clients = dict(run.context["drive_access"])
    if consent:
        clients[provider] = str(consent)
        if (
            action.get("tool") == "cloud.search"
            and not action["arguments"].get("cursor")
            and (not action["arguments"].get("folder"))
        ):
            # Re-run the exact suspended listing without consuming a model turn.
            state["pending_action"] = action
            state["connection_retry"] = fingerprint(action)
        else:
            # No stale handles after the user changed the connected account.
            state["decision_feedback"] = f"{provider} 已重新连接，请按用户原要求重新搜索后读取。"
    else:
        clients.pop(provider, None)
        state["decision_feedback"] = f"用户本次跳过 {provider}，不要再次请求连接或声称读过文件。"
    run.context = {**run.context, "drive_access": clients}
    task.state, task.status, task.result = state, "queued", {}
    run.status = "queued"
    run.revision += 1
    service.event(
        db,
        run,
        "user.app_connected" if consent else "user.app_skipped",
        {"task_id": str(task.id), "provider": provider},
        actor_id=run.created_by,
        request_key=uuid.UUID(pending["request_id"]),
    )
    db.flush()
    service.reconcile(db, run)
    service.publish_transition(db, run)
    return destination(run)


def destination(run):
    return f"/projects/{run.project_id}/workbench?view=chat&conversation={run.conversation_id}"
