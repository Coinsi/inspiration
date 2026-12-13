"""Resumable uploads and version-pinned references. All mutations lock the media root."""

import hashlib
import os
import uuid
from datetime import UTC, datetime
from pathlib import Path

from sqlalchemy import String, and_, any_, cast, func, or_, select, union_all
from sqlalchemy.dialects.postgresql import ARRAY, UUID
from sqlalchemy.orm import defer, load_only

from app.core import audit
from app.core.config import settings
from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.models.library import LibraryMedia, MediaReuse, MediaUsage, MediaVersion
from app.models.media_index import MediaIndex
from app.models.shot import Shot

CHUNK_SIZE = 8 * 1024 * 1024
ACTIVE = ("uploading", "queued", "processing")


def staging_path(version_id):
    # Only a parsed server UUID is used as a path segment, never an uploaded filename.
    base = Path(settings.library_staging_dir).resolve()
    base.mkdir(parents=True, exist_ok=True)
    return base / f"{uuid.UUID(str(version_id))}.upload"


def media(db, project_id, media_id, *, lock=False, include_deleted=False):
    stmt = select(LibraryMedia).where(
        LibraryMedia.id == media_id, LibraryMedia.project_id == project_id
    )
    item = db.scalar(
        stmt.with_for_update().execution_options(populate_existing=True) if lock else stmt
    )
    if not item or (item.deleted_at and not include_deleted):
        raise NotFound(msg('library.theMaterialIsNotFound'))
    return item


def version(db, project_id, version_id, *, lock=False):
    v = db.get(MediaVersion, version_id)
    if not v:
        raise NotFound(msg('library.theMaterialVersionDoesNotExist'))
    item = media(db, project_id, v.media_id, lock=lock)
    if lock:
        db.refresh(v)
    return item, v


def lock_version_roots(db, project_id, version_ids):
    """Lock media before reading version metadata, in the same order for all editors.

    A concurrent trash, upload or processing transaction may have committed during
    the lock wait. The caller reads fresh versions in a new statement and scopes
    them to these roots.
    """
    return set(db.scalars(
        select(LibraryMedia.id)
        .join(MediaVersion, MediaVersion.media_id == LibraryMedia.id)
        .where(
            LibraryMedia.project_id == project_id, LibraryMedia.deleted_at.is_(None),
            MediaVersion.id.in_(version_ids),
        )
        .order_by(LibraryMedia.id, MediaVersion.id)
        .with_for_update(of=LibraryMedia)
    ))


def version_out(v):
    fields = (
        "id",
        "media_id",
        "ordinal",
        "filename",
        "media_type",
        "has_audio",
        "size_bytes",
        "uploaded_bytes",
        "fingerprint",
        "status",
        "error",
        "original_hash",
        "proxy_hash",
        "poster_hash",
        "duration_ms",
        "width",
        "height",
        "created_at",
    )
    return {**{key: getattr(v, key) for key in fields}, "chunk_size": CHUNK_SIZE}


def pending_uploads(db, project_id):
    rows = db.execute(
        select(MediaVersion, LibraryMedia.name)
        .options(defer(MediaVersion.chunk_hashes))
        .join(LibraryMedia, LibraryMedia.id == MediaVersion.media_id)
        .where(
            LibraryMedia.project_id == project_id,
            LibraryMedia.deleted_at.is_(None),
            MediaVersion.status == "uploading",
        )
        .order_by(MediaVersion.created_at.desc(), MediaVersion.id)
    )
    # Independent of catalog filters and selected/current versions.
    return [{**version_out(v), "name": name} for v, name in rows]


def list_media(db, project_id, deleted=False):
    items = list(
        db.scalars(
            select(LibraryMedia)
            .where(
                LibraryMedia.project_id == project_id,
                LibraryMedia.deleted_at.is_not(None)
                if deleted
                else LibraryMedia.deleted_at.is_(None),
            )
            .order_by(LibraryMedia.created_at.desc(), LibraryMedia.id)
        )
    )
    return media_entries(db, project_id, items)


