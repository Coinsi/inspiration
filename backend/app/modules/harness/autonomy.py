"""Explicit, per-run standing consent for ordinary, quoted media batches only."""

import uuid

from app.core.errors import AppError, Conflict
from app.core.localization import msg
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
    if (
        not state.get("pending_media_plan")
        or not state.get("pending_quote_pins")
        or estimate.get("status") != "estimated"
        or estimate.get("changes")
        or estimate.get("minimum_budget", 1000001) > consent["budget_points"]
        or state.get("review")
        or not (scope := _scope(plan))
    ):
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
