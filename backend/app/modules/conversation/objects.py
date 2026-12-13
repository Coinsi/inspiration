"""Bounded catalog for choosing objects in a conversation.

The same visibility checks as project.read apply to parents, including scenes
removed from the current screenplay. Never hydrate an entire script, shot
document, generation history or asset to show its name.
"""

from typing import Literal, get_args

from sqlalchemy import (
    and_,
    case,
    func,
    literal,
    literal_column,
    or_,
    select,
    true,
    tuple_,
    union_all,
)

from app.models.asset import Asset
from app.models.generation import Generation
from app.models.narrative import Chapter, Novel, Scene, Script
from app.models.setting import Setting
from app.models.shot import Shot
from app.modules.harness import project_tools

Kind = Literal["script", "scene", "shot", "asset", "setting"]
BrowseKind = Literal[Kind, "novel"]
PAGE = 24


def _base(project_id, kind):
    resource = project_tools.RESOURCES[kind]
    return project_tools._visible(project_id, resource)


def labels(db, project_id, ids):
    """A chip needs a name only. A shared UUID across kinds never changes its kind."""
    queries = []
    for kind in get_args(Kind):
        model = project_tools.RESOURCES[kind].model
        query = _base(project_id, kind).where(model.id.in_(ids)).subquery()
        queries.append(select(literal(kind).label("kind"), query.c.id, query.c.name))
    return [dict(row) for row in db.execute(union_all(*queries)).mappings()]


def _counts(project_id):
    return select(*(
        select(func.count()).select_from(_base(project_id, kind).subquery())
        .scalar_subquery().label(f"count_{kind}")
        for kind in get_args(Kind)
    )).subquery()


def _scripts(rows):
    # Count blocks in the displayed scripts only. Preserve headings in legacy
    # files without sending their text through the database driver.
    page = rows.cte()
    headings = literal_column("""'$[*] ? (@.block_type == "scene_heading")'""")
    counts = (
        select(
            Scene.script_id,
            func.count().filter(Scene.script_anchor != "preamble").label("headings"),
            func.sum(func.jsonb_array_length(Scene.script_blocks)).label("blocks"),
        )
        .join(page, and_(page.c.id == Scene.script_id, page.c.project_id == Scene.project_id))
        .where(Scene.deleted_at.is_(None), Scene.script_position.is_not(None))
        .group_by(Scene.script_id)
        .subquery()
    )
    legacy = func.jsonb_array_length(Script.legacy_blocks)
    has_legacy = legacy > 0
    return (
        select(
            page.c.id, page.c.name, page.c.created_at,
            case((has_legacy, legacy), else_=func.coalesce(counts.c.blocks, 0)).label("blocks"),
            case(
                (has_legacy, func.jsonb_array_length(
                    func.jsonb_path_query_array(Script.legacy_blocks, headings)
                )),
                else_=func.coalesce(counts.c.headings, 0),
            ).label("scenes"),
        )
        .select_from(page)
        .join(Script, Script.id == page.c.id)
        .outerjoin(counts, counts.c.script_id == page.c.id)
    )


def _page(project_id, kind, q, source_id, after):
    resource = project_tools.RESOURCES[kind]
    model = resource.model
    query = _base(project_id, kind)
    title = getattr(model, resource.title)
    fields = [model.id, title.label("name"), model.created_at]
    searchable = [title]
    if hasattr(model, "code"):
        searchable.append(model.code)
    if kind == "script":
        fields.append(model.project_id)
    elif kind == "asset":
        fields.extend([
            Asset.type.label("category"), func.left(Asset.summary, 240).label("description"),
            Asset.representative_blob_hash.label("image"),
        ])
        searchable.extend([Asset.type, Asset.summary])
    elif kind == "setting":
        fields.extend([
            Setting.category, Novel.title.label("novel"),
            func.left(Setting.content, 240).label("description"),
        ])
        searchable.extend([Setting.content, Setting.category, Novel.title])
    elif kind in ("scene", "shot"):
        query = (
            query.outerjoin(
                Chapter, Chapter.id == func.coalesce(
                    Scene.adapted_from_chapter_id, Script.source_chapter_id,
                ),
            )
            .outerjoin(Novel, and_(
                Novel.id == Chapter.novel_id, Novel.project_id == project_id,
                Novel.deleted_at.is_(None),
            ))
        )
        if source_id:
            query = query.where(or_(Script.id == source_id, Novel.id == source_id))
        chapter = case((Novel.id.is_not(None), Chapter.title))
        description = Scene.summary if kind == "scene" else Shot.description
        fields.extend([
            model.ordinal, Script.title.label("script"), Novel.title.label("novel"),
            chapter.label("chapter"), func.left(description, 240).label("description"),
        ])
        searchable.extend([Script.title, Scene.title, Novel.title, chapter, description])
        if kind == "shot":
            fields.extend([
                Scene.title.label("scene"), Generation.output_blob_hash.label("image"),
            ])
            query = query.outerjoin(Generation, and_(
                Generation.id == Shot.selected_generation_id,
                Generation.project_id == Shot.project_id,
                Generation.target_type == "shot", Generation.target_id == Shot.id,
                Generation.output_type.in_(("image", "video")),
            ))
    if q := q.strip():
        query = query.where(or_(*(col.icontains(q, autoescape=True) for col in searchable)))
    if after:
        pivot = (
            _base(project_id, kind).with_only_columns(model.created_at, model.id)
            .where(model.id == after).correlate(None).scalar_subquery()
        )
        query = query.where(tuple_(model.created_at, model.id) < pivot)
    page = (
        query.with_only_columns(*fields)
        .order_by(model.created_at.desc(), model.id.desc())
        .limit(PAGE + 1)
    )
    return (_scripts(page) if kind == "script" else page).subquery()


def browse(db, project_id, kind, *, q="", source_id=None, after=None, totals=False):
    page = _page(project_id, kind, q, source_id, after)
    if totals:
        counts = _counts(project_id)
        query = select(page, counts).select_from(counts.outerjoin(page, true()))
    else:
        query = select(page)
    rows = db.execute(query.order_by(page.c.created_at.desc(), page.c.id.desc())).mappings().all()
    items = [
        {k: v for k, v in row.items() if k != "created_at" and not k.startswith("count_")}
        for row in rows[:PAGE] if row["id"]
    ]
    result = {"items": items, "next_after": items[-1]["id"] if len(rows) > PAGE else None}
    if totals:
        result["counts"] = {k: rows[0][f"count_{k}"] for k in get_args(Kind)}
    return result
