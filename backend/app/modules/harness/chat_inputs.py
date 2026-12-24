"""Preserve a chat's visual intent independently of model output and spend grants."""

from app.core.errors import Conflict
from app.core.localization import msg
from app.modules.harness import media_plan, plan_contracts, plan_quotes


def _source(raw):
    return raw.get("source_type", "generation"), str(raw.get("id"))


def _matches(image, ref):
    kind, ident = _source(image)
    return (
        str(ref.get(kind + "_id")) == ident
        and (not image.get("role") or ref.get("role", "reference") == image["role"])
    )


def focus(context, *, direct=False):
    """Keep a small expectation, never authority to send an image to a provider."""
    if (context.get("direct_request") and not direct) or context.get("side_for"):
        return None
    current = context.get("current_attachments", [])
    prior = context.get("chat_image_focus")
    if current:
        basis, items = "selection", current
    elif prior is not None:
        # Follow-up messages may replace history or push the drawing out of it.
        return prior or None
    else:
        history = context.get("history", [])
        if not history:
            return None
        last = history[-1]
        if last.get("draft_reply") and not last.get("draft_sources") and len(history) >= 3:
            # Drafts created before source bindings existed can be adjacent to
            # a drawing. Do not cross another selection or an unrelated answer.
            if (last.get("partial") or last.get("status") not in (None, "completed")
                    or history[-2].get("attachments") or history[-2].get("references")):
                return None
            last = history[-3]
        if (last.get("role") != "assistant" or last.get("partial")
                or last.get("status") not in (None, "completed")):
            return None
        if last.get("draft_reply") and last.get("draft_sources"):
            basis, items = "draft", last["draft_sources"]
        else:
            basis, items = "recent", last.get("media_outputs", [])
    images = []
    for item in items:
        if (item.get("kind", item.get("type")) != "image" or not item.get("id")
                or not item.get("blob_hash") or item.get("region")
                or item.get("start_ms") is not None or item.get("end_ms") is not None):
            continue
        kind, ident = _source(item)
        if kind not in {"generation", "attachment", "media_version"}:
            continue
        image = {"source_type": kind, "id": ident, "blob_hash": item["blob_hash"]}
        if item.get("role") in ("first_frame", "last_frame"):
            image["role"] = item["role"]
        if image not in images:
            images.append(image)
    return {"basis": basis, "images": images[:12]} if images else None


def remember(run):
    """Snapshot even 'none', so a later status conversation cannot select a new source."""
    run.context = {**run.context, "chat_image_focus": focus(run.context, direct=True) or {}}


def selected_generations(context):
    """Only whole generated images explicitly selected in this task can carry over."""
    prior = context.get("chat_image_focus") or {}
    if prior.get("basis") != "selection":
        return set()
    return {
        (item["id"], item["blob_hash"]) for item in prior["images"]
        if item["source_type"] == "generation"
    }


def _pinned(context, image):
    return any(
        (p["kind"], str(p["id"])) == _source(image)
        and p.get("expected_blob_hash") == image["blob_hash"]
        and not p.get("region") and p.get("start_ms") is None and p.get("end_ms") is None
        for p in context.get("references", [])
    )


def annotate(run, candidates):
    """Tell the planner which of the already authorized inputs are in focus."""
    if not (selected := focus(run.context)):
        return
    for row in candidates:
        for image in selected["images"]:
            kind, ident = _source(image)
            if (row["type"] == "image" and row["input"].get(kind + "_id") == ident
                    and _pinned(run.context, image)):
                row["focus"] = selected["basis"]
                if image.get("role"):
                    row["input"]["role"] = image["role"]


def bind_one(run, task, attempt, action):
    """Resolve a model-selected role against the exact decision's offered pins.

    Do not guess a version, answer a policy question or change a reviewed plan.
    The resulting ordinary tool request is still validated and priced normally.
    """
    selected = focus(run.context)
    items = action.arguments.get("items")
    if (not selected or len(selected["images"]) != 1 or task.parent_id
            or task.key != "coordinator" or action.tool not in {"media.quote", "media.plan"}
            or not isinstance(items, list) or len(items) != 1 or not isinstance(items[0], dict)):
        return None
    image, = selected["images"]
    pin = attempt.operation.get("chat_images", {}).get(image["id"])
    if (image["source_type"] != "generation" or image["blob_hash"] != pin
            or not _pinned(run.context, image) or items[0].get("request_type") != "video"
            or (image.get("role") and image["role"] != action.reuse_image_as)):
        return None
    refs = [{"generation_id": image["id"], "role": action.reuse_image_as}]
    if items[0].get("references") and items[0]["references"] != refs:
        return None
    return action.model_copy(update={
        "arguments": {**action.arguments, "items": [{**items[0], "references": refs}]},
        "reuse_image_as": None,
    })