def catalog(
    db,
    project_id,
    deleted=False,
    query="",
    offset=0,
    limit=24,
    sort="recent",
    folder_id=None,
    root_only=False,
    media_type=None,
    *,
    compact=False,
):
    from app.modules.library import folders

    folders.get(db, project_id, folder_id)
    conditions = [
        LibraryMedia.project_id == project_id,
        LibraryMedia.deleted_at.is_not(None) if deleted else LibraryMedia.deleted_at.is_(None),
    ]
    if query.strip():
        conditions.append(
            or_(
                LibraryMedia.name.icontains(query.strip(), autoescape=True),
                LibraryMedia.description.icontains(query.strip(), autoescape=True),
                cast(LibraryMedia.tags, String).icontains(query.strip(), autoescape=True),
            )
        )
    if folder_id is not None or root_only:
        conditions.append(LibraryMedia.folder_id == folder_id)
    if media_type:
        conditions.append(
            select(MediaVersion.id)
            .where(
                MediaVersion.media_id == LibraryMedia.id,
                MediaVersion.media_type == media_type,
            )
            .exists()
        )
    order = {
        "recent": LibraryMedia.created_at.desc(),
        "oldest": LibraryMedia.created_at.asc(),
        "name": LibraryMedia.name.asc(),
    }[sort]
    if compact:
        from app.modules.library import cards

        return cards.page(db, conditions, order, offset, limit)
    total = db.scalar(select(func.count()).select_from(LibraryMedia).where(*conditions))
    items = list(
        db.scalars(
            select(LibraryMedia)
            .where(*conditions)
            .order_by(order, LibraryMedia.id)
            .offset(offset)
            .limit(limit)
        )
    )
    return {
        "items": media_entries(db, project_id, items),
        "total": total,
        "offset": offset,
        "limit": limit,
    }


def version_catalog(
    db, project_id, query="", offset=0, limit=24, media_type=None, *, for_transcription=False
):
    """Bound the actual selectable versions, including media with many revisions."""
    conditions = [
        LibraryMedia.project_id == project_id,
        LibraryMedia.deleted_at.is_(None),
        MediaVersion.status == "ready",
    ]
    if query.strip():
        conditions.append(
            or_(
                LibraryMedia.name.icontains(query.strip(), autoescape=True),
                LibraryMedia.description.icontains(query.strip(), autoescape=True),
                cast(LibraryMedia.tags, String).icontains(query.strip(), autoescape=True),
            )
        )
    if media_type:
        conditions.append(MediaVersion.media_type == media_type)
    if for_transcription:
        # Preserve old video uploads whose audio track has never been probed.
        conditions.extend((
            MediaVersion.duration_ms > 0,
            or_(
                MediaVersion.media_type == "audio",
                and_(MediaVersion.media_type == "video", MediaVersion.has_audio.is_not(False)),
            ),
        ))
    total = db.scalar(
        select(func.count()).select_from(MediaVersion).join(LibraryMedia).where(*conditions)
    )
    rows = db.execute(
        select(MediaVersion, LibraryMedia.name)
        .options(defer(MediaVersion.chunk_hashes))
        .join(LibraryMedia)
        .where(*conditions)
        .order_by(LibraryMedia.created_at.desc(), LibraryMedia.id, MediaVersion.ordinal.desc())
        .offset(offset)
        .limit(limit)
    ).all()
    return {
        "items": [{**version_out(v), "name": name} for v, name in rows],
        "total": total,
        "offset": offset,
        "limit": limit,
    }


