"""Bound prompt drafts to the selected production object and its screenplay sources."""

from dataclasses import dataclass

from sqlalchemy import and_, func, or_, select

from app.core.errors import NotFound
from app.kernel.graph import active_asset_shot_refs
from app.models.library import LibraryMedia, MediaUsage, MediaVersion
from app.models.narrative import Chapter, Novel, Scene, SceneElement, Script
from app.models.shot import ShotAssetRef, ShotScriptSource
from app.modules.generation import jobs, service
from app.modules.shot import inputs
from app.modules.shot.breakdown import source_excerpt


def _source_query(project_id, data):
    """Select metadata first. Loading a whole chapter for every match is expensive."""
    chapters = (
        select(Chapter.id, Chapter.title, Novel.id.label("novel_id"), Novel.title.label("novel"))
        .join(Novel, Novel.id == Chapter.novel_id)
        .where(Novel.project_id == project_id, Novel.deleted_at.is_(None))
        .subquery()
    )
    query = (
        select(
            Scene.id.label("scene_id"),
            Script.title.label("script"),
            chapters.c.id.label("chapter_id"),
            chapters.c.title.label("chapter"),
            chapters.c.novel,
        )
        .select_from(Scene)
        .join(Script, and_(Script.id == Scene.script_id, Script.project_id == project_id))
        .outerjoin(
            chapters,
            chapters.c.id == func.coalesce(Scene.adapted_from_chapter_id, Script.source_chapter_id),
        )
        .where(
            Scene.project_id == project_id,
            Scene.deleted_at.is_(None),
            Script.deleted_at.is_(None),
        )
    )
    for column, value in (
        (Scene.id, data.scene_id),
        (Script.id, data.script_id),
        (chapters.c.id, data.chapter_id),
        (chapters.c.novel_id, data.novel_id),
    ):
        if value:
            query = query.where(column == value)
    return query


def _scene_context(db, row, subject, *, include_direction=True, script_passage=None):
    scene = db.get(Scene, row.scene_id)
    context = {"script": row.script, "scene": scene.title}
    if include_direction and scene.visual_brief:
        context["visual_direction"] = scene.visual_brief[:2000]
    passage = script_passage or source_excerpt(scene.body or scene.summary or "", subject, 1800)
    if passage:
        context["screenplay_excerpt"] = passage
    if row.chapter_id:
        chapter = db.get(Chapter, row.chapter_id)
        context.update(novel=row.novel, chapter=row.chapter or str(chapter.ordinal))
        excerpt = source_excerpt(chapter.content or "", f"{subject}\n{passage}", 1200)
        if excerpt:
            context["novel_excerpt"] = excerpt
    return context


@dataclass
class AssetSource:
    context: dict
    reference_hashes: list[str]

    def prompt_parts(self):
        directions = [
            item["direction"] or item["script_evidence"]
            for item in self.context.get("appearances", [])
        ]
        return [
            self.context.get("scene"),
            self.context.get("visual_direction"),
            *directions,
            self.context.get("screenplay_excerpt") if not any(directions) else None,
        ]


