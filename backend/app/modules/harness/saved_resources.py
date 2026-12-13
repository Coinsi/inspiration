"""Bounded locators for previously approved project writes, never generation evidence."""

import json

from sqlalchemy import select

from app.core.errors import NotFound
from app.core.localization import msg
from app.models.harness import ProductionEvent

WINDOW = 64
PAGE = 12
ARCHIVE = "task.saved_page"


def _locator(row):
    # Preserve server identifiers. Never archive manuscript content, optional
    # tool fields or an execution payload. Current access/version is checked
    # on the ordinary project read path.
    result = {"kind": row["kind"], "id": row["id"]}
    for key in ("code", "name", "expected_blob_hash", "updated_at"):
        if key == "name" and row["kind"] == "annotation":
            continue  # The display name contains the beginning of the comment.
        value = row.get(key)
        if isinstance(value, str) and value:
            result[key] = value if len(value) <= 80 else value[:79] + "…"
    if type(row.get("revision")) is int:
        result["revision"] = row["revision"]
    return result


def record(db, run, task_id, state, items):
    """Caller has the run lock. Archive each full window once in the same transaction."""
    from app.modules.harness.service import event

    saved = state.get("saved_resources", [])
    prior = state.get("total_saved", len(saved))
    combined = [*saved, *items]
    first = prior - len(saved)
    total = prior + len(items)
    pages = list(state.get("saved_pages", []))
    while (len(pages) + 1) * WINDOW <= total:
        start = len(pages) * WINDOW
        batch = combined[start - first : start - first + WINDOW]
        if len(batch) != WINDOW:
            raise NotFound(msg("harness.theProductionTaskDoesNotExist"))
        entry = event(
            db, run, ARCHIVE,
            {"task_id": str(task_id), "offset": start, "items": [_locator(r) for r in batch]},
            notify=False,
        )
        pages.append(entry.sequence)
    return {
        **state, "saved_resources": combined[-WINDOW:], "total_saved": total,
        **({"saved_pages": pages} if pages else {}),
    }


def handoff(value, *, budget=1100):
    """The most recent locators are enough to resume or to request an earlier page."""
    rows = value.get("saved_resources", [])
    count = value.get("total_saved", len(rows))
    if not count:
        return {}
    recent = []
    for item in reversed(rows[-8:]):
        locator = _locator(item)
        budget -= len(json.dumps(locator, ensure_ascii=False).encode()) + 2
        if budget < 0:
            break
        recent.append(locator)
    return {
        "total_saved": count, "saved_resources": recent[::-1],
        **({"more": "production.read_result"} if count > len(recent) else {}),
    }


def read_page(db, run_id, task_id, state, offset):
    """Only call after checking the user's run and the source task's live graph edge."""
    tail = state.get("saved_resources", [])
    total = state.get("total_saved", len(tail))
    if not total:
        return {}
    first = total - len(tail)
    stop = min(total, offset + PAGE)
    batch = []
    if offset < first:
        start = offset // WINDOW
        end = (min(first, stop) - 1) // WINDOW + 1
        numbers = state.get("saved_pages", [])[start:end]
        pages = dict(db.execute(
            select(ProductionEvent.sequence, ProductionEvent.payload)
            .where(
                ProductionEvent.run_id == run_id,
                ProductionEvent.sequence.in_(numbers),
                ProductionEvent.kind == ARCHIVE,
            )
        ).all())
        for index, sequence in enumerate(numbers, start):
            page = pages.get(sequence, {})
            base = index * WINDOW
            if page.get("task_id") != str(task_id) or page.get("offset") != base:
                raise NotFound(msg("harness.theSelectedStepDoesNotBelongToThisTask"))
            batch.extend(page["items"][max(0, offset - base):min(first, stop) - base])
    if stop > first:
        batch.extend(_locator(r) for r in tail[max(0, offset - first):stop - first])
    if len(batch) != max(0, stop - offset):
        raise NotFound(msg("harness.theProductionTaskDoesNotExist"))
    return {
        "saved_resources": batch, "total_saved": total,
        "next_saved_offset": stop if stop < total else None,
    }
