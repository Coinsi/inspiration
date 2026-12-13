"""Store each screenplay scene once and keep its production identity across edits."""

from collections import defaultdict

from sqlalchemy import func, select
from sqlalchemy.orm.attributes import set_committed_value

from app.core.errors import Conflict, Locked
from app.core.localization import msg
from app.models.identity import Project
from app.models.narrative import Scene, render_scene_body
from app.platform import coding


def sections(blocks):
    group = []
    for block in blocks:
        if block["block_type"] == "scene_heading" and group:
            yield group
            group = []
        group.append(block)
    if group:
        yield group


def anchor(group):
    first = group[0]
    return "heading/" + first["id"] if first["block_type"] == "scene_heading" else "preamble"


def title(group, position):
    return group[0]["text"] if group[0]["block_type"] == "scene_heading" else f"场景 {position}"


def locked_scenes(db, script):
    rows = list(
        db.scalars(
            select(Scene)
            .where(Scene.script_id == script.id, Scene.deleted_at.is_(None))
            .order_by(Scene.id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    )
    ordered = sorted(
        (row for row in rows if row.script_position is not None),
        key=lambda row: row.script_position,
    )
    # This view-only relationship drives the document revision. Do not
    # fetch every script block again or use a stale pre-lock identity map.
    set_committed_value(script, "screenplay", ordered)
    return rows


def write(db, script, blocks, elements_by_anchor=None, *, locked=None):
    """Caller holds the script lock. Existing shots, art and revisions keep their IDs."""
    from app.modules.narrative import scene_elements, script_sources

    rows = locked_scenes(db, script) if locked is None else locked
    old_order = [r.id for r in script.screenplay]
    by_anchor = {row.script_anchor: row for row in rows if row.script_anchor}
    historical = defaultdict(list)
    for row in rows:
        if row.script_anchor is None and row.adapted_from_chapter_id == script.source_chapter_id:
            historical[(row.title, row.body or "")].append(row)
    project = db.scalar(select(Project).where(Project.id == script.project_id).with_for_update())
    present = set()
    ordered = []
    created = []
    changes = []
    for position, group in enumerate(sections(blocks), 1):
        key = anchor(group)
        heading = title(group, position)
        body = render_scene_body(group)
        row = by_anchor.get(key)
        if row is None:
            candidates = historical[(heading[:255], body)]
            if len(candidates) == 1:
                row = candidates.pop()
        if row is None:
            row = Scene(
                project_id=project.id,
                script_id=script.id,
                created_by=script.created_by,
                adapted_from_chapter_id=script.source_chapter_id,
            )
            created.append(row)
        if row.id and row.status == "locked" and row.script_blocks != group:
            raise Locked(msg('narrative.thisSceneHasBeenLockedPleaseUnlockItBefore'))
        if row.script_blocks != group or row.script_position is None:
            changes.append((row, row.script_blocks, group))
        if not row.summary or row.summary == (row.body or "")[:30].replace("\n", " "):
            row.summary = body[:30].replace("\n", " ")
        row.script_anchor = key
        row.script_position = row.ordinal = position
        row.script_blocks = group
        row.title = heading[:255]
        row.legacy_body = ""
        ordered.append(row)
        present.add(key)
    for row in rows:
        if row.script_position is not None and row.script_anchor not in present:
            if row.status == "locked":
                raise Locked(msg('narrative.theLockedScenesAreStillInTheScriptPlease'))
            changes.append((row, row.script_blocks, None))
            # Keep its last text and playable work available from the storyboard.
            row.script_position = None
    codes = coding.reserve_codes(db, project, "scene", len(created))
    for row, code in zip(created, codes, strict=True):
        row.code = code
    db.add_all(created)
    script.legacy_blocks = []
    db.flush()
    reordered = old_order != [r.id for r in ordered]
    script_sources.update_scenes(
        db, script.id, {row.id: row for row in rows}, changes, reordered=reordered
    )
    updates = [
        (row, (elements_by_anchor or {}).get(row.script_anchor))
        for row, _, after in changes if after
    ]
    if updates:
        scene_elements.sync_many(db, updates, script=script)
    if changes or reordered:
        script.updated_at = func.now()
    db.flush()
    set_committed_value(script, "screenplay", ordered)


def assert_unique_ids(blocks):
    ids = [b["id"] for b in blocks]
    if len(set(ids)) != len(ids) or any(len(bid) > 256 for bid in ids):
        raise Conflict(msg('narrative.theScriptContainsDuplicateOrInvalidParagraphNumbersPlease'))


def edit_scene(db, ctx, scene, values):
    """Apply the scene assistant's plain-text edits to the same structured document."""
    import uuid
    from difflib import SequenceMatcher

    from app.models.narrative import Script
    from app.modules.narrative.service import update_script_blocks

    script = db.get(Script, scene.script_id)
    summary_changed = values["summary"] != scene.summary
    group = list(scene.script_blocks)
    has_heading = group[0]["block_type"] == "scene_heading"
    headings = group[:1] if has_heading else []
    lines = group[1:] if has_heading else group
    if values["title"] != scene.title:
        heading = (values["title"] or "").strip()
        if not heading:
            raise Conflict(msg('narrative.keepATitleForTheScene'))
        if not headings:
            raise Conflict(msg('narrative.pleaseInsertSceneTitlesForTheOpeningParagraphIn'))
        headings = [{**headings[0], "text": heading}]
    if values["body"] != scene.body:
        new_lines = [s.strip() for s in (values["body"] or "").splitlines() if s.strip()]
        edits = SequenceMatcher(
            None, [render_scene_body([b]) for b in lines], new_lines, autojunk=False
        )
        body = []
        for kind, start, stop, first, last in edits.get_opcodes():
            if kind == "equal":
                body.extend(lines[start:stop])
                continue
            for i, text in enumerate(new_lines[first:last]):
                old = lines[start + i] if kind == "replace" and start + i < stop else None
                block_type = old["block_type"] if old else "action"
                if block_type == "character":
                    text = text.rstrip(":：")
                if block_type == "parenthetical":
                    text = text.strip("()")
                body.append(
                    {
                        "id": old["id"] if old else uuid.uuid4().hex,
                        "block_type": block_type,
                        "text": text,
                    }
                )
        lines = body
    blocks = [
        block
        for row in script.screenplay
        for block in (headings + lines if row.id == scene.id else row.script_blocks)
    ]
    update_script_blocks(db, ctx, script.id, blocks, script.content_revision)
    if summary_changed:
        scene.summary = values["summary"]