def scoped_asset(db, project_id, asset, data):
    elements = select(SceneElement.scene_id).where(
        SceneElement.asset_id == asset.id, SceneElement.active.is_(True)
    )
    shot_scenes = active_asset_shot_refs(Scene.id).where(ShotAssetRef.asset_id == asset.id)
    scope = _source_query(project_id, data).where(Scene.id.in_(elements.union(shot_scenes)))
    if not data.scene_id:
        scope = scope.where(or_(Scene.script_anchor.is_(None), Scene.script_position.is_not(None)))
    matches = db.execute(scope.order_by(Scene.id).limit(2)).all()
    if not matches:
        raise NotFound("此素材未关联当前来源，请重新选择章节或场次")
    row = matches[0]
    if len(matches) > 1:
        # A chapter/script may contain several distinct looks. Never silently pick the first.
        context = {"multiple_scenes": True}
        if data.novel_id or data.chapter_id:
            context["novel"] = row.novel
        if data.script_id:
            context["script"] = row.script
        if data.chapter_id:
            chapter = db.get(Chapter, row.chapter_id)
            context["chapter"] = row.chapter or str(chapter.ordinal)
            context["novel_excerpt"] = source_excerpt(chapter.content or "", asset.name, 1000)
        return AssetSource(context, [])

    members = db.scalars(
        select(SceneElement)
        .where(
            SceneElement.active.is_(True),
            SceneElement.asset_id == asset.id,
            SceneElement.scene_id == row.scene_id,
        )
        .order_by(SceneElement.name, SceneElement.id)
        .limit(8)
    ).all()
    appearances = [
        {
            "name": m.name,
            "direction": (m.direction or m.prompt or "")[:1500],
            "script_evidence": (m.evidence or "")[:500],
        }
        for m in members
    ]
    subject = "\n".join([asset.name, *(m["script_evidence"] for m in appearances)])
    context = {**_scene_context(db, row, subject), "appearances": appearances}
    # "Use asset default" means the representative image, never the whole reference gallery.
    looks = {m.reference_hash or asset.representative_blob_hash for m in members}
    if not members:
        looks.add(asset.representative_blob_hash)
    reference = next(iter(looks)) if len(looks) == 1 else None
    return AssetSource(context, [reference] if reference else [])


def _shot_context(db, project_id, shot, data):
    row = db.execute(_source_query(project_id, data).where(Scene.id == shot.scene_id)).one_or_none()
    if row is None:
        raise NotFound("镜头与当前来源不匹配，请重新选择场次")
    # Use the production resolver: pinned versions, floating scene looks and visible aspects
    # must describe the same references that will actually be used for the shot.
    refs = inputs.resolved(db, shot)
    board = shot.storyboard or {}
    passages = db.scalars(
        select(ShotScriptSource.accepted_text)
        .where(
            ShotScriptSource.shot_id == shot.id,
            ShotScriptSource.scene_id == shot.scene_id,
        )
        .order_by(ShotScriptSource.block_id)
        .limit(12)
    )
    subject = "\n".join(filter(None, [shot.title, shot.description, *(r["name"] for r in refs)]))
    passage = "\n".join(p[:1500] for p in passages if p)[:1800]
    media = db.execute(
        select(LibraryMedia.name, MediaVersion.media_type, MediaUsage.purpose, MediaUsage.note)
        .select_from(MediaUsage)
        .join(MediaVersion, MediaVersion.id == MediaUsage.version_id)
        .join(LibraryMedia, LibraryMedia.id == MediaVersion.media_id)
        .where(
            MediaUsage.shot_id == shot.id,
            LibraryMedia.project_id == project_id,
            LibraryMedia.deleted_at.is_(None),
        )
        .order_by(MediaUsage.created_at, MediaUsage.id)
        .limit(12)
    )
    return {
        "title": shot.title,
        "description": (shot.description or "")[:2400],
        "generation_prompt": service._final_prompt(
            db, project_id, "shot", shot.id, None, data.media_type, inputs=refs
        )[:6000],
        "duration_sec": board.get("duration_sec") if data.media_type == "video" else None,
        "references": [
            {
                "name": r["name"],
                "role": r["role"],
                "visible_details": "，".join(r["parts"])[:1000],
                "evidence": (r["evidence"] or "")[:400],
            }
            for r in refs[:24]
        ],
        "linked_media_notes": [
            {
                "name": m.name,
                "type": m.media_type,
                "purpose": m.purpose,
                "note": (m.note or "")[:500],
            }
            for m in media
        ],
        "source": _scene_context(
            db,
            row,
            subject,
            include_direction=board.get("inherit_scene", True),
            script_passage=passage,
        ),
    }


def for_target(db, project_id, data):
    target = jobs.validate_target(db, project_id, data.target_type, data.target_id)
    if data.target_type == "shot":
        return _shot_context(db, project_id, target, data)
    context = {
        "name": target.name,
        "asset_type": target.type,
        "generation_prompt": service._final_prompt(db, project_id, "asset", target.id, None)[:5000],
        "visible_traits": {
            k: str(v)[:450]
            for k, v in inputs.visual_traits(target.meta or {}, "").items()
            if k in inputs.ASPECTS and v
        },
    }
    if data.has_source_scope:
        context["source"] = scoped_asset(db, project_id, target, data).context
    return context
