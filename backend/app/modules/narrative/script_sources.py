"""Keep checked screenplay evidence separate from editable prompts and finished media."""

import hashlib
import json

from sqlalchemy import select

from app.core.errors import Conflict, NotFound
from app.core.localization import msg
from app.models.narrative import Scene, Script
from app.models.shot import Shot, ShotScriptSource


def passages(blocks):
    if not blocks:
        return {}
    texts = {}
    speaker = ""
    for block in blocks:
        kind, text = block["block_type"], block["text"]
        if kind == "character":
            speaker = text
        elif kind not in {"parenthetical", "dialogue"}:
            speaker = ""
        if kind == "dialogue" and speaker:
            text = f"{speaker}：{text}"
        texts[block["id"]] = text
    texts[""] = "\n".join(texts.values())
    return texts


def matching_blocks(blocks, quotes):
    def normalize(text):
        return "".join(text.split()).replace("：", ":")

    # Some drafts quote "speaker: line" across two editor blocks. Keep the dialogue
    # block as the source because its checked text also includes the speaker.
    raw = {block["id"]: normalize(block["text"]) for block in blocks}
    spoken = {key: normalize(text) for key, text in passages(blocks).items() if key}
    result = set()
    for quote in set(quotes):
        needle = normalize(quote)
        if len(needle) < 2:
            continue
        matches = [key for key, text in raw.items() if needle in text]
        if not matches:
            matches = [key for key, text in spoken.items() if needle in text]
        if len(matches) == 1:
            result.add(matches[0])
    return result


def previous_scene(db, scene):
    if not scene.script_position or scene.script_position <= 1:
        return None
    return db.scalar(
        select(Scene).where(
            Scene.script_id == scene.script_id,
            Scene.script_position == scene.script_position - 1,
            Scene.deleted_at.is_(None),
        )
    )


def attach(db, shot, scene, suggestion=None):
    if scene.script_position is None or not scene.script_blocks:
        return
    if db.scalar(select(ShotScriptSource.id).where(ShotScriptSource.shot_id == shot.id).limit(1)):
        return
    previous = previous_scene(db, scene) if suggestion and suggestion.continuity_quotes else None
    attach_new(db, shot, scene, suggestion, previous)


def attach_new(db, shot, scene, suggestion, previous):
    """Attach to a fresh shot or one verified to have no existing sources."""
    if scene.script_position is None or not scene.script_blocks:
        return
    quotes = suggestion.source_quotes if suggestion else []
    keys = matching_blocks(scene.script_blocks, quotes)
    if not keys and suggestion:
        # Legacy drafts can still provide a verbatim action or a line of dialogue.
        keys = matching_blocks(scene.script_blocks, [suggestion.description, suggestion.dialogue])
    if keys and scene.script_blocks[0]["block_type"] == "scene_heading":
        keys.add(scene.script_blocks[0]["id"])
    origins = [(scene, keys or {""})]
    if suggestion and suggestion.continuity_quotes and previous:
        origins.append(
            (previous, matching_blocks(previous.script_blocks, suggestion.continuity_quotes))
        )
    for origin, block_ids in origins:
        texts = passages(origin.script_blocks)
        for key in block_ids:
            db.add(
                ShotScriptSource(
                    shot_id=shot.id,
                    scene_id=origin.id,
                    block_id=key,
                    accepted_text=texts[key],
                    current_text=texts[key],
                )
            )


def update_scenes(db, script_id, existing, changes, *, reordered):
    """Refresh direct sources once per write, then evaluate continuity in the final order."""
    current = {}
    old_text = {}
    for scene, before, after in changes:
        if scene.id not in existing:
            continue  # Brand new scenes have neither pre-existing shots nor quotes.
        previous = passages(before)
        current[scene.id] = passages(after)
        if previous and previous != current[scene.id]:
            old_text[scene.id] = previous[""]
    if old_text:
        # Give manual/legacy shots a scene-level comparison, but do not
        # replace a narrower link or mistake a continuity quote for one.
        earlier = (
            select(ShotScriptSource.id)
            .where(
                ShotScriptSource.shot_id == Shot.id,
                ShotScriptSource.scene_id == Shot.scene_id,
            )
            .exists()
        )
        missing = select(Shot.id, Shot.scene_id).where(Shot.scene_id.in_(old_text), ~earlier)
        for shot_id, sid in db.execute(missing):
            db.add(ShotScriptSource(
                shot_id=shot_id, scene_id=sid, block_id="",
                accepted_text=old_text[sid], current_text=current[sid].get(""),
            ))
    if current:
        direct = (
            select(ShotScriptSource)
            .join(Shot, Shot.id == ShotScriptSource.shot_id)
            .where(
                ShotScriptSource.scene_id.in_(current),
                Shot.scene_id == ShotScriptSource.scene_id,
            )
        )
        for row in db.scalars(direct):
            row.current_text = current[row.scene_id].get(row.block_id)
    if (reordered and existing) or current:
        _refresh_continuity(db, script_id, existing, None if reordered else current.keys())


