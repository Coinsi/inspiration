"""Resolve a reply to one versioned run without granting broader authority."""

import uuid

from app.core.errors import Conflict
from app.core.localization import command_intent, msg
from app.modules.harness import guidance, schemas, service


def respond(db, ctx, run, key, content, expected_revision):
    if run.revision != expected_revision:
        raise Conflict(msg('conversation.productionProgressHasBeenUpdatedPleaseCheckTheLatest'))
    intent = command_intent(content)
    yes = intent == "confirm"
    no = intent == "reject"
    rows = [t for t in service.tasks(db, run) if t.status != "superseded"]
    pending = [
        t
        for t in rows
        if t.status in {"waiting_input", "waiting_review", "waiting_candidate", "waiting_plan"}
    ]

    def control(action, targets=(), **extra):
        service.control(
            db,
            ctx,
            run.id,
            schemas.Control(
                request_key=key,
                expected_revision=run.revision,
                action=action,
                task_ids=[t.id for t in targets],
                message=content,
                **extra,
            ),
        )

    # These commands are explicit and do not depend on interpreting "yes".
    if intent == "pause" and run.status not in {"paused", "succeeded", "canceled"}:
        control("pause")
        return None
    if intent == "cancel" and run.status not in {"succeeded", "canceled"}:
        control("cancel")
        return None
    if intent == "resume" and run.status == "paused":
        control("resume")
        return None
    if (
        yes
        and len(pending) <= 1
        and run.status == "needs_plan_approval"
        and not guidance.pending(run)
    ):
        # Preserve the already displayed budget; a short confirmation never raises it.
        control("approve_plan")
        return None
    if len(pending) == 1:
        task = pending[0]
        confirmation = task.state.get("guidance_confirmation")
        if yes and confirmation and guidance.pending(run) == confirmation["guidance_id"]:
            guidance.confirm(
                db, ctx, run.id, uuid.UUID(confirmation["guidance_id"]), key, expected_revision
            )
            return confirmation["guidance_id"]
        if not guidance.pending(run) and task.role != "impact":
            if task.status == "waiting_input":
                control("reply", [task])
                return None
            if task.status == "waiting_review" and (yes or no):
                review = task.state.get("review", {}).get("review", {})
                if (
                    review.get("tool") in {"object.propose_edit", "memory.propose"}
                    and task.state.get("review_id")
                ):
                    control(
                        "approve_tool" if yes else "reject_tool",
                        [task],
                        review_id=uuid.UUID(task.state["review_id"]),
                    )
                    return None
    # Ambiguous decisions and new instructions stay in the read-only impact flow.
    return guidance.receive(db, ctx, run.id, key, content)["guidance_id"]