def media_entries(db, project_id, items):
    if not items:
        return []
    # Legacy unpaged callers can include more versions than PostgreSQL can accept
    # as bind parameters. Reuse the same media filter and never ship all version IDs back.
    ids = cast([item.id for item in items], ARRAY(UUID))
    in_page = MediaVersion.media_id == any_(ids)
    counts = (
        select(MediaUsage.version_id, func.count().label("uses"))
        .join(MediaVersion, MediaVersion.id == MediaUsage.version_id)
        .where(in_page)
        .group_by(MediaUsage.version_id)
        .subquery()
    )
    rows = db.execute(
        select(
            MediaVersion, counts.c.uses,
            MediaReuse.source_version_id, MediaReuse.source_name, MediaReuse.source_ordinal,
        )
        .options(defer(MediaVersion.chunk_hashes))
        .join(LibraryMedia, LibraryMedia.id == MediaVersion.media_id)
        .outerjoin(counts, counts.c.version_id == MediaVersion.id)
        .outerjoin(
            MediaReuse,
            and_(
                MediaReuse.target_version_id == MediaVersion.id,
                MediaReuse.target_project_id == project_id,
            ),
        )
        .where(LibraryMedia.project_id == project_id, in_page)
        .order_by(MediaVersion.ordinal.desc())
    )
    grouped = {}
    usage_counts = {}
    for v, uses, source_id, name, ordinal in rows:
        origin = {"version_id": source_id, "name": name, "ordinal": ordinal} if source_id else None
        grouped.setdefault(v.media_id, []).append({**version_out(v), "reuse_origin": origin})
        usage_counts[v.media_id] = usage_counts.get(v.media_id, 0) + (uses or 0)
    return [
        {
            "id": i.id,
            "name": i.name,
            "description": i.description,
            "tags": i.tags,
            "metadata_revision": i.metadata_revision,
            "folder_id": i.folder_id,
            "deleted_at": i.deleted_at,
            "versions": grouped.get(i.id, []),
            "usage_count": usage_counts.get(i.id, 0),
        }
        for i in items
    ]


def validate_upload(data):
    from app.modules.library import media_types

    if data.size_bytes > settings.library_max_upload_bytes:
        raise CapabilityUnsupported(
            msg(
                "library.individualMaterialsCanBeUpToValueGb",
                value=settings.library_max_upload_bytes // (1024**3),
            )
        )
    media_type = media_types.for_filename(data.filename)
    if media_type == "image" and data.size_bytes > media_types.MAX_IMAGE_BYTES:
        raise CapabilityUnsupported(msg('library.singleImageCanBeUpTo64Mb'))
    return media_type


def queue_verified_original(db, ctx, data, *, media_id, name, original_hash):
    """Reference an authorized immutable original. No client upload or staging copy."""
    from app.modules.library import upload_budget

    media_type = validate_upload(data)
    upload_budget.reserve(db, data.size_bytes)
    item = LibraryMedia(id=media_id, project_id=ctx.project.id, name=name)
    db.add(item)
    db.flush()
    version = MediaVersion(
        media_id=item.id, ordinal=1, filename=data.filename, media_type=media_type,
        fingerprint=data.fingerprint, size_bytes=data.size_bytes,
        original_hash=original_hash, uploaded_bytes=data.size_bytes, status="queued",
    )
    db.add(version)
    db.flush()
    audit.record(
        db, action="library.import.original", user_id=ctx.user.id,
        project_id=ctx.project.id, target_id=item.id,
        detail={"version_id": str(version.id), "size_bytes": version.size_bytes},
    )
    return version


