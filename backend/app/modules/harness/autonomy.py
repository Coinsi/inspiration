"""Explicit, per-run standing consent for ordinary, quoted media batches only."""

import uuid

from sqlalchemy import Integer, func, select

from app.core.errors import AppError, Conflict, Forbidden
from app.core.localization import msg
from app.core.permissions import require
from app.models.harness import ProductionEvent, ProductionTask
from app.modules.harness import schemas, service


def _scope(plan):
    providers = set()
    count = 0
    for item in plan.tasks:
        if (
            item.kind != "tool"
            or item.tool != "media.generate"
            or item.expected_output != "artifact"
        ):
            return None
        args = item.arguments
        count += int(args.get("count", 1))
        providers.add((args.get("request_type"), args.get("provider")))
    return providers, count


def _eligible(run, pending, plan):
    consent = run.context.get("automation")
    if not (
        consent
        and run.conversation_id
        and pending
        and not pending.parent_id
        and pending.key == "coordinator"
        and run.context.get("task_generation_grants")
        and not any(
            run.context.get(key)
            for key in (
                "automation_revoked",
                "guidance_pending",
                "direct_request",
                "quote_only",
                "side_for",
            )
        )
    ):
        return False
    state = pending.state
    estimate = state.get("pending_plan_estimate") or {}
    from app.modules.harness.chat_inputs import review

    if (
        not state.get("pending_media_plan")
        or not state.get("pending_quote_pins")
        or estimate.get("status") != "estimated"
        or estimate.get("changes")
        or estimate.get("input_review")
        or review(run, pending, plan)
        or estimate.get("minimum_budget", 1000001) > consent["budget_points"]
        or state.get("review")
        or not (scope := _scope(plan))
    ):
        return False
    # Automatic generation must not skip the explicit timing acknowledgement
    # shown on a storyboard whose requested shot lengths cannot be honored.
    seconds = estimate.get("shot_seconds") or []
    for step, duration in zip(plan.tasks, seconds, strict=False):
        if (step.arguments.get("request_type") == "video" and duration
                and duration != (step.arguments.get("provider_params") or {}).get("duration")):
            return False
    providers, count = scope
    if not count or count + consent.get("used", 0) > consent["max_outputs"]:
        return False
    locked = {(p["media"], p["provider"]) for p in consent.get("providers", [])}
    if not all(m in consent["media"] and p for m, p in providers):
        return False
    if consent["mode"] == "smart" and locked:
        return providers <= locked
    return all((m, p) in locked or not any(k == m for k, _ in locked) for m, p in providers)


def record(run, pending, plan):
    """Count authorized outputs, including those that have not been dispatched yet."""
    if not _eligible(run, pending, plan):
        run.context = {**run.context, "automation_revoked": True}
        return
    consent = run.context["automation"]
    if run.policy["budget_points"] != consent["budget_points"]:
        run.context = {**run.context, "automation_revoked": True}
        return
    providers, count = _scope(plan)
    providers.update((p["media"], p["provider"]) for p in consent.get("providers", []))
    run.context = {
        **run.context,
        "automation": {
            **consent,
            "used": consent.get("used", 0) + count,
            "providers": [{"media": m, "provider": p} for m, p in sorted(providers)],
        },
    }


def try_batch(db, ctx, run, task, plan):
    consent = run.context.get("automation")
    if (
        not consent
        or run.status != "needs_plan_approval"
        or run.context.get("pending_plan_task_id") != str(task.id)
        or not _eligible(run, task, plan)
        or (consent["mode"] == "smart" and not consent.get("providers"))
    ):
        return
    # Use the exact approval transaction. It re-reads permissions, model, price,
    # references and reserved costs and pins each job. No dispatch in a savepoint.
    try:
        with db.begin_nested():
            key = uuid.uuid5(task.id, f"consent:{task.attempts}")
            service.control_locked(
                db,
                ctx,
                run,
                schemas.Control(
                    request_key=key,
                    action="approve_plan",
                    expected_revision=run.revision,
                    budget_points=consent["budget_points"],
                ),
            )
            if str(key) in run.context.get("plan_grants", []):
                service.event(
                    db,
                    run,
                    "plan.auto_approved",
                    {
                        "mode": consent["mode"],
                        "task_id": str(task.id),
                        "grant": str(key),
                        "outputs": _scope(plan)[1],
                    },
                )
            else:
                run.context = {**run.context, "automation_revoked": True}
            db.flush()
    except AppError:
        # Ordinary review remains available. Database or programming errors
        # must propagate so the lease/replay protocol can recover.
        run.context = {**run.context, "automation_revoked": True}
    service.publish_transition(db, run)
    return True


