"""Bound the complete text request, not only its narrative context."""

import copy
import json

from app.core.errors import CapabilityUnsupported
from app.core.localization import msg

MAX_BYTES = 96000
MAX_TOOLS = 4


def brief(tool):
    return {
        k: tool[k] for k in (
            "name", "description", "group", "available", "unavailable_reason",
            "effect", "scope", "output", "review", "charges",
        ) if k in tool
    }


def bounded(packet, system):
    value = copy.deepcopy(packet)
    removed = 0

    def size():
        return len((system + json.dumps(value, ensure_ascii=False)).encode("utf-8"))

    # Discovery schemas already reside in tools. Do not duplicate them in receipts.
    for step in value.get("steps", []):
        receipt = step.get("receipt", {})
        if receipt.get("tool") == "capabilities.discover" and isinstance(receipt.get("data"), list):
            receipt["data"] = [brief(t) for t in receipt["data"]]
    # Bound inline fan-in before evicting recent working context. Keep every
    # dependency id and expose an authenticated drill-down for compacted nodes.
    if size() <= MAX_BYTES:
        return value
    from app.modules.harness.checkpoint import compact_result

    limit = MAX_BYTES - 128  # leave space for omission counts
    groups = ("preserved_results", "replaced_results", "child_results", "dependencies")
    for key in groups:
        for item in value.get(key, []):
            if isinstance(item.get("result"), dict):
                item["result"] = compact_result(item["result"], max_bytes=1200)
            if len(item.get("goal", "")) > 240:
                item["goal"] = item["goal"][:240]
                item["goal_truncated"] = True

    # JSON arrays use ", " between items. Measure each removed item just once,
    # not an entire many-turn prompt for every history message.
    used = size()

    def trim(items, keep=0, *, oldest=True):
        nonlocal used
        count = 0
        for item in (items if oldest else reversed(items)):
            if used <= limit or len(items) - count <= keep:
                break
            count += 1
            used -= len(json.dumps(item, ensure_ascii=False).encode())
            if count < len(items):
                used -= 2
        if count:
            if oldest:
                del items[:count]
            else:
                del items[-count:]
        return count

    steps = value.get("steps", [])
    # Distant, inferred evidence has lower priority than the live task.
    removed += trim(value.get("related_messages", []), oldest=False)
    removed += trim(value.get("conversation_digest", []))
    removed += trim(steps, keep=2)
    history = value.get("context", {}).get("history", [])
    if used > limit and value.get("research"):
        from app.modules.harness import research

        removed += trim(steps, keep=1)
        removed += trim(history, keep=1)
        if used > limit:
            research.compact(value)
            used = size()
    removed += trim(history)
    for key in groups:
        if used <= limit:
            break
        for item in value.get(key, []):
            if not item.get("id"):
                continue
            item["result"] = {"truncated": True}
            if key in ("child_results", "dependencies"):
                item["result"]["more"] = "production.read_result"
            item.pop("goal", None)
        used = size()
    notes = trim(value.get("personal_memory", []), oldest=False)
    if used > limit and value.get("research"):
        from app.modules.harness import research

        research.compact(value, minimal=True)
        used = size()
    removed += trim(steps)
    if removed or notes:
        value["prompt_omissions"] = {
            "older_steps_or_history": removed, "personal_memory": notes,
        }
    # Never silently discard current user decisions, dependency IDs or fixed references.
    if size() > MAX_BYTES:
        raise CapabilityUnsupported(
            msg("harness.currentTaskContextExceedsRequestBudgetPleaseReduceThe")
        )
    return value