def begin_upload(db, ctx, data):
    from app.modules.library import folders, media_types, upload_budget

    media_type = validate_upload(data)
    ordinal = 1
    if data.media_id:
        item = media(db, ctx.project.id, data.media_id, lock=True)
        same_media = MediaVersion.media_id == item.id
        original_type, last, active = db.execute(
            select(
                select(MediaVersion.media_type)
                .where(same_media)
                .order_by(MediaVersion.ordinal)
                .limit(1)
                .scalar_subquery(),
                select(func.max(MediaVersion.ordinal)).where(same_media).scalar_subquery(),
                select(MediaVersion.id).where(same_media, MediaVersion.status.in_(ACTIVE)).exists(),
            )
        ).one()
        ordinal = (last or 0) + 1
        if original_type and original_type != media_type:
            raise Conflict(msg('library.theNewVersionMustBeOfTheSameTypeAs'))
        if active:
            raise Conflict(msg('library.thisMaterialHasAlreadyBeenUploadedOrProcessedPlease'))
    else:
        if data.folder_id:
            folders.lock_project(db, ctx.project.id)
            folders.get(db, ctx.project.id, data.folder_id)
        item = LibraryMedia(
            project_id=ctx.project.id,
            name=media_types.display_name(data.filename),
            folder_id=data.folder_id,
        )
        db.add(item)
        db.flush()
    upload_budget.reserve(db, data.size_bytes)
    v = MediaVersion(
        media_id=item.id,
        ordinal=ordinal,
        filename=data.filename,
        media_type=media_type,
        size_bytes=data.size_bytes,
        fingerprint=data.fingerprint,
    )
    db.add(v)
    db.flush()
    audit.record(
        db,
        action="library.upload.begin",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_id=item.id,
        detail={"version_id": str(v.id), "size_bytes": v.size_bytes},
    )
    return version_out(v)


def append_chunk(db, ctx, version_id, offset, upload):
    _, v = version(db, ctx.project.id, version_id, lock=True)
    if v.status != "uploading":
        raise Conflict(msg('library.theUploadHasEndedOrBeenCancelled'))
    if offset != v.uploaded_bytes:
        raise Conflict(
            msg("library.uploadLocationHasChangedPleaseSynchronizeTheProgressBefore"),
            {"uploaded_bytes": v.uploaded_bytes},
        )
    data = upload.file.read(CHUNK_SIZE + 1)
    if len(data) != min(CHUNK_SIZE, v.size_bytes - offset) or not data:
        raise CapabilityUnsupported(msg('library.invalidBlockSizeOrUploadRange'))
    path = staging_path(v.id)
    if offset and (not path.exists() or path.stat().st_size < offset):
        raise Conflict(msg('library.theFileStoredOnTheServerIsMissingPlease'))
    from app.modules.library import upload_budget

    upload_budget.check_space(len(data))
    with path.open("r+b" if path.exists() else "w+b") as stream:
        # Discard uncommitted tail after a failed DB transaction; the DB offset is authoritative.
        stream.truncate(offset)
        stream.seek(offset)
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    v.uploaded_bytes += len(data)
    v.chunk_hashes = [*v.chunk_hashes, hashlib.sha256(data).hexdigest()]
    db.flush()
    return version_out(v)


def complete_upload(db, ctx, version_id):
    _, v = version(db, ctx.project.id, version_id, lock=True)
    if v.status in ("queued", "processing", "ready"):
        return version_out(v)
    if v.status != "uploading" or v.uploaded_bytes != v.size_bytes:
        raise Conflict(msg('library.theMaterialsHaveNotYetBeenUploaded'))
    path = staging_path(v.id)
    if not path.exists() or path.stat().st_size != v.size_bytes:
        raise Conflict(msg('library.theUploadedFileIsIncompletePleaseUploadItAgain'))
    v.status, v.error = "queued", None
    db.flush()
    return version_out(v)


def retry(db, ctx, version_id):
    _, v = version(db, ctx.project.id, version_id, lock=True)
    if v.status != "failed":
        raise Conflict(msg('library.failedTasksCanBeRetried'))
    if not v.original_hash and not staging_path(v.id).is_file():
        raise Conflict(msg('library.sourceFileIsUnavailablePleaseReUpload'))
    v.status, v.error = "queued", None
    audit.record(db, action="library.retry", user_id=ctx.user.id,
                 project_id=ctx.project.id, target_id=v.id)
    db.flush()
    return version_out(v)


