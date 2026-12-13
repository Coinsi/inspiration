"""Shot choices for media references. Resolve only the displayed selection."""

from sqlalchemy import and_, case, func, or_, select, tuple_

from app.models.generation import Generation
from app.models.narrative import Scene, Script
from app.models.shot import Shot
from app.modules.narrative.sources import chapter_index

PAGE = 30


def selected_output():
    return and_(
        Generation.id == Shot.selected_generation_id,
        Generation.project_id == Shot.project_id,
        Generation.target_type == "shot", Generation.target_id == Shot.id,
        Generation.output_type.in_(("image", "video")),
    )


def linked():
    return and_(
        Script.deleted_at.is_(None), Scene.deleted_at.is_(None),
        or_(Scene.script_anchor.is_(None), Scene.script_position.is_not(None)),
    )


def sources(db, project_id):
    """Just the two fields used by the script filter, no scenes or script text."""
    live = (
        select(Shot.id).select_from(Shot)
        .join(Scene, Scene.id == Shot.scene_id)
        .where(
            Scene.script_id == Script.id, linked(), Scene.project_id == project_id,
            Shot.project_id == project_id, Shot.deleted_at.is_(None),
        ).correlate(Script).exists()
    )
    query = (
        select(Script.id, Script.title)
        .where(Script.project_id == project_id, Script.deleted_at.is_(None), live)
        .order_by(Script.created_at.desc(), Script.id)
    )
    return [dict(row) for row in db.execute(query).mappings()]


def page(db, project_id, *, q="", script_id=None, unlinked=False, after=None, shot_id=None):
    chapters = chapter_index(project_id)
    cols = [
        Shot.id, Shot.code, Shot.ordinal, Shot.title, Shot.scene_id,
        Scene.title.label("scene_title"),
        case((linked(), Script.id)).label("script_id"),
        case((linked(), Script.title)).label("script_title"),
        chapters.c.title.label("chapter_title"), chapters.c.novel_title,
        Shot.selected_generation_id,
        Generation.output_blob_hash.label("image"), Generation.output_type.label("media_type"),
    ]
    if shot_id:
        cols.extend([Shot.description, Scene.summary.label("scene_summary")])
    else:
        # Keep the page small regardless of the size of a production brief.
        # Only the inspected shot needs the full description and scene summary.
        cols.append(func.left(Shot.description, 240).label("description"))
        if not after:
            cols.append(func.count().over().label("total"))
    query = (
        select(*cols).select_from(Shot)
        .join(Scene, and_(Scene.id == Shot.scene_id, Scene.project_id == project_id))
        .join(Script, and_(Script.id == Scene.script_id, Script.project_id == project_id))
        .outerjoin(
            chapters,
            chapters.c.id == func.coalesce(Scene.adapted_from_chapter_id, Script.source_chapter_id),
        )
        .outerjoin(Generation, selected_output())
        .where(Shot.project_id == project_id, Shot.deleted_at.is_(None))
    )
    if shot_id:
        query = query.where(Shot.id == shot_id)
    if unlinked:
        query = query.where(~linked())
    if script_id:
        query = query.where(linked(), Script.id == script_id)
    if q := q.strip():
        fields = (
            Shot.title, Shot.description, Shot.code, Scene.title, case((linked(), Script.title)),
            chapters.c.title, chapters.c.novel_title,
        )
        query = query.where(or_(*(field.icontains(q, autoescape=True) for field in fields)))
    if after:
        pivot = (
            select(Shot.code, Shot.id)
            .where(Shot.project_id == project_id, Shot.id == after)
            .correlate(None).scalar_subquery()
        )
        query = query.where(tuple_(Shot.code, Shot.id) > pivot)
    rows = db.execute(query.order_by(Shot.code, Shot.id).limit(PAGE + 1)).mappings().all()
    items = []
    for row in rows[:PAGE]:
        item = {k: v for k, v in row.items() if k not in {"total", "image", "media_type"}}
        if row["selected_generation_id"]:
            item["selected_preview"] = {
                "generation_id": row["selected_generation_id"],
                "type": row["media_type"], "blob_hash": row["image"],
            }
        items.append(item)
    return {
        "items": items,
        "total": (rows[0].get("total", len(items)) if rows else 0) if not after else None,
        "next_after": items[-1]["id"] if len(rows) > PAGE else None,
    }
