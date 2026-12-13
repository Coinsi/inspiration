"""A chat can reuse an explicitly selected set or the last complete saved storyboard.

History contributes locators only. Materialize an authorized, version-checked
snapshot once in the outline decision, independent of model catalog lookup.
"""

import re
import uuid
from datetime import datetime

from sqlalchemy import func

from app.core.errors import Conflict
from app.core.localization import msg
from app.models.shot import Shot
from app.modules.harness import project_tools


def _refers_to_storyboard(goal):
    """A shortcut for a follow-up, never a reason to grant access or start a plan."""
    from app.modules.harness.media_quote import instruction

    text = instruction(re.sub(r"```[\s\S]*?(?:```|$)|`[^`\n]*`", " ", goal))
    if re.search(
        r"无关|另起|从头开始|(?:不用|不要|忽略|别用).{0,12}(?:分镜|镜头|上次|上一|刚才)|"
        r"\b(?:unrelated|from scratch|ignore|forget|do not use|don't use)\b", text, re.I,
    ):
        return False
    return bool(re.search(
        r"分镜|每镜|逐镜|各镜|刚才|刚保存|上一轮|上次|这些镜头|这组镜头|上面|"
        r"\b(?:storyboards?|shots?|previous|just saved|last turn)\b", text, re.I,
    ))


def selection(files, history, *, goal=None):
    """Explicit attachments win even when mixed, stale or otherwise unusable."""
    kind = "selected"
    if not files:
        if not history or (goal is not None and not _refers_to_storyboard(goal)):
            return None
        kind = "recent"
        previous = history[-1]
        if previous.get("role") != "assistant" or previous.get("partial"):
            return None
        files = previous.get("saved_resources")
    if (
        not files or len(files) > 12
        or any(
            item.get("kind") != "shot" or not item.get("id") or not item.get("expected_updated_at")
            for item in files
        )
        or len({str(item["id"]) for item in files}) != len(files)
    ):
        return None
    return kind, files


def bind(db, ctx, context, run, outline, source):
    from app.modules.harness import authoring

    selected = selection(
        context.input_context.get("project_files"), run.context.get("history"), goal=run.goal,
    )
    if not selected or selected[0] != source:
        raise Conflict(msg("harness.noStoryboardSource"))
    refs = selected[1]
    ids = [uuid.UUID(str(item["id"])) for item in refs]
    authoring.check_scope(context, {("shot", str(key)) for key in ids})
    # Include the scene and script visibility predicates of project.read.
    # One query in input order, no unrelated screenplay bodies or asset history.
    rows = {
        row.id: row for row in db.execute(
            project_tools._visible(ctx.project.id, project_tools.RESOURCES["shot"])
            .with_only_columns(
                Shot.id, Shot.updated_at, Shot.code, func.left(Shot.title, 100).label("title"),
                func.left(Shot.description, 300).label("description"),
                Shot.storyboard["duration_sec"].label("seconds"),
            )
            .where(Shot.id.in_(ids))
        )
    }
    pins, descriptions, durations = [], [], []
    for key, ref in zip(ids, refs, strict=True):
        row = rows.get(key)
        if not row or row.updated_at != datetime.fromisoformat(ref["expected_updated_at"]):
            raise Conflict(msg("projectTools.changed"))
        pins.append({
            "kind": "shot", "id": str(key), "expected_updated_at": row.updated_at.isoformat(),
        })
        descriptions.append({
            "title": row.title or row.code or "", "description": row.description or "",
        })
        value = row.seconds
        durations.append(value if type(value) in (int, float) and 0 < value <= 1800 else None)
    outline.update(storyboard=source, shots=pins, descriptions=descriptions)
    if any(durations):
        outline["shot_seconds"] = durations