def _approved_count(db, run):
    # Older in-flight runs predate the aggregate. Read just the authorized
    # output counts once on the first edit, never the complete task graph.
    if "approved_media_count" in run.context:
        return run.context["approved_media_count"]
    count = (run.context.get("automation") or {}).get("used", 0)
    if grants := run.context.get("plan_grants"):
        quantity = ProductionTask.specification[("arguments", "count")].astext.cast(Integer)
        prior = db.scalar(
            select(func.sum(func.coalesce(quantity, 1))).where(
                ProductionTask.run_id == run.id,
                ProductionTask.specification["tool"].astext == "media.generate",
                ProductionTask.state["generation_grant"].astext.in_(grants),
            )
        )
        count = max(count, prior or 0)
    return count


def _result(run):
    return {
        "run_id": str(run.id),
        "revision": run.revision,
        "event_sequence": run.event_sequence,
        "status": run.status,
        "automation": run.context.get("automation"),
        "automation_version": run.context.get("automation_version", 0),
        "automation_revoked": bool(run.context.get("automation_revoked")),
        "approved_media_count": run.context.get("approved_media_count", 0),
    }


def change(db, ctx, conversation, run, data):
    """Update future batches under the conversation and run locks.

    A separate version fences concurrent edits without invalidating a live
    worker, a user question, or a candidate review bound to the run revision.
    Only a matching, explicitly selected open quote may advance immediately.
    """
    require(ctx.role, "agent.run")
    if (run.created_by != ctx.user.id or run.project_id != ctx.project.id
            or run.conversation_id != conversation.id):
        raise Forbidden(msg("harness.iCanOnlyInitiateProductionTasksMyself"))
    if conversation.archived_at:
        raise Conflict(msg("conversation.restoreThisConversationBeforeSendingMoreMessages"))
    request = data.model_dump(mode="json")
    prior = db.scalar(select(ProductionEvent).where(
        ProductionEvent.run_id == run.id, ProductionEvent.request_key == data.request_key
    ))
    if prior:
        if prior.kind != "user.change_automation" or prior.payload.get("request") != request:
            raise Conflict(msg(
                "harness.theSameRequestIdentifierCannotBeUsedForDifferentOperations"
            ))
        return _result(run)
    if (run.status not in service.ACTIVE or run.context.get("side_for")
            or run.context.get("direct_request") or not run.context.get("task_generation_grants")):
        raise Conflict(msg("during.mainOnly"))
    version = run.context.get("automation_version", 0)
    if run.revision != data.expected_revision or version != data.expected_version:
        raise Conflict(msg("conversation.productionStatusHasChangedPleaseRefreshThePageAnd"))
    pending = None
    if data.pending_event_sequence is not None:
        if (data.pending_event_sequence != run.event_sequence or run.status != "needs_plan_approval"
                or not data.automation or data.automation.mode != "continuous"):
            raise Conflict(msg("harness.theApprovedPlanHasBecomeInvalidPleaseRefreshThe"))
        if task_id := run.context.get("pending_plan_task_id"):
            pending = db.scalar(select(ProductionTask).where(
                ProductionTask.run_id == run.id, ProductionTask.id == uuid.UUID(task_id),
                ProductionTask.status == "waiting_plan",
            ))
    used = _approved_count(db, run)
    before = run.context.get("automation") or {}
    update = {
        "automation_revoked": data.automation is None,
        "automation_version": version + 1,
        "approved_media_count": used,
    }
    if data.automation:
        # Never accept client-provided usage, provider locks or delivery grants.
        setting = {**data.automation.model_dump(), "used": used}
        if not run.context.get("automation_revoked") and before.get("mode") == setting["mode"]:
            setting["providers"] = before.get("providers", [])
        update["automation"] = setting
    run.context = {**run.context, **update}
    service.event(db, run, "user.change_automation", {"request": request},
                  actor_id=ctx.user.id, request_key=data.request_key, notify=False)
    db.flush()
    # Reuse the exact pinned quote, pricing, capability and spend checks used
    # by the worker. Never release an unrelated review, pause or question.
    if not (pending and pending.state.get("pending_media_plan") and try_batch(
        db, ctx, run, pending, schemas.Plan.model_validate(pending.state["pending_plan"])
    )):
        service.publish_transition(db, run)
    return _result(run)


def revoke(db, ctx, run, message, data, key):
    from app.core.localization import label_ref
    from app.modules.conversation import during_run
    from app.modules.conversation.reply_copy import assemble

    if run.status not in service.ACTIVE or not run.context.get("automation"):
        raise Conflict(msg("during.mainOnly"))
    if not run.context.get("automation_revoked"):
        run.context = {**run.context, "automation_revoked": True}
        run.revision += 1
        service.event(db, run, "user.revoke_automation", {}, actor_id=ctx.user.id, request_key=key)
        db.flush()
        service.publish_transition(db, run)
    result = during_run.receipt(db, run, message, data)
    message.content, spans = assemble([label_ref("during.revoked")])
    message.context = {**message.context, "system_copy": spans}
    return result
