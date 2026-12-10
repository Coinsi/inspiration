"""Manual generation inputs from immutable project media, independent of indexing."""

import uuid
from typing import Literal

from pydantic import BaseModel, ConfigDict, model_serializer, model_validator
from sqlalchemy import Integer, String, and_, cast, func, literal, or_, select, union_all

from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import display, msg
from app.models.asset import Asset
from app.models.attachment import Attachment
from app.models.creation import Creation
from app.models.generation import Generation
from app.models.library import LibraryMedia, MediaVersion
from app.models.material import GeneratedMaterialState
from app.models.shot import Shot
from app.models.storage import Blob
from app.models.timeline import Timeline
from app.models.work import CreativeWork
from app.modules.generation import jobs
from app.modules.library import service as library


class Reference(BaseModel):
    model_config = ConfigDict(extra="forbid")
    generation_id: uuid.UUID | None = None
    media_version_id: uuid.UUID | None = None
    attachment_id: uuid.UUID | None = None
    role: Literal["reference", "first_frame", "last_frame"] = "reference"

    @model_validator(mode="after")
    def one_source(self):
        if (
            sum(
                v is not None
                for v in (self.generation_id, self.media_version_id, self.attachment_id)
            )
            != 1
        ):
            raise ValueError(display('generation.pleaseSelectAnAttachmentGenerateAResultOrFix'))
        return self

    @model_serializer(mode="wrap")
    def serialize(self, handler):
        # Preserve old persisted requests and their idempotency comparisons.
        return {k: v for k, v in handler(self).items() if v is not None}

    @property
    def source_type(self):
        return (
            "attachment"
            if self.attachment_id
            else "media_version"
            if self.media_version_id
            else "generation"
        )

    @property
    def source_id(self):
        return self.attachment_id or self.media_version_id or self.generation_id


def resolve(db, project_id, reference, *, user_id=None, allow_audio=False):
    ref = reference if isinstance(reference, Reference) else Reference.model_validate(reference)
    if ref.attachment_id:
        row = (
            db.scalar(
                select(Attachment).where(
                    Attachment.id == ref.attachment_id,
                    Attachment.project_id == project_id,
                    Attachment.created_by == user_id,
                )
            )
            if user_id
            else None
        )
        if row is None:
            raise NotFound(msg('generation.theAttachmentDoesNotExistOrDoesNotBelongTo'))
        if row.status != "ready" or not row.blob_hash:
            raise Conflict(msg('generation.theAttachmentHasNotBeenUploadedYetPleaseWaitUntil'))
        blob_hash, kind = row.blob_hash, row.kind
        title, thumbnail = row.title, row.thumbnail_hash
    elif ref.media_version_id:
        media, version = library.version(db, project_id, ref.media_version_id)
        if version.status != "ready" or not version.original_hash:
            raise Conflict(msg('generation.theMaterialHasNotYetBeenUploadedPleaseWait'))
        blob_hash, kind = version.original_hash, version.media_type
        title, thumbnail = media.name, version.poster_hash
    else:
        item = jobs.source(db, project_id, ref.generation_id)
        jobs.validate_target(db, project_id, item.target_type, item.target_id)
        state = db.get(GeneratedMaterialState, item.id)
        if state and state.deleted_at:
            raise NotFound(msg('generation.mediaMovedToTrash'))
        blob_hash, kind = item.output_blob_hash, item.output_type
        title = (
            (state.name if state else None)
            or (item.input_refs or {}).get("filename")
            or item.prompt_snapshot
            or "项目素材"
        )
        thumbnail = (state.poster_hash if state else None) or item.thumbnail_hash
    if kind not in (("image", "video", "audio") if allow_audio else ("image", "video")):
        raise CapabilityUnsupported(
            msg("generation.theCurrentInterfaceDoesNotSupportAudioReferencesAudio")
        )
    blob = db.get(Blob, blob_hash)
    if not blob or blob.size_bytes <= 0:
        raise NotFound(msg('generation.theOriginalFileOfTheMaterialDoesNotExist'))
    if not blob.mime.startswith(kind + "/"):
        raise CapabilityUnsupported(
            msg("generation.theMaterialTypeDoesNotMatchTheOriginalFileFormat")
        )
    return {
        "id": ref.source_id,
        "source_type": ref.source_type,
        "blob_hash": blob_hash,
        "kind": kind,
        "thumbnail_hash": thumbnail,
        "mime": blob.mime,
        "duration_ms": blob.duration_ms,
        "size_bytes": blob.size_bytes,
        "title": title[:255],
    }


def _upload_rows(project_id, *, all_versions):
    # A pending new upload must not hide the preceding usable version. Selection
    # always stores its exact version ID; it never follows a mutable "latest" link.
    ready = (MediaVersion.status == "ready", MediaVersion.original_hash.is_not(None))
    join_version = MediaVersion.media_id == LibraryMedia.id
    if not all_versions:
        latest_ready = (
            select(MediaVersion.id)
            .where(MediaVersion.media_id == LibraryMedia.id, *ready)
            .order_by(MediaVersion.ordinal.desc())
            .limit(1)
            .correlate(LibraryMedia)
            .scalar_subquery()
        )
        join_version = MediaVersion.id == latest_ready
    return (
        select(
            MediaVersion.id.label("id"),
            literal("media_version").label("source_type"),
            LibraryMedia.name.label("title"),
            MediaVersion.original_hash.label("blob_hash"),
            MediaVersion.media_type.label("kind"),
            MediaVersion.poster_hash.label("thumbnail_hash"),
            MediaVersion.created_at.label("created_at"),
            MediaVersion.ordinal.label("ordinal"),
            MediaVersion.duration_ms.label("source_duration"),
            (
                LibraryMedia.name
                + " "
                + MediaVersion.filename
                + " "
                + LibraryMedia.description
                + " "
                + cast(LibraryMedia.tags, String)
            ).label("search_text"),
        )
        .select_from(LibraryMedia)
        .join(MediaVersion, join_version)
        .where(LibraryMedia.project_id == project_id, LibraryMedia.deleted_at.is_(None), *ready)
    )