def review(run, task, plan, *, standalone=True, estimate=None):
    """A changed input needs a visible decision even under continuous approval."""
    if (not run.conversation_id or not task or task.parent_id or task.key != "coordinator"
            or not (selected := focus(run.context))):
        return None
    steps = [
        step for step in plan.tasks if step.tool == "media.generate" and (
            step.arguments.get("request_type") == "video" or (
                step.arguments.get("request_type") == "image" and selected["basis"] == "selection"
            )
        )
    ]
    if not steps:
        return None
    images = selected["images"]
    refs = [s.arguments.get("references", []) for s in steps]
    # The shot compiler can supply a checked frame without putting a private
    # source ID into model-authored arguments. Review the actual priced inputs.
    quote = estimate or getattr(task, "state", {}).get("pending_plan_estimate") or {}
    resolved = {
        row["key"]: row["media_inputs"] for row in quote.get("items", [])
        if row.get("continuity") and row.get("media_inputs")
    }
    has_images = any(
        r.get("kind") == "image" for group in resolved.values() for r in group
    )
    if selected["basis"] == "recent" and has_images and all(
        any(r["kind"] == "image" for r in resolved.get(s.key, ())) for s in steps
    ):
        return None

    def used(image, step, items):
        return any(_matches(image, ref) for ref in items) or any(
            image["blob_hash"] == r["blob_hash"] and r["kind"] == "image"
            and (not image.get("role") or r["role"] == image["role"])
            for r in resolved.get(step.key, ())
        )

    omitted = [step.key for step, inputs in zip(steps, refs, strict=True)
               if not any(used(img, step, inputs) for img in images)]
    missing = [img for img in images
               if not any(used(img, step, group) for step, group in zip(steps, refs, strict=True))]
    # Several outputs in the last message are alternatives, not an instruction
    # to include every picture. An explicit selection or bound draft is stronger.
    if not omitted and (not missing or selected["basis"] == "recent"):
        return None
    result = {
        "basis": selected["basis"], "omitted": omitted,
        "text_only": not any(refs) and not has_images, "count": len(images),
    }
    if (standalone and len(plan.tasks) == len(steps) == 1 and len(images) == 1
            and result["text_only"] and _pinned(run.context, images[0])):
        image = images[0]
        result["restore"] = {
            "blob_hash": image["blob_hash"],
            "role": image.get("role", "reference"),
            "video": steps[0].arguments["request_type"] == "video",
        }
    return result


def restore(db, ctx, run, pending, plan, role):
    """Only re-quote. Reuse neither a price nor an approval after changing an input."""
    check = review(run, pending, plan)
    previous = pending.state.get("pending_plan_estimate") or {}
    if (not check or not check.get("restore") or check != previous.get("input_review")
            or run.context.get("guidance_pending")
            or media_plan.signature(plan, pending.state.get("outline"))
            != pending.state.get("pending_media_plan")):
        raise Conflict(msg("harness.invalidProposal"))
    image, = focus(run.context)["images"]
    if ((image.get("role") and role != image["role"])
            or (not check["restore"]["video"] and role != "reference")):
        raise Conflict(msg("harness.invalidProposal"))
    kind, ident = _source(image)
    step, = plan.tasks
    args = step.arguments
    args["references"] = [{kind + "_id": ident, "role": role}]
    quotes = {}
    estimate = plan_contracts.proposal_estimate(db, ctx, run, plan, pending, collect=quotes)
    if not quotes and role in {"first_frame", "last_frame"} and (
        "aspect_ratio" in args.get("provider_params", {})
    ):
        # Some frame-based models derive the aspect ratio from the input.
        # Never change the price or options of an already approved generation.
        args["provider_params"].pop("aspect_ratio")
        estimate = plan_contracts.proposal_estimate(db, ctx, run, plan, pending, collect=quotes)
    if not quotes or not estimate or estimate.get("status") != "estimated":
        raise Conflict(msg("harness.restoreImageUnavailable"))
    actual = quotes[step.key]["media_inputs"]
    if len(actual) != 1 or actual[0]["blob_hash"] != image["blob_hash"]:
        raise Conflict(msg("harness.invalidProposal"))
    signature = media_plan.signature(plan, pending.state.get("outline"))
    if signature in pending.state.get("approved_media_plans", []):
        raise Conflict(msg("harness.batchAlreadyApproved"))
    for key in ("shot_seconds", "shot_names", "assembly"):
        if previous.get(key):
            estimate[key] = previous[key]
    estimate["changes"] = ["inputs"]
    estimate["image_restored"] = True
    if previous.get("points") != estimate["points"]:
        estimate["changes"].append("price")
        estimate["previous_points"] = previous.get("points")
    run.plan = plan.model_dump(mode="json")
    pending.state = {
        **pending.state, "pending_plan": run.plan, "pending_media_plan": signature,
        "pending_quote_pins": plan_quotes.signatures(quotes), "pending_plan_estimate": estimate,
    }
