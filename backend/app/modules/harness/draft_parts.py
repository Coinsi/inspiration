"""Keep long model output in bounded, replay-safe parts until one full review.

Only the current coordinator may append to an open draft. Validation is repeated
against the complete tool input. Parts cannot create, approve or submit anything.
"""

from app.core.errors import CapabilityUnsupported
from app.core.localization import msg
from app.modules.harness import director
from app.modules.tools import registry

PAGE = 8
FIELDS = {
    director.BOOK: "opening_text",
    director.CHAPTER: "content",
    director.SCRIPT: "scenes",
    director.BOARD: "shots",
    director.IMAGES: "items",
    director.MEDIA: "items",
}


def _bad():
    from app.modules.harness.runtime import DecisionCorrection

    return DecisionCorrection(msg("harness.draftOrder"))


def _validate(tool, args):
    from app.modules.harness.runtime import DecisionCorrection

    try:
        registry.parse(tool, args)
    except CapabilityUnsupported as exc:
        raise DecisionCorrection(exc.message) from exc


def _fixed(args, field):
    return {k: v for k, v in args.items() if k not in {field, "summary"}}


def _count(outline, tool):
    if tool == director.IMAGES:
        return len(director.targets(outline))
    if tool == director.MEDIA:
        return len(outline.get("shots", []))
    return 0


def _tail(value):
    if isinstance(value, str):
        return value[-900:]
    last = value[-1]
    if "blocks" in last:
        return {"heading": last["heading"], "last": last["blocks"][-1]["text"][-500:]}
    if "description" in last:
        return last["description"][-500:]
    return (last.get("generation") or last).get("prompt", "")[-400:]


def present(state, view):
    tool = view["current"]
    offset = 0
    if draft := state.get("draft_parts"):
        args = draft["arguments"]
        field = FIELDS[tool]
        offset = len(args[field])
        view["continuation"] = {
            "next_part": draft["part"] + 1, "field": field,
            "fixed": _fixed(args, field), "summary": args.get("summary"),
            "saved_length": offset, "tail": _tail(args[field]),
            "notes": draft["notes"],
        }
    total = _count(state["outline"], tool)
    if total > PAGE or (total and offset):
        view["page"] = {"start": offset + 1, "end": min(total, offset + PAGE), "total": total}
        for key in ("image_targets", "approved_shots"):
            if key in view:
                view[key] = view[key][offset:offset + PAGE]
        if tool == director.IMAGES and not view.get("approved_shots") and view.get("cast"):
            view["cast"] = view["cast"][offset:offset + PAGE]
    if tool in {director.MEDIA, director.IMAGES} and view.get("approved_shots"):
        relevant = {n for row in view["approved_shots"] for n in row.get("subjects", [])}
        if view.get("cast"):
            view["cast"] = [r for r in view["cast"] if r["name"] in relevant]


def collect(state, action):
    """Return None for a checkpoint, or the complete action for normal guards."""
    from app.modules.harness.outline import current

    outline = state.get("outline")
    tool = action.tool
    if not outline or tool != current(outline):
        if action.more or action.part is not None:
            raise _bad()
        return action
    draft = state.get("draft_parts")
    total = _count(outline, tool)
    if not (action.more or action.part is not None or draft or total > PAGE):
        return action
    if tool == director.ASSET and action.more and not draft and action.part is None:
        if len(outline.get("studio", {}).get("assets", [])) >= 63:
            raise _bad()
        return action
    if action.reuse_image_as or tool not in FIELDS:
        raise _bad()
    number = draft["part"] + 1 if draft else 1
    if action.part is not None and action.part != number:
        raise _bad()
    if draft and draft["tool"] != tool:
        raise _bad()
    args = action.arguments
    _validate(tool, args)
    field = FIELDS[tool]
    value = args[field]
    digest = registry.fingerprint(value)
    prior = draft["arguments"] if draft else None
    offset = len(prior[field]) if prior else 0
    if draft:
        if (
            _fixed(prior, field) != _fixed(args, field)
            or (digest == draft["last_digest"] and not (total and action.part == number))
        ):
            raise _bad()
        args = {**prior, field: prior[field] + value}
        _validate(tool, args)
    count = len(args[field])
    if total:
        if len(value) > PAGE and count < total:
            raise _bad()
        if count > total or (count == total and action.more):
            raise _bad()
        if count < total and not action.more and len(value) != PAGE:
            raise _bad()
        if tool == director.IMAGES:
            pins = director.targets(outline)[offset:count]
            if any(not director._matches(row, pin) for row, pin in zip(value, pins, strict=True)):
                raise _bad()
    if action.more or (total and count < total):
        if number >= 64:
            raise _bad()
        state["draft_parts"] = {
            "tool": tool, "part": number, "arguments": args, "last_digest": digest,
            "notes": [*(draft["notes"] if draft else []), action.message[:360]][-3:],
        }
        state["outline"] = {
            **outline,
            "progress": {**outline.get("progress", {}), "parts": number, "drafted": count,
                         "draft_total": total},
        }
        return None
    state.pop("draft_parts", None)
    state["outline"] = reset_progress(outline)
    return action.model_copy(update={"arguments": args, "part": None, "more": False})


def keep_unfinished(state, before, action, receipt):
    """A failed final proposal is not permission to discard accepted draft pages."""
    if (
        (saved := before.get("draft_parts")) and saved["tool"] == action.tool
        and receipt["status"] not in {"succeeded", "review_required"}
    ):
        state["draft_parts"] = saved
        state["outline"] = before["outline"]


def reset_progress(outline):
    if not outline.get("progress"):
        return outline
    result = dict(outline)
    rest = {
        k: v for k, v in result.pop("progress").items()
        if k not in {"parts", "drafted", "draft_total"}
    }
    if rest:
        result["progress"] = rest
    return result