def _generation_rows(project_id):
    targets = []
    for name, model in (
        ("asset", Asset),
        ("shot", Shot),
        ("creation", Creation),
        ("timeline", Timeline),
        ("work", CreativeWork),
    ):
        conditions = [model.id == Generation.target_id, model.project_id == project_id]
        if hasattr(model, "deleted_at"):
            conditions.append(model.deleted_at.is_(None))
        targets.append(
            and_(
                Generation.target_type == name,
                select(model.id).where(*conditions).correlate(Generation).exists(),
            )
        )
    title = func.coalesce(
        GeneratedMaterialState.name,
        Generation.input_refs["filename"].astext,
        func.nullif(Generation.prompt_snapshot, ""),
        "项目素材",
    )
    return (
        select(
            Generation.id,
            literal("generation"),
            func.left(title, 255),
            Generation.output_blob_hash,
            Generation.output_type,
            func.coalesce(GeneratedMaterialState.poster_hash, Generation.thumbnail_hash),
            Generation.created_at,
            literal(None, type_=Integer),
            literal(None, type_=Integer),
            title
            + " "
            + func.coalesce(Generation.prompt_snapshot, "")
            + " "
            + func.coalesce(Generation.input_refs["filename"].astext, "")
            + " "
            + func.coalesce(Generation.model, "")
            + " "
            + func.coalesce(GeneratedMaterialState.description, "")
            + " "
            + func.coalesce(cast(GeneratedMaterialState.tags, String), ""),
        )
        .outerjoin(GeneratedMaterialState, GeneratedMaterialState.generation_id == Generation.id)
        .where(
            Generation.project_id == project_id,
            Generation.output_blob_hash.is_not(None),
            GeneratedMaterialState.deleted_at.is_(None),
            Generation.input_refs["operation"].astext.is_distinct_from(
                "timeline_attachment_source"
            ),
            or_(*targets),
        )
    )


def _saved_attachment_rows(project_id, user_id):
    return select(
        Attachment.id,
        literal("attachment"),
        Attachment.title,
        Attachment.blob_hash,
        Attachment.kind,
        Attachment.thumbnail_hash,
        Attachment.saved_at,
        literal(None, type_=Integer),
        Attachment.duration_ms,
        Attachment.title
        + " "
        + Attachment.filename
        + " "
        + Attachment.description
        + " "
        + cast(Attachment.tags, String),
    ).where(
        Attachment.project_id == project_id,
        Attachment.created_by == user_id,
        Attachment.saved_at.is_not(None),
        Attachment.hidden_at.is_(None),
        Attachment.status == "ready",
    )


def _page(db, sources, kinds, query, offset, limit, *, editing=False):
    rows = union_all(*sources).subquery()
    c = rows.c
    columns = [c.id, c.source_type, c.title, c.kind, c.blob_hash, c.thumbnail_hash]
    if editing:
        columns.extend(
            [c.ordinal, func.coalesce(c.source_duration, Blob.duration_ms).label("duration_ms")]
        )
    stmt = (
        select(*columns)
        .join(Blob, Blob.hash == rows.c.blob_hash)
        .where(
            rows.c.kind.in_(kinds),
            Blob.size_bytes > 0,
            Blob.mime.like(rows.c.kind + "/%"),
        )
    )
    if query.strip():
        stmt = stmt.where(rows.c.search_text.icontains(query.strip(), autoescape=True))
    page = list(
        db.execute(
            stmt.order_by(rows.c.created_at.desc(), rows.c.source_type, rows.c.id)
            .offset(offset)
            .limit(limit + 1)
        ).mappings()
    )
    return {
        "items": [dict(row) for row in page[:limit]],
        "has_more": len(page) > limit,
    }


def catalog(db, project_id, *, query="", media_type="image", offset=0, limit=24):
    kinds = {"any": ("image", "video", "audio"), "all": ("image", "video")}.get(
        media_type, (media_type,)
    )
    sources = [_upload_rows(project_id, all_versions=False), _generation_rows(project_id)]
    return _page(db, sources, kinds, query, offset, limit)


def editing_catalog(db, ctx, *, query, media_type, offset, limit):
    # A timeline pin wraps an existing source. Listing it again on each use
    # would duplicate uploads and republish another editor's saved attachment.
    outputs = _generation_rows(ctx.project.id).where(
        Generation.input_refs["operation"].astext.is_distinct_from("timeline_library_source"),
    )
    sources = [
        _upload_rows(ctx.project.id, all_versions=True),
        outputs,
        _saved_attachment_rows(ctx.project.id, ctx.user.id),
    ]
    kinds = ("image", "video", "audio") if media_type == "all" else (media_type,)
    return _page(db, sources, kinds, query, offset, limit, editing=True)


def validate_snapshot(db, project_id, snapshot, *, user_id=None):
    """Recheck uploaded inputs at dispatch/retry without needing an index service."""
    for source in snapshot.get("reference_sources", []):
        if not (source.get("media_version_id") or source.get("attachment_id")):
            continue  # Legacy generation references keep their existing contract.
        item = resolve(db, project_id, source, user_id=user_id)
        if not any(
            r.get("blob_hash") == item["blob_hash"]
            and r.get("kind", "image") == item["kind"]
            and r.get("role") == source.get("role", "reference")
            for r in snapshot.get("references", [])
        ):
            raise Conflict(msg('generation.theVersionOfTheReferenceMaterialDoesNotMatch'))
