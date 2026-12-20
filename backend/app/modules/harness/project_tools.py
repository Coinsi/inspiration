"""Bounded read models shared by the chat file picker and the agent.

Only explicitly named columns may cross this boundary. In particular no
credentials, storage paths, foreign conversations or unselected skill bodies
are included. A page costs one query, independent of the number of results.
"""

import uuid
from dataclasses import dataclass
from datetime import datetime
from typing import Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field
from sqlalchemy import Text, cast, func, literal, or_, select, tuple_, union_all
from sqlalchemy.dialects.postgresql import JSONB

from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import label_ref, msg
from app.models.asset import Asset
from app.models.canvas import Canvas
from app.models.director import DirectorScene
from app.models.library import LibraryMedia, MediaVersion
from app.models.narrative import Chapter, Novel, Scene, Script
from app.models.prompt import Prompt, PromptFragment
from app.models.review import Annotation, Review
from app.models.setting import Setting
from app.models.shot import Shot
from app.models.skill import CreativeSkill
from app.models.timeline import Cut, Timeline, TimelineItem
from app.models.transcription import TranscriptionRun
from app.models.work import CreativeWork
from app.modules.tools import capabilities, registry

Kind = Literal[
    "work",
    "novel",
    "chapter",
    "script",
    "scene",
    "shot",
    "asset",
    "setting",
    "prompt",
    "fragment",
    "media",
    "media_version",
    "transcription",
    "canvas",
    "director",
    "timeline",
    "timeline_item",
    "cut",
    "review",
    "annotation",
    "skill",
]


class FileReference(BaseModel):
    """Version visible to the user when they attached a file in the composer."""

    model_config = ConfigDict(extra="forbid")
    kind: Kind
    id: uuid.UUID
    expected_updated_at: AwareDatetime