def _refresh_continuity(db, script_id, existing, origin_ids):
    """One text lookup per source scene, even when many shots quote the same passage."""
    from sqlalchemy.orm import aliased

    destination = aliased(Scene)
    query = (
        select(ShotScriptSource, destination.script_position)
        .join(Scene, Scene.id == ShotScriptSource.scene_id)
        .join(Shot, Shot.id == ShotScriptSource.shot_id)
        .join(destination, destination.id == Shot.scene_id)
        .where(Scene.script_id == script_id, Shot.scene_id != Scene.id)
    )
    if origin_ids is not None:
        query = query.where(Scene.id.in_(origin_ids))
    links = db.execute(query).all()
    # Soft-deleted source scenes may still have historical links. Load
    # those once, never repeat the full scene JSON for every quoted line.
    missing = {row.scene_id for row, _ in links} - existing.keys()
    if missing:
        existing = {**existing, **{
            s.id: s for s in db.scalars(select(Scene).where(Scene.id.in_(missing)))
        }}
    texts = {}
    for row, position in links:
        origin = existing.get(row.scene_id)
        if origin is None or not position or origin.script_position != position - 1:
            row.current_text = None
            continue
        if origin.id not in texts:
            texts[origin.id] = passages(origin.script_blocks)
        row.current_text = texts[origin.id].get(row.block_id)


def revision(rows):
    values = sorted(
        (str(row.scene_id), row.block_id, row.accepted_text, row.current_text) for row in rows
    )
    return hashlib.sha256(json.dumps(values, ensure_ascii=False).encode()).hexdigest()


def affected(db, project_id, script_id, shot_id=None):
    query = (
        select(ShotScriptSource, Shot, Scene)
        .join(Shot, Shot.id == ShotScriptSource.shot_id)
        .join(Scene, Scene.id == ShotScriptSource.scene_id)
        .where(
            Scene.script_id == script_id,
            Scene.project_id == project_id,
            Shot.project_id == project_id,
            Shot.deleted_at.is_(None),
            ShotScriptSource.accepted_text.is_distinct_from(ShotScriptSource.current_text),
        )
        .order_by(Scene.ordinal, Shot.ordinal, Shot.id, ShotScriptSource.block_id)
    )
    if shot_id:
        query = query.where(Shot.id == shot_id)
    groups = {}
    for row, shot, source in db.execute(query):
        entry = groups.setdefault(
            shot.id,
            {
                "shot_id": shot.id,
                "scene_id": shot.scene_id,
                "title": shot.title or shot.code,
                "changes": [],
                "rows": [],
            },
        )
        entry["rows"].append(row)
        entry["changes"].append(
            {
                "scene_title": source.title,
                "scene_level": not row.block_id,
                "before": row.accepted_text,
                "after": row.current_text,
            }
        )
    for entry in groups.values():
        entry["revision"] = revision(entry.pop("rows"))
    return list(groups.values())


def confirm(db, ctx, script_id, shot_id, expected, *, require_changes=False):
    script = db.scalar(
        select(Script)
        .where(
            Script.id == script_id, Script.project_id == ctx.project.id, Script.deleted_at.is_(None)
        )
        .with_for_update()
    )
    if not script:
        raise NotFound(msg('narrative.theScriptDoesNotExist'))
    shot = db.scalar(
        select(Shot)
        .join(Scene, Scene.id == Shot.scene_id)
        .where(
            Shot.id == shot_id,
            Shot.project_id == ctx.project.id,
            Shot.deleted_at.is_(None),
            Scene.script_id == script.id,
        )
        .with_for_update(of=Shot)
    )
    if not shot:
        raise NotFound(msg('narrative.theShotDoesNotExist'))
    rows = db.scalars(
        select(ShotScriptSource)
        .join(Scene, Scene.id == ShotScriptSource.scene_id)
        .where(
            ShotScriptSource.shot_id == shot.id,
            Scene.script_id == script.id,
            ShotScriptSource.accepted_text.is_distinct_from(ShotScriptSource.current_text),
        )
    ).all()
    if (require_changes and not rows) or (rows and revision(rows) != expected):
        raise Conflict(msg('narrative.thereHaveBeenChangesToTheScriptPleaseReviewThe'))
    for row in rows:
        row.accepted_text = row.current_text
    db.flush()


