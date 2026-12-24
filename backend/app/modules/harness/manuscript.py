"""Start an ordered film from an actual selection, never a model-supplied object id."""
import uuid
from datetime import datetime

from sqlalchemy import Text, cast, func
from sqlalchemy.dialects.postgresql import JSONPATH

from app.core.errors import Conflict
from app.core.localization import msg
from app.models.narrative import Chapter, Scene, Script
from app.modules.harness import authoring, director, project_tools


def _readable_scenes(db, ctx, context, kind, key, expected):
    """Bound scene previews in SQL. project.read loads the current scene separately."""
    query = project_tools._visible(ctx.project.id, project_tools.RESOURCES["scene"])
    if kind == "script":
        query = query.where(Scene.script_id == key, Script.updated_at == expected)
    else:
        query = query.where(Scene.id == key, Scene.updated_at == expected)
    rows = db.execute(
        query.with_only_columns(
            Scene.id, Scene.updated_at, func.left(Scene.title, 100).label("heading"),
            func.left(func.coalesce(
                func.nullif(Scene.summary, ""), func.nullif(Scene.legacy_body, ""),
                cast(func.jsonb_path_query_array(
                    Scene.script_blocks, cast("$[*].text", JSONPATH)
                ), Text), "",
            ), 340).label("excerpt"),
        ).order_by(Scene.script_position.asc().nulls_last(), Scene.ordinal, Scene.id).limit(21)
    ).all()
    if not rows:
        raise Conflict(msg("harness.noManuscriptScenes"))
    if len(rows) > 20:
        raise Conflict(msg("harness.longManuscript"))
    authoring.check_scope(context, {("scene", str(row.id)) for row in rows})
    return [
        {
            "source": {"kind": "scene", "id": str(row.id),
                       "expected_updated_at": row.updated_at.isoformat()},
            "heading": row.heading or "", "excerpt": row.excerpt,
        } for row in rows
    ]


def bind(db, ctx, context, outline):
    from app.modules.harness.outline import _invalid

    files = context.input_context.get("project_files") or []
    if len(files) != 1 or files[0].get("kind") not in ("chapter", "script", "scene"):
        raise _invalid()
    source, = files
    kind = source["kind"]
    try:
        key = uuid.UUID(str(source["id"]))
        expected = datetime.fromisoformat(source["expected_updated_at"])
    except (KeyError, TypeError, ValueError) as exc:
        raise _invalid() from exc
    authoring.check_scope(context, {(kind, str(key))})
    tools = outline["tools"]
    studio = dict(outline.get("studio", {}))
    if kind == "chapter":
        if tools[0] != director.SCRIPT:
            raise _invalid()
        row = db.execute(
            project_tools._visible(ctx.project.id, project_tools.RESOURCES[kind])
            .with_only_columns(
                Chapter.id, Chapter.updated_at, Chapter.novel_id, Chapter.title,
                func.left(Chapter.content, 380).label("excerpt"),
            ).where(Chapter.id == key, Chapter.updated_at == expected)
        ).one_or_none()
        if not row:
            raise Conflict(msg("projectTools.changed"))
        pin = {"kind": kind, "id": str(key), "expected_updated_at": row.updated_at.isoformat()}
        studio.update(novel_id=str(row.novel_id), chapters=[pin], chapter_notes=[{
            "source": pin, "title": row.title[:120], "excerpt": row.excerpt or "",
        }])
    else:
        if (
            tools[0] not in {director.ASSET, director.BOARD}
            or tools.count(director.BOARD) != 1
            or {director.BOOK, director.CHAPTER, director.SCRIPT}.intersection(tools)
        ):
            raise _invalid()
        notes = _readable_scenes(db, ctx, context, kind, key, expected)
        studio.update(
            all_scenes=True, scenes=[n["source"] for n in notes], script_notes=notes, scene_index=0
        )
    return director.advance(outline, studio, repeat=True)
