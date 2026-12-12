"""Resolve editable project media and pin immutable files without copying them."""

from dataclasses import dataclass

from sqlalchemy import select

from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.models.generation import Generation, GenerationJob
from app.models.library import LibraryMedia, MediaVersion
from app.models.storage import Blob
from app.modules.attachments import service as attachments
from app.modules.generation import references
from app.modules.library import service as library
from app.modules.timeline import service


def attach(db, ctx, timeline_id, version_id):
    return attach_source(db, ctx, timeline_id, "media_version", version_id)


def attach_source(db, ctx, timeline_id, source_type, source_id):
    if source_type not in ("generation", "attachment"):
        return attach_versions(db, ctx, timeline_id, {source_id: None})[source_id]
    service._get_timeline(db, ctx.project.id, timeline_id)
    if source_type == "generation":
        source = references.resolve(
            db, ctx.project.id, {"generation_id": source_id}, allow_audio=True
        )
        blob = db.get(Blob, source["blob_hash"])
        return {
            "id": str(source_id),
            "name": source["title"],
            "media_type": source["kind"],
            "duration_ms": _duration(blob, source["kind"], None),
        }
    if source_type == "attachment":
        item = attachments.get(db, ctx, source_id, lock=True)
        if not item.saved_at or item.hidden_at:
            raise NotFound(msg('timeline.thisAttachmentIsNotSavedInTheMaterialLibrary'))
        if item.status != "ready" or not item.blob_hash:
            raise Conflict(msg('timeline.pleaseWaitForTheAttachmentToBeUploadedBeforeProceeding'))
        refs = {
            "operation": "timeline_attachment_source",
            "attachment_id": str(item.id),
            "filename": item.title,
        }
        pin = _Pin(
            item.kind, item.blob_hash, item.thumbnail_hash,
            _duration(db.get(Blob, item.blob_hash), item.kind, item.duration_ms), refs,
        )
        return _pins(
            db, ctx, timeline_id, {item.id: pin}, Generation.input_refs["attachment_id"].astext,
        )[item.id]


@dataclass(frozen=True)
class _Pin:
    kind: str
    digest: str
    poster: str | None
    duration: int | None
    refs: dict


def attach_versions(db, ctx, timeline_id, expected):
    """Pin a set of library version IDs to one timeline with optional expected hashes."""
    service._get_timeline(db, ctx.project.id, timeline_id)
    if not expected:
        return {}
    locked = library.lock_version_roots(db, ctx.project.id, expected.keys())
    versions = db.execute(
        select(
            MediaVersion.id, MediaVersion.media_id, MediaVersion.media_type,
            MediaVersion.ordinal, MediaVersion.status, MediaVersion.original_hash,
            MediaVersion.poster_hash, MediaVersion.duration_ms, LibraryMedia.name, Blob,
        )
        .join(LibraryMedia, LibraryMedia.id == MediaVersion.media_id)
        .outerjoin(Blob, Blob.hash == MediaVersion.original_hash)
        .where(MediaVersion.id.in_(expected.keys()), MediaVersion.media_id.in_(locked))
        .order_by(MediaVersion.id)
        .execution_options(populate_existing=True)
    ).all()
    if len(versions) != len(expected):
        raise NotFound(msg("library.theMaterialVersionDoesNotExist"))
    pins = {}
    for version in versions:
        if version.status != "ready" or not version.original_hash:
            raise Conflict(msg("timeline.waitForTheAssetToFinishProcessingBeforeAdding"))
        digest = expected[version.id]
        if digest is not None and digest != version.original_hash:
            raise Conflict(msg("harness.theConnectionOfEditingMaterialsDoesNotMatchThe"))
        refs = {
            "operation": "timeline_library_source",
            "filename": version.name,
            "library_origin": {
                "media_id": str(version.media_id),
                "version_id": str(version.id),
                "media_type": version.media_type,
                "ordinal": version.ordinal,
                "name": version.name,
                "start_ms": 0,
                "end_ms": version.duration_ms,
            },
        }
        pins[version.id] = _Pin(
            version.media_type, version.original_hash, version.poster_hash,
            _duration(version.Blob, version.media_type, version.duration_ms), refs,
        )
    return _pins(
        db, ctx, timeline_id, pins, Generation.input_refs["library_origin"]["version_id"].astext,
    )


def _duration(blob, kind, known):
    if not blob or not blob.mime.startswith(kind + "/"):
        raise Conflict(msg('timeline.theOriginalMaterialFileIsUnavailablePleaseCheckAnd'))
    if kind == "image":
        return None
    if not blob.duration_ms:
        if not known:
            from app.modules.library.media_ingest import probe_media
            from app.storage import cas

            try:
                with cas.local_file(blob) as path:
                    known = probe_media(path, kind)["duration_ms"]
            except (ValueError, OSError) as exc:
                raise CapabilityUnsupported(
                    msg("timeline.theDurationOfThisMaterialIsUnreadablePleaseCheckThe")
                ) from exc
        blob.duration_ms = known
    return known or blob.duration_ms


def _pins(db, ctx, timeline_id, pins, identity):
    # The source roots are locked by the caller. Existing local generations
    # are immutable handles. Verify each one before reusing it for another cut.
    operation = next(iter(pins.values())).refs["operation"]
    existing = {
        row.source_id: row for row in db.execute(
            select(
                Generation.id, identity.label("source_id"),
                Generation.output_blob_hash, Generation.output_type,
            ).where(
                Generation.project_id == ctx.project.id,
                Generation.target_type == "timeline", Generation.target_id == timeline_id,
                Generation.input_refs["operation"].astext == operation,
                identity.in_([str(k) for k in pins]),
            )
        )
    }
    result, jobs = {}, {}
    for key, pin in pins.items():
        if prior := existing.get(str(key)):
            if prior.output_blob_hash != pin.digest or prior.output_type != pin.kind:
                raise Conflict(msg("harness.theConnectionOfEditingMaterialsDoesNotMatchThe"))
            result[key] = prior
            continue
        jobs[key] = GenerationJob(
            project_id=ctx.project.id,
            target_type="timeline",
            target_id=timeline_id,
            provider="local",
            request_type=pin.kind,
            status="succeeded",
            estimated_cost=0,
            actual_cost=0,
            created_by=ctx.user.id,
            input_snapshot=pin.refs,
        )
    if jobs:
        db.add_all(jobs.values())
        db.flush()
        for key, job in jobs.items():
            pin = pins[key]
            result[key] = Generation(
                project_id=ctx.project.id,
                job_id=job.id,
                target_type="timeline",
                target_id=timeline_id,
                provider="local",
                output_type=pin.kind,
                output_blob_hash=pin.digest,
                thumbnail_hash=pin.poster,
                cost_points=0,
                input_refs=pin.refs,
            )
            db.add(result[key])
        db.flush()
    return {
        key: {
            "id": str(result[key].id),
            "name": pin.refs["filename"],
            "media_type": pin.kind,
            "duration_ms": pin.duration,
        }
        for key, pin in pins.items()
    }
