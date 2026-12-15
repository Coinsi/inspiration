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
    return resolve_many(db, project_id, [reference], user_id=user_id, allow_audio=allow_audio)[0]


def resolve_many(db, project_id, references, *, user_id=None, allow_audio=False):
    """Authorize by source and restore caller order, including repeated references."""
    refs = [r if isinstance(r, Reference) else Reference.model_validate(r) for r in references]
    if not refs:
        return []
    attachment_ids = {r.attachment_id for r in refs if r.attachment_id}
    version_ids = {r.media_version_id for r in refs if r.media_version_id}
    generation_ids = {r.generation_id for r in refs if r.generation_id}
    attachments, versions, generations = {}, {}, {}
    if attachment_ids and user_id:
        rows = db.execute(
            select(
                Attachment.id,
                Attachment.status,
                Attachment.blob_hash,
                Attachment.kind,
                Attachment.title,
                Attachment.thumbnail_hash,
            ).where(
                Attachment.project_id == project_id,
                Attachment.created_by == user_id,
                Attachment.id.in_(attachment_ids),
            )
        )
        attachments = {row.id: row for row in rows}
    if version_ids:
        rows = db.execute(
            select(
                MediaVersion.id,
                MediaVersion.status,
                MediaVersion.original_hash,
                MediaVersion.media_type,
                MediaVersion.poster_hash,
                LibraryMedia.name,
            )
            .join(LibraryMedia, LibraryMedia.id == MediaVersion.media_id)
            .where(
                MediaVersion.id.in_(version_ids),
                LibraryMedia.project_id == project_id,
                LibraryMedia.deleted_at.is_(None),
            )
        )
        versions = {row.id: row for row in rows}
    if generation_ids:
        rows = db.execute(
            select(
                Generation.id,
                Generation.target_type,
                Generation.target_id,
                Generation.output_blob_hash,
                Generation.output_type,
                Generation.input_refs["filename"].astext.label("filename"),
                Generation.prompt_snapshot,
                Generation.thumbnail_hash,
                GeneratedMaterialState.deleted_at,
                GeneratedMaterialState.name,
                GeneratedMaterialState.poster_hash,
            )
            .outerjoin(
                GeneratedMaterialState, GeneratedMaterialState.generation_id == Generation.id
            )
            .where(Generation.project_id == project_id, Generation.id.in_(generation_ids))
        )
        generations = {row.id: row for row in rows}
    targets = jobs.available_targets(db, project_id, generations.values())
    hashes = (
        {row.blob_hash for row in attachments.values()}
        | {row.original_hash for row in versions.values()}
        | {row.output_blob_hash for row in generations.values()}
    ) - {None}
    blobs = (
        {
            row.hash: row
            for row in db.execute(
                select(
                    Blob.hash, Blob.mime, Blob.size_bytes, Blob.duration_ms, Blob.width, Blob.height
                ).where(Blob.hash.in_(hashes))
            )
        }
        if hashes
        else {}
    )
    return [
        _resolved(ref, attachments, versions, generations, targets, blobs, allow_audio)
        for ref in refs
    ]


def _resolved(ref, attachments, versions, generations, targets, blobs, allow_audio):
    if ref.attachment_id:
        row = attachments.get(ref.attachment_id)
        if row is None:
            raise NotFound(msg('generation.theAttachmentDoesNotExistOrDoesNotBelongTo'))
        if row.status != "ready" or not row.blob_hash:
            raise Conflict(msg('generation.theAttachmentHasNotBeenUploadedYetPleaseWaitUntil'))
        blob_hash, kind = row.blob_hash, row.kind
        title, thumbnail = row.title, row.thumbnail_hash
    elif ref.media_version_id:
        version = versions.get(ref.media_version_id)
        if version is None:
            raise NotFound(msg("library.theMaterialVersionDoesNotExist"))
        if version.status != "ready" or not version.original_hash:
            raise Conflict(msg('generation.theMaterialHasNotYetBeenUploadedPleaseWait'))
        blob_hash, kind = version.original_hash, version.media_type
        title, thumbnail = version.name, version.poster_hash
    else:
        item = generations.get(ref.generation_id)
        if item is None or not item.output_blob_hash:
            raise NotFound(msg("generation.theMaterialIsNotFound"))
        if (item.target_type, item.target_id) not in targets:
            raise NotFound(msg("generation.theTargetDoesNotExist"))
        if item.deleted_at:
            raise NotFound(msg('generation.mediaMovedToTrash'))
        blob_hash, kind = item.output_blob_hash, item.output_type
        title = item.name or item.filename or item.prompt_snapshot or "项目素材"
        thumbnail = item.poster_hash or item.thumbnail_hash
    if kind not in (("image", "video", "audio") if allow_audio else ("image", "video")):
        raise CapabilityUnsupported(
            msg("generation.theCurrentInterfaceDoesNotSupportAudioReferencesAudio")
        )
    blob = blobs.get(blob_hash)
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
        "width": blob.width,
        "height": blob.height,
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
    # Legacy generation references keep their existing contract.
    sources = [
        source
        for source in snapshot.get("reference_sources", [])
        if source.get("media_version_id") or source.get("attachment_id")
    ]
    items = resolve_many(
        db,
        project_id,
        sources,
        user_id=user_id,
        allow_audio=snapshot.get("request_type") == "video",
    )
    for source, item in zip(sources, items, strict=True):
        if not any(
            r.get("blob_hash") == item["blob_hash"]
            and r.get("kind", "image") == item["kind"]
            and r.get("role") == source.get("role", "reference")
            for r in snapshot.get("references", [])
        ):
            raise Conflict(msg('generation.theVersionOfTheReferenceMaterialDoesNotMatch'))