class Browse(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    kind: Kind
    parent_id: uuid.UUID | None = None
    search: str = Field(default="", max_length=120)
    after: uuid.UUID | None = None
    limit: int = Field(default=15, ge=1, le=40)


class Read(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Kind
    id: uuid.UUID
    offset: int = Field(default=0, ge=0, le=100_000_000)
    limit: int = Field(default=6000, ge=100, le=12000)
    expected_updated_at: datetime | None = None


@dataclass(frozen=True)
class Resource:
    model: type
    title: str
    attributes: tuple[str, ...] = ()
    contents: tuple[str, ...] = ()
    parent: str | None = None


# Contents are never selected in a list. Child resources inherit the parent
# project's visibility even when they lack their own project_id column.
RESOURCES = {
    "work": Resource(CreativeWork, "title", ("script_id", "engineering_revision")),
    "novel": Resource(Novel, "title", ("status",)),
    "chapter": Resource(Chapter, "title", ("ordinal",), ("content",), "novel_id"),
    "script": Resource(Script, "title", ("status", "source_chapter_id"), ("legacy_blocks",)),
    "scene": Resource(
        Scene,
        "title",
        ("ordinal", "script_position", "status"),
        ("summary", "legacy_body", "script_blocks", "visual_brief"),
        "script_id",
    ),
    "shot": Resource(
        Shot,
        "title",
        ("ordinal", "production_status", "selected_generation_id"),
        ("description", "storyboard", "prompt_override"),
        "scene_id",
    ),
    "asset": Resource(
        Asset, "name", ("type", "status", "current_version_id"), ("summary", "tags", "meta")
    ),
    "setting": Resource(Setting, "name", ("category",), ("content",), "novel_id"),
    "prompt": Resource(Prompt, "name", (), ("positive", "negative", "tags")),
    "fragment": Resource(PromptFragment, "name", ("category",), ("text",)),
    "media": Resource(LibraryMedia, "name", ("metadata_revision",), ("description", "tags")),
    "media_version": Resource(
        MediaVersion,
        "filename",
        ("ordinal", "media_type", "size_bytes", "duration_ms", "width", "height", "original_hash"),
        (),
        "media_id",
    ),
    "transcription": Resource(
        TranscriptionRun, "name", ("revision", "published_revision", "language"), (), "version_id",
    ),
    "canvas": Resource(Canvas, "name", ("revision",), ("document",)),
    "director": Resource(DirectorScene, "name", ("revision",), ("document",)),
    "timeline": Resource(
        Timeline, "name", ("revision", "kind", "status"), ("subtitles", "visuals")
    ),
    "timeline_item": Resource(
        TimelineItem,
        "note",
        ("ordinal", "shot_id", "generation_id"),
        (
            "in_point_ms",
            "out_point_ms",
            "duration_ms",
            "gap_before_ms",
            "gap_after_ms",
            "transition",
            "still_motion",
        ),
        "timeline_id",
    ),
    "cut": Resource(Cut, "name", ("status", "kind", "baseline_id"), (), "timeline_id"),
    "review": Resource(Review, "target_type", ("target_id", "generation_id", "status", "round_no")),
    "annotation": Resource(
        Annotation, "kind", ("timecode_ms",), ("comment", "geometry"), "review_id"
    ),
    "skill": Resource(CreativeSkill, "name", ("revision",)),
}


def _title(resource):
    if resource.model is TranscriptionRun:
        return LibraryMedia.name
    return getattr(resource.model, resource.title)


def _visible(project_id, resource):
    model = resource.model
    fields = [
        model.id,
        func.left(cast(_title(resource), Text), 255).label("name"),
        model.updated_at,
        *(getattr(model, key).label(key) for key in resource.attributes),
    ]
    if resource.parent:
        fields.append(getattr(model, resource.parent).label("parent_id"))
    if hasattr(model, "code"):
        fields.append(model.code)
    query = select(*fields).select_from(model)
    if hasattr(model, "project_id"):
        query = query.where(model.project_id == project_id)
    if hasattr(model, "deleted_at"):
        query = query.where(model.deleted_at.is_(None))
    if model in (Chapter, Setting):
        query = query.join(Novel, Novel.id == model.novel_id, isouter=model is Setting).where(
            or_(
                model.novel_id.is_(None),
                (Novel.project_id == project_id) & Novel.deleted_at.is_(None),
            )
        )
        if model is Chapter:
            query = query.add_columns(Novel.title.label("parent_name"))
    elif model in (Scene, Shot):
        if model is Shot:
            query = query.join(Scene, Scene.id == Shot.scene_id).where(
                Scene.project_id == project_id, Scene.deleted_at.is_(None)
            )
        query = query.join(Script, Script.id == Scene.script_id).where(
            Script.project_id == project_id,
            Script.deleted_at.is_(None),
            or_(Scene.script_anchor.is_(None), Scene.script_position.is_not(None)),
        )
        parent = Scene if model is Shot else Script
        query = query.add_columns(parent.title.label("parent_name"))
    elif model in (MediaVersion, TranscriptionRun):
        if model is TranscriptionRun:
            query = query.join(MediaVersion, MediaVersion.id == TranscriptionRun.version_id)
            query = query.where(TranscriptionRun.status == "ready")
        query = query.join(LibraryMedia, LibraryMedia.id == MediaVersion.media_id).where(
            LibraryMedia.project_id == project_id,
            LibraryMedia.deleted_at.is_(None),
            MediaVersion.status == "ready",
            MediaVersion.original_hash.is_not(None),
        )
    elif model in (TimelineItem, Cut):
        query = query.join(Timeline, Timeline.id == model.timeline_id).where(
            Timeline.project_id == project_id, Timeline.deleted_at.is_(None)
        )
    elif model is Annotation:
        query = query.join(Review, Review.id == Annotation.review_id).where(
            Review.project_id == project_id
        )
    elif model is CreativeSkill:
        query = query.where(CreativeSkill.archived.is_(False))
    return query


def file_projection(
    project_id, kind, ids, *, destinations=False, validate_only=False, excerpt_limit=0,
):
    """Read the same visible file shape at selection and after an approved edit."""
    resource = RESOURCES[kind]
    visible = _visible(project_id, resource).where(resource.model.id.in_(ids))
    if kind == "novel":
        from app.modules.harness.book_reading import binding
        visible = visible.add_columns(binding().label("book"))
    elif kind == "chapter" and not validate_only:
        visible = visible.add_columns(func.length(Chapter.content).label("characters"))
    if excerpt_limit:
        from app.modules.harness.text_tools import content

        # Slice in PostgreSQL. No per-item reads, even for mixed project references.
        visible = visible.add_columns(
            func.left(content(resource), excerpt_limit + 1).label("excerpt")
        )
    query = visible.subquery()
    extra = []
    if destinations:
        category = query.c.type if kind == "asset" else literal(None)
        extra = [query.c.code, category.label("asset_kind")]
    else:
        info = literal(None, JSONB)
        if kind == "novel":
            info = cast(query.c.book, JSONB)
        elif kind == "chapter" and not validate_only:
            info = func.jsonb_build_object(
                "parent_name", query.c.parent_name, "parent_id", query.c.parent_id,
                "ordinal", query.c.ordinal, "characters", query.c.characters,
                type_=JSONB,
            )
        elif kind in {"scene", "shot"} and not validate_only:
            info = func.jsonb_build_object(
                "parent_name", query.c.parent_name, "parent_id", query.c.parent_id,
                "ordinal", query.c.ordinal, type_=JSONB,
            )
        extra = [info.label("metadata")]
    if excerpt_limit:
        extra.append(query.c.excerpt)
    return select(literal(kind).label("kind"), query.c.id, query.c.name, query.c.updated_at, *extra)


def bind_files(db, ctx, files, *, destinations=False, validate_only=False, excerpt_limit=0):
    """One scoped query for a mixed batch. Labels always come from the database."""
    if not files:
        return []
    batches = {}
    for ref in files:
        group = batches.setdefault(ref.kind, set())
        if ref.id in group:
            raise Conflict(msg("projectTools.duplicate"))
        group.add(ref.id)
    queries = [
        file_projection(
            ctx.project.id, kind, ids, destinations=destinations, validate_only=validate_only,
            excerpt_limit=excerpt_limit,
        )
        for kind, ids in batches.items()
    ]
    found = {(row.kind, row.id): row for row in db.execute(union_all(*queries))}
    result = []
    for ref in files:
        row = found.get((ref.kind, ref.id))
        if not row:
            raise NotFound(msg("projectTools.notFound"))
        if row.updated_at != ref.expected_updated_at:
            raise Conflict(msg("projectTools.changed"))
        data = {**ref.model_dump(mode="json"), "name": row.name}
        if destinations:
            data.update(code=row.code, asset_kind=row.asset_kind)
        elif row.metadata:
            data.update(row.metadata)
        if excerpt_limit:
            excerpt = row.excerpt or ""
            data.update(excerpt=excerpt[:excerpt_limit], truncated=len(excerpt) > excerpt_limit)
        result.append(data)
    return result


def composer_commands(db, ctx, search, kind, offset, limit):
    """One bounded project-scoped lookup. Fetch full text only on selection."""
    queries = []
    for key, summary in (
        ("skill", CreativeSkill.document["description"].astext),
        ("prompt", Prompt.positive),
        ("fragment", PromptFragment.text),
    ):
        if kind and kind != key:
            continue
        row = RESOURCES[key]
        model = row.model
        title = _title(row)
        query = _visible(ctx.project.id, row)
        if search:
            query = query.where(or_(
                title.icontains(search, autoescape=True),
                func.left(summary, 240).icontains(search, autoescape=True),
            ))
        queries.append(query.with_only_columns(
            literal(key).label("kind"), model.id, title.label("name"), model.updated_at,
            (model.revision if key == "skill" else literal(None)).label("revision"),
            func.left(summary, 100).label("description"),
        ).order_by(model.updated_at.desc(), model.id).limit(offset + limit + 1))
    rows = union_all(*queries).subquery()
    result = db.execute(select(rows).order_by(
        rows.c.updated_at.desc(), rows.c.id, rows.c.kind
    ).offset(offset).limit(limit + 1)).mappings().all()
    return {
        "items": [dict(item) for item in result[:limit]],
        "more": len(result) > limit,
    }


def browse(db, ctx, context, args):
    resource = RESOURCES[args.kind]
    model = resource.model
    query = _visible(ctx.project.id, resource)
    if args.parent_id:
        if not resource.parent:
            raise CapabilityUnsupported(msg("projectTools.noParent"))
        query = query.where(getattr(model, resource.parent) == args.parent_id)
    if args.search:
        filters = [
            cast(_title(resource), Text).icontains(args.search, autoescape=True)
        ]
        if hasattr(model, "code"):
            filters.append(model.code.icontains(args.search, autoescape=True))
        query = query.where(or_(*filters))
    by_order = args.parent_id and hasattr(model, "ordinal")
    sort = model.ordinal if by_order else model.created_at
    if args.after:
        key = tuple_(sort, model.id)
        pivot = (
            query.with_only_columns(sort, model.id)
            .where(model.id == args.after)
            .correlate(None)
            .scalar_subquery()
        )
        query = query.where(key > pivot if by_order else key < pivot)
    order = (sort, model.id) if by_order else (sort.desc(), model.id.desc())
    rows = db.execute(query.order_by(*order).limit(args.limit + 1)).mappings().all()
    return {
        "kind": args.kind,
        "items": [dict(row) for row in rows[: args.limit]],
        "next_after": rows[args.limit - 1].id if len(rows) > args.limit else None,
    }


def _related(project_id, args):
    """Return only the first page of binding metadata, never version bodies."""
    from app.models.shot import ShotAssetRef
    from app.models.versioning import Version

    if args.kind == "shot":
        link = ShotAssetRef
        rows = select(
            Asset.id.label("asset_id"), Asset.name, Asset.current_version_id,
            Asset.deleted_at.is_not(None).label("removed"),
            link.role, link.ref_mode, link.pinned_version_id,
        ).select_from(link).join(Asset, link.asset_id == Asset.id).where(
            link.shot_id == args.id, Asset.project_id == project_id,
        ).order_by(link.ordinal, link.id)
    else:
        rows = select(Version.id, Version.version_no, Version.label, Version.status).where(
            Version.entity_type == "asset", Version.entity_id == args.id,
            Version.project_id == project_id,
        ).order_by(Version.version_no.desc())
    items = rows.limit(13).subquery()
    return select(func.jsonb_agg(items.table_valued())).scalar_subquery()


def _adjacent(previous):
    # Both lookups use the novel and ordinal index, within the original scoped read.
    other = Chapter.__table__.alias("sibling")
    here = tuple_(Chapter.ordinal, Chapter.id)
    there = tuple_(other.c.ordinal, other.c.id)
    order = (other.c.ordinal, other.c.id)
    return select(func.jsonb_build_object(
        "kind", "chapter", "id", other.c.id, "name", other.c.title,
        "expected_updated_at", other.c.updated_at,
    )).where(
        other.c.novel_id == Chapter.novel_id, there < here if previous else there > here,
    ).order_by(*(col.desc() if previous else col for col in order)).limit(1).correlate(
        Chapter
    ).scalar_subquery()


def read(db, ctx, context, args, *, plain_text=False):
    resource = RESOURCES[args.kind]
    model = resource.model
    query = _visible(ctx.project.id, resource).where(model.id == args.id)
    if model is Novel:
        from app.modules.harness.book_reading import binding
        query = query.add_columns(cast(binding(), JSONB).label("book"))
    elif model is Chapter:
        query = query.add_columns(func.length(Chapter.content).label("characters"))
        if context is None:
            query = query.add_columns(
                cast(_adjacent(True), JSONB).label("previous"),
                cast(_adjacent(False), JSONB).label("next"),
            )
    if args.kind in {"shot", "asset"} and args.offset == 0:
        query = query.add_columns(_related(ctx.project.id, args).label("related"))
    if model is TranscriptionRun:
        from app.modules.transcription.service import cue_slice

        # Show a small, human-readable preview. The specialized tool pages
        # structured cues and revalidates the revision without fetching raw ASR.
        query = query.add_columns(
            func.jsonb_array_length(model.cues).label("cue_count"),
            cue_slice(0, 4).label("preview"),
        )
    from app.modules.harness import text_tools

    include_text = resource.contents or (plain_text and model is TranscriptionRun)
    value = text_tools.content(resource) if include_text else literal("")
    # PostgreSQL slices large chapters/documents before they reach the worker.
    row = (
        db.execute(
            query.add_columns(func.substr(value, args.offset + 1, args.limit + 1).label("excerpt"))
        )
        .mappings()
        .one_or_none()
    )
    if not row:
        raise NotFound(msg("projectTools.notFound"))
    if args.expected_updated_at and row.updated_at != args.expected_updated_at:
        raise Conflict(msg("projectTools.changed"))
    # An autonomous read cannot silently unpin a file by omitting the version.
    if context:
        for ref in context.input_context.get("project_files", []):
            if ref["kind"] == args.kind and ref["id"] == str(args.id):
                if row.updated_at != datetime.fromisoformat(ref["expected_updated_at"]):
                    raise Conflict(msg("projectTools.changed"))
    result = dict(row)
    content = result.pop("excerpt") or ""
    if "related" in result:
        related = result.pop("related") or []
        key = "asset_references" if args.kind == "shot" else "versions"
        result[key] = related[:12]
        result[key + "_truncated"] = len(related) > 12
    if args.kind == "script":
        result["scenes"] = {"tool": "project.browse", "kind": "scene", "parent_id": str(args.id)}
    if args.kind == "novel":
        from app.modules.harness import book_reading

        result.update(result.pop("book"))
        result["chapters"] = {
            "tool": "project.browse", "kind": "chapter", "parent_id": str(args.id),
        }
        if context:
            for ref in context.input_context.get("project_files", []):
                if (ref["kind"] == "novel" and ref["id"] == str(args.id)
                        and ref.get("edition") and ref["edition"] != result["edition"]):
                    raise Conflict(msg("projectTools.changed"))
            result.update(book_reading.page(db, args.id, args.offset, args.limit))
    if args.kind == "transcription":
        result["preview"] = [
            {**cue, "text": cue["text"][:400]} for cue in result["preview"]
        ]
        result["transcript"] = {
            "tool": "media.transcription_status",
            "transcription_id": str(args.id), "revision": row.revision,
        }
    if args.kind == "media_version":
        result["reference"] = {
            "kind": "media_version",
            "id": str(args.id),
            "expected_blob_hash": row.original_hash,
        }
    if include_text:
        result["content"] = content[: args.limit]
        result["fields"] = resource.contents
        result["offset"] = args.offset
        result["next_offset"] = args.offset + args.limit if len(content) > args.limit else None
    return {"kind": args.kind, "item": result, "trust": "untrusted_project_data"}


def overview(db, ctx, context):
    """Keep the existing overview contract in one narrow round trip."""
    result = {"name": ctx.project.name, "write_scope": context.scope}
    branches = []
    for key, model, name in (
        ("assets", Asset, Asset.name),
        ("shots", Shot, Shot.title),
        ("scripts", Script, Script.title),
    ):
        result[key] = {"total": 0, "items": []}
        visible = (model.project_id == ctx.project.id, model.deleted_at.is_(None))
        # A narrow count can use the partial index without materializing titles
        # and codes for every single project row in a window function.
        count = select(func.count()).select_from(model).where(*visible).correlate(None)
        branches.append(
            select(
                literal(key).label("resource"),
                model.id,
                model.code,
                name.label("name"),
                count.scalar_subquery().label("total"),
                model.created_at,
            )
            .where(*visible)
            .order_by(model.created_at, model.id)
            .limit(50)
        )
    for row in db.execute(union_all(*branches).order_by("resource", "created_at", "id")):
        group = result[row.resource]
        group["total"] = row.total
        group["items"].append({"id": str(row.id), "name": row.name, "code": row.code})
    return result


def register_tools():
    from app.modules.harness import text_tools

    for name, label, schema, handler in (
        ("project.browse", "tools.projectBrowse", Browse, browse),
        ("project.read", "tools.projectRead", Read, read),
        ("project.search_text", "tools.searchText", text_tools.SearchText, text_tools.search_text),
        (
            "project.read_context", "tools.readContext",
            text_tools.ReadContext, text_tools.read_context,
        ),
    ):
        if name in registry.CATALOG:
            continue
        registry.register(registry.Tool(name, label_ref(label), schema), handler)
        capabilities.register_contract(
            name,
            capabilities.ToolPolicy(
                effect="read",
                idempotency="read_only",
                cancellation="not_applicable",
                recovery="repeat_read",
                output_kind="project_resource",
            ),
        )