def generation_source(db, shot_id, *, current=False):
    rows = db.scalars(select(ShotScriptSource).where(ShotScriptSource.shot_id == shot_id)).all()
    if not rows:
        return None
    # Record the accepted inputs even if the script changed while the prompt was under review.
    values = sorted(
        (str(row.scene_id), row.block_id, row.current_text if current else row.accepted_text)
        for row in rows
    )
    return hashlib.sha256(json.dumps(values, ensure_ascii=False).encode()).hexdigest()


def _shot_revision(shot):
    from app.modules.narrative.tool_tasks import fingerprint

    return fingerprint([shot.title, shot.description, shot.prompt_override, shot.storyboard])


def propose_prompts(db, ctx, script_id, shot_id, expected, strategy_name):
    from app.core.errors import ProviderError
    from app.modules.narrative import service
    from app.modules.shot import breakdown

    changes = affected(db, ctx.project.id, script_id, shot_id)
    if not changes or changes[0]["revision"] != expected:
        raise Conflict(msg('narrative.theScriptHasBeenUpdatedPleaseReviewTheChanges'))
    shot = db.get(Shot, shot_id)
    scene = db.get(Scene, shot.scene_id)
    if scene.script_position is None:
        raise Conflict(msg('narrative.thisShotHasBeenRemovedFromTheScriptBut'))
    if not any(c["after"] for c in changes[0]["changes"]):
        raise Conflict(msg('narrative.thisSourceHasBeenRemovedCheckTheShotDetails'))
    shot_revision = _shot_revision(shot)
    board = shot.storyboard or {}
    revised = "\n".join(c["after"] for c in changes[0]["changes"] if c["after"])
    strategy = service._strategy(db, ctx.project.id, strategy_name)
    if strategy.name == "mock":
        still = motion = revised
    else:
        text = (
            f"{scene.title}\n{scene.body}\n\n只改写一个已存在的镜头，返回一项。"
            f"镜头标题：{shot.title or shot.code}\n新版依据：{revised}\n"
            f"原静帧描述（保留仍适用的构图）：{board.get('still_prompt') or shot.description}\n"
            f"原动态描述（保留仍适用的运镜）：{board.get('motion_prompt') or ''}"
        )
        drafts = breakdown.suggest(
            db, strategy, ctx.project.id, text, scene.adapted_from_chapter_id, scene=scene
        )
        if len(drafts) != 1:
            raise ProviderError(msg('narrative.noValidHintForIndividualShotsObtainedPleaseTry'))
        still, motion = drafts[0].still_prompt.strip(), drafts[0].motion_prompt.strip()
    if not still or not motion or max(len(still), len(motion)) > 12000:
        raise ProviderError(msg('narrative.thePromptReturnedByTheModelIsInvalidPleaseTry'))
    return {
        "revision": expected,
        "shot_revision": shot_revision,
        "still_prompt": still,
        "motion_prompt": motion,
    }


def adopt_prompts(db, ctx, script_id, shot_id, proposal):
    from app.core.errors import Locked

    # Lock and recheck the source and shot together, exactly as for a manual review.
    confirm(db, ctx, script_id, shot_id, proposal.revision, require_changes=True)
    shot = db.get(Shot, shot_id)
    if shot.status == "locked":
        raise Locked(msg('narrative.thisShotHasBeenLocked'))
    if _shot_revision(shot) != proposal.shot_revision:
        raise Conflict(msg('narrative.theShotHasBeenEditedPleaseCheckAgainBefore'))
    still, motion = proposal.still_prompt.strip(), proposal.motion_prompt.strip()
    if not still or not motion:
        raise Conflict(msg('narrative.theContentOfTheScreenAndDynamicHintsIs'))
    shot.storyboard = {**(shot.storyboard or {}), "still_prompt": still, "motion_prompt": motion}
    db.flush()
