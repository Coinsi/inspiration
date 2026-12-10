"""Bound prompt drafts to the selected production object and its screenplay sources."""

from dataclasses import dataclass

from sqlalchemy import and_, func, or_, select

from app.core.errors import NotFound
from app.core.localization import msg
from app.kernel.graph import active_asset_shot_refs
from app.models.generation import Generation
from app.models.library import LibraryMedia, MediaUsage, MediaVersion
from app.models.material import GeneratedMaterialState
from app.models.narrative import Chapter, Novel, Scene, SceneElement, Script
from app.models.shot import ShotAssetRef, ShotScriptSource
from app.modules.generation import jobs, service
from app.modules.narrative.scene_elements import roster
from app.modules.shot import inputs
from app.modules.shot import service as shot_service
from app.modules.shot.breakdown import source_excerpt


def _source_query(project_id, data):
    """Select metadata first. Loading a whole chapter for every match is expensive."""
    chapters = (
        select(
            Chapter.id, Chapter.title, Chapter.ordinal,
            Novel.id.label("novel_id"), Novel.title.label("novel"),
        )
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
            chapters.c.ordinal.label("chapter_ordinal"),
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


def source_row(db, project_id, data, scene_id):
    row = db.execute(
        _source_query(project_id, data).where(Scene.id == scene_id)
    ).one_or_none()
    if row is None:
        raise NotFound(msg('generation.theSceneSelectedDoesNotMatchTheCurrentSource'))
    return row


def _scene_context(db, row, subject, *, include_direction=True, script_passage=None):
    scene = db.get(Scene, row.scene_id)
    context = {"script": row.script, "scene": scene.title, "scene_id": str(scene.id)}
    if include_direction and scene.visual_brief:
        context["visual_direction"] = scene.visual_brief
    passage = script_passage or source_excerpt(scene.body or scene.summary or "", subject, 1800)
    if passage:
        context["screenplay_excerpt"] = passage
    if row.chapter_id:
        context.update(novel=row.novel, chapter=row.chapter or str(row.chapter_ordinal))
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
        raise NotFound(msg('generation.thisAssetIsNotAssociatedWithTheCurrentSourcePlease'))
    row = matches[0]
    if len(matches) > 1:
        # A chapter/script may contain several distinct looks. Never silently pick the first.
        context = {"multiple_scenes": True}
        if data.novel_id or data.chapter_id:
            context["novel"] = row.novel
        if data.script_id:
            context["script"] = row.script
        if data.chapter_id:
            context["chapter"] = row.chapter or str(row.chapter_ordinal)
        return AssetSource(context, [])

    members = db.scalars(
        select(SceneElement)
        .where(
            SceneElement.active.is_(True),
            SceneElement.asset_id == asset.id,
            SceneElement.scene_id == row.scene_id,
        )
        .order_by(SceneElement.name, SceneElement.id)
    ).all()
    appearances = [
        {
            "name": m.name,
            "direction": m.direction or m.prompt or "",
            "script_evidence": m.evidence or "",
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


def accepted_passages(db, shot_id, scene):
    rows = db.execute(
        select(ShotScriptSource.block_id, ShotScriptSource.accepted_text)
        .where(
            ShotScriptSource.shot_id == shot_id,
            ShotScriptSource.scene_id == scene.id,
            ShotScriptSource.accepted_text.is_not(None),
        )
        .order_by(ShotScriptSource.block_id)
    ).all()
    order = {block["id"]: i for i, block in enumerate(scene.script_blocks or [])}
    rows.sort(key=lambda row: order.get(row.block_id, len(order)))
    return [row.accepted_text for row in rows]


def _shot_context(db, project_id, shot, data):
    row = source_row(db, project_id, data, shot.scene_id)
    # Use the production resolver: pinned versions, floating scene looks and visible aspects
    # must describe the same references that will actually be used for the shot.
    refs = inputs.resolved(db, shot)
    board = shot.storyboard or {}
    passages = accepted_passages(db, shot.id, db.get(Scene, shot.scene_id))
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
    )
    selected = None
    if shot.selected_generation_id:
        selected = db.execute(
            select(Generation.output_type, Generation.prompt_snapshot)
            .outerjoin(
                GeneratedMaterialState, GeneratedMaterialState.generation_id == Generation.id
            )
            .where(
                Generation.id == shot.selected_generation_id,
                Generation.project_id == project_id,
                Generation.target_type == "shot",
                Generation.target_id == shot.id,
                Generation.output_blob_hash.is_not(None),
                GeneratedMaterialState.deleted_at.is_(None),
            )
        ).one_or_none()
    source = _scene_context(
        db, row, subject,
        include_direction=board.get("inherit_scene", True),
        script_passage=passage,
    )
    composed = shot_service.compose_prompt(db, project_id, shot.id, data.media_type, inputs=refs)
    # The writer receives each resolved look and the scene brief as named, separate fields.
    # Keep the remaining shot-specific portions (or the user's complete manual override).
    shown = {shot.title, shot.description, source.get("visual_direction"), data.prompt}
    shown.update(part for ref in refs for part in ref["parts"])
    shot_prompt = ""
    if composed.final_prompt != data.prompt:
        shot_prompt = ", ".join(part for part in composed.parts if part not in shown)
    selected_result = None
    if selected:
        selected_result = {"type": selected.output_type}
        shown.add(composed.final_prompt)
        if selected.prompt_snapshot and selected.prompt_snapshot not in shown:
            selected_result["original_prompt"] = selected.prompt_snapshot
    return {
        "title": shot.title,
        "description": shot.description or "",
        "generation_prompt": shot_prompt,
        "selected_result": selected_result,
        "duration_sec": board.get("duration_sec") if data.media_type == "video" else None,
        "references": [
            {
                "name": r["name"],
                "role": r["role"],
                "visible_details": "，".join(p for p in r["parts"] if p != r["name"]),
                "evidence": r["evidence"] or "",
            }
            for r in refs
        ],
        "linked_media_notes": [
            {
                "name": m.name,
                "type": m.media_type,
                "purpose": m.purpose,
                "note": m.note or "",
            }
            for m in media
        ],
        "source": source,
    }


def for_target(db, project_id, data):
    if data.target_type == "scene":
        row = source_row(db, project_id, data, data.target_id)
        scene = db.get(Scene, row.scene_id)
        members = roster(db, scene.id)
        subjects = [m.name for m in members]
        subject = "\n".join(filter(None, [scene.title, scene.summary, *subjects]))
        return {
            "title": scene.title,
            "summary": scene.summary,
            "elements": subjects,
            "appearance_guidance": (
                "本场人物和物件的造型用于约束环境的一致性。保留造型中已给出的气候和光照线索。"
                "角色肖像和单镜动作只在影响本场环境时才需要提及。"
            ),
            "appearances": [
                {
                    "name": m.name,
                    "kind": m.kind,
                    "direction": m.direction or m.prompt or "",
                    "basis": "已保存的本场造型" if m.direction else "剧本提取",
                    "evidence": m.evidence or "",
                }
                for m in members if m.direction or m.prompt or m.evidence
            ],
            "source": _scene_context(db, row, subject),
        }
    target = jobs.validate_target(db, project_id, data.target_type, data.target_id)
    if data.target_type == "shot":
        return _shot_context(db, project_id, target, data)
    asset_prompt = service._final_prompt(db, project_id, "asset", target.id, None)
    from app.modules.generation.asset_sheets import BRIEFS

    context = {
        **({"sheet_composition": BRIEFS[target.type]} if data.media_type == "image" and target.type in BRIEFS else {}),
        "name": target.name,
        "asset_type": target.type,
        "generation_prompt": asset_prompt if asset_prompt not in {target.name, data.prompt} else "",
        "visible_traits": {
            k: str(v)
            for k, v in inputs.visual_traits(target.meta or {}, "").items()
            if k in inputs.ASPECTS and v
        },
    }
    if data.has_source_scope:
        context["source"] = scoped_asset(db, project_id, target, data).context
    return context