def cancel_upload(db, ctx, version_id):
    _, v = version(db, ctx.project.id, version_id, lock=True)
    if v.status not in ("uploading", "failed", "canceled"):
        raise Conflict(msg('library.theMaterialsBeingProcessedCannotBeCanceledPleaseWait'))
    v.status = "canceled"
    db.commit()
    staging_path(v.id).unlink(missing_ok=True)


def usage_out(u, v, item, shot):
    return {
        "id": u.id,
        "version_id": v.id,
        "media_id": item.id,
        "name": item.name,
        "ordinal": v.ordinal,
        "media_type": v.media_type,
        "poster_hash": v.poster_hash,
        "duration_ms": v.duration_ms,
        "shot_id": u.shot_id,
        "shot_title": shot.title or shot.code,
        "shot_deleted": shot.deleted_at is not None,
        "start_ms": u.start_ms,
        "end_ms": u.end_ms,
        "purpose": u.purpose,
        "note": u.note,
        "proxy_hash": v.proxy_hash,
        "original_hash": v.original_hash,
    }


def usages(db, project_id, media_id=None, shot_id=None):
    query = (
        select(MediaUsage, MediaVersion, LibraryMedia, Shot)
        .join(MediaVersion, MediaVersion.id == MediaUsage.version_id)
        .join(LibraryMedia, LibraryMedia.id == MediaVersion.media_id)
        .join(Shot, Shot.id == MediaUsage.shot_id)
        .where(LibraryMedia.project_id == project_id, Shot.project_id == project_id)
        .options(
            load_only(
                MediaVersion.ordinal, MediaVersion.media_type, MediaVersion.poster_hash,
                MediaVersion.duration_ms, MediaVersion.proxy_hash, MediaVersion.original_hash,
            ),
            load_only(LibraryMedia.name),
            load_only(Shot.title, Shot.code, Shot.deleted_at),
        )
    )
    if media_id:
        query = query.where(LibraryMedia.id == media_id)
    if shot_id:
        query = query.where(MediaUsage.shot_id == shot_id)
    rows = db.execute(query.order_by(MediaUsage.created_at, MediaUsage.id))
    return [usage_out(*row) for row in rows]


def create_usage(db, ctx, data):
    item, v = version(db, ctx.project.id, data.version_id, lock=True)
    # Same root lock as trash/new-version operations. A version never follows latest implicitly.
    shot = db.scalar(select(Shot).where(Shot.id == data.shot_id).with_for_update())
    if not shot or shot.project_id != ctx.project.id or shot.deleted_at:
        raise NotFound(msg('library.theTargetShotDoesNotExist'))
    if v.status != "ready":
        raise Conflict(msg('library.waitForAssetProcessingToFinish'))
    if v.media_type == "image":
        if data.start_ms is not None or data.end_ms is not None:
            raise CapabilityUnsupported(msg('library.theImageIsCitedAsAFullPictureAnd'))
    elif (
        not v.duration_ms
        or data.start_ms is None
        or data.end_ms is None
        or data.end_ms - data.start_ms < 100
        or data.end_ms > v.duration_ms
    ):
        raise CapabilityUnsupported(msg('library.pleaseSpecifyAClipOfAtLeast01'))
    existing = db.scalar(
        select(MediaUsage).where(
            MediaUsage.version_id == v.id,
            MediaUsage.shot_id == shot.id,
            MediaUsage.start_ms == data.start_ms,
            MediaUsage.end_ms == data.end_ms,
            MediaUsage.purpose == data.purpose,
        )
    )
    if existing:
        return usage_out(existing, v, item, shot)
    u = MediaUsage(**data.model_dump())
    db.add(u)
    db.flush()
    audit.record(
        db,
        action="library.reference.create",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_id=item.id,
        detail={"usage_id": str(u.id), **data.model_dump(mode="json")},
    )
    return usage_out(u, v, item, shot)


def remove_usage(db, ctx, usage_id):
    u = db.get(MediaUsage, usage_id)
    if not u:
        raise NotFound(msg('library.thisReferenceDoesNotExist'))
    item, _ = version(db, ctx.project.id, u.version_id, lock=True)
    db.delete(u)
    audit.record(
        db,
        action="library.reference.remove",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_id=item.id,
        detail={"usage_id": str(usage_id)},
    )


def _active_versions(project_id, media_id):
    from app.models.generation import GenerationJob
    from app.models.media_processing import MediaProcessingRun
    from app.models.transcription import TranscriptionRun

    return union_all(
        select(MediaVersion.id).where(
            MediaVersion.media_id == media_id, MediaVersion.status.in_(ACTIVE)
        ),
        *(
            select(model.id)
            .join(MediaVersion)
            .where(MediaVersion.media_id == media_id, model.status.in_(statuses))
            for model, statuses in (
                (MediaProcessingRun, ("queued", "processing", "waiting")),
                (MediaIndex, ("queued", "processing")),
                (TranscriptionRun, ("queued", "processing")),
            )
        ),
        select(GenerationJob.id).where(
            GenerationJob.project_id == project_id,
            GenerationJob.status.in_(("pending", "submitted", "running")),
            GenerationJob.input_snapshot["library_origin"]["media_id"].astext == str(media_id),
        ),
    )


def _impact_counts(db, project_id, media_id, *, include_refs=False):
    from app.models.engineering import EngineeringResource
    from app.models.evidence import IdentityEvidence
    from app.modules.library.reuse import retained_count_query

    checks = {
        "evidence_count": (
            select(func.count())
            .select_from(IdentityEvidence)
            .join(MediaVersion)
            .where(
                MediaVersion.media_id == media_id,
                IdentityEvidence.project_id == project_id,
                IdentityEvidence.status.in_(["proposed", "confirmed"]),
            )
        ),
        "shared_count": retained_count_query(media_id),
        "engineering_count": (
            select(func.count()).select_from(EngineeringResource)
            .join(MediaVersion, MediaVersion.id == EngineeringResource.media_version_id)
            .where(MediaVersion.media_id == media_id)
        ),
    }
    # A delete guard needs only counts. Avoid serializing all referenced shots
    # and active jobs while holding the media lock.
    if include_refs:
        checks["reference_count"] = (
            select(func.count()).select_from(MediaUsage)
            .join(MediaVersion)
            .where(MediaVersion.media_id == media_id)
        )
        checks["active_count"] = select(func.count()).select_from(
            _active_versions(project_id, media_id).subquery()
        )
    stmt = select(*(query.scalar_subquery().label(key) for key, query in checks.items()))
    return dict(db.execute(stmt).mappings().one())


def impact(db, project_id, media_id):
    counts = _impact_counts(db, project_id, media_id)
    refs = usages(db, project_id, media_id=media_id)
    active = list(db.scalars(_active_versions(project_id, media_id)))
    return {
        "references": refs,
        "active_versions": active,
        **counts,
        "can_trash": not refs and not active and not any(counts.values()),
        "physical_delete": False,
    }


def trash(db, ctx, media_id, restore=False):
    item = media(db, ctx.project.id, media_id, lock=True, include_deleted=True)
    # A retry after commit must not conflict with its own in-flight cleanup,
    # or queue a second cleanup once the first has finished.
    if (item.deleted_at is None) == restore:
        return {"restored": restore, "physical_delete": False}
    if not restore:
        counts = _impact_counts(db, ctx.project.id, media_id, include_refs=True)
        if any(counts.values()):
            raise Conflict(msg('library.thisAssetIsStillUsedByAProjectShot'), counts)
    item.deleted_at = None if restore else datetime.now(UTC)
    if not restore:
        from app.modules.library.processing import enqueue_cleanup

        enqueue_cleanup(db, ctx, media_id)
    audit.record(
        db,
        action="library.restore" if restore else "library.trash",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_id=item.id,
    )
    return {"restored": restore, "physical_delete": False}
