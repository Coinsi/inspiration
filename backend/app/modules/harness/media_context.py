"""Bounded, project-scoped media inspection; no arbitrary URLs and no paid calls.

Decoded bytes are returned as ephemeral model content parts, not persisted in
conversation history. The returned coverage describes what was supplied; it does
not claim that a model has understood or approved the material.
"""

import base64
import copy
import io
import tempfile
from pathlib import Path

from PIL import Image, ImageOps
from sqlalchemy import select

from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.models.media_index import MediaAnnotation
from app.models.storage import Blob
from app.modules.generation import media_engine, video_tools
from app.modules.harness.context import ContextReference, revalidate_context
from app.storage import cas

MAX_SOURCE_BYTES = 256 * 1024 * 1024
MAX_CONTENT_BYTES = 8 * 1024 * 1024
MAX_FRAMES = 4
MAX_AUDIO_MS = 15000


def _sources(db, ctx, refs):
    """Read only the pinned records and their blobs, scoped before materialization."""
    from app.models.attachment import Attachment
    from app.models.generation import Generation
    from app.models.library import LibraryMedia, MediaVersion
    from app.models.material import GeneratedMaterialState
    from app.modules.generation.jobs import available_targets

    ids = {}
    for ref in refs:
        ids.setdefault(ref.kind, set()).add(ref.id)
    sources = {}
    if versions := ids.get("media_version"):
        query = (
            select(MediaVersion, LibraryMedia.name, Blob)
            .join(LibraryMedia, MediaVersion.media_id == LibraryMedia.id)
            .outerjoin(Blob, Blob.hash == MediaVersion.original_hash)
            .where(
                MediaVersion.id.in_(versions),
                LibraryMedia.project_id == ctx.project.id,
                LibraryMedia.deleted_at.is_(None),
            )
        )
        for row, name, blob in db.execute(query.execution_options(populate_existing=True)):
            sources["media_version", row.id] = row, name, blob
    if generations := ids.get("generation"):
        query = (
            select(
                Generation.id,
                Generation.job_id,
                Generation.target_type,
                Generation.target_id,
                Generation.output_type,
                GeneratedMaterialState.deleted_at.label("trashed_at"),
                Blob,
            )
            .outerjoin(Blob, Blob.hash == Generation.output_blob_hash)
            .outerjoin(
                GeneratedMaterialState, GeneratedMaterialState.generation_id == Generation.id
            )
            .where(
                Generation.id.in_(generations),
                Generation.project_id == ctx.project.id,
                Generation.output_blob_hash.is_not(None),
            )
        )
        rows = db.execute(query.execution_options(populate_existing=True)).all()
        targets = available_targets(db, ctx.project.id, rows)
        for row in rows:
            sources["generation", row.id] = (
                row,
                (row.target_type, row.target_id) in targets,
                row.Blob,
            )
    if attachments := ids.get("attachment"):
        query = (
            select(
                Attachment.id,
                Attachment.title,
                Attachment.kind,
                Attachment.status,
                Attachment.duration_ms,
                Attachment.width,
                Attachment.height,
                Attachment.has_audio,
                Attachment.blob_hash,
                Blob,
            )
            .outerjoin(Blob, Blob.hash == Attachment.blob_hash)
            .where(
                Attachment.id.in_(attachments),
                Attachment.project_id == ctx.project.id,
                Attachment.created_by == ctx.user.id,
            )
        )
        for row in db.execute(query.execution_options(populate_existing=True)):
            sources["attachment", row.id] = row, row.title, row.Blob
    return sources


def _resolve(db, ctx, reference, *, sources=None):
    ref = (
        reference
        if isinstance(reference, ContextReference)
        else ContextReference.model_validate(reference)
    )
    if sources is None:
        sources = _sources(db, ctx, [ref])
    source = sources.get((ref.kind, ref.id))
    version_id = None
    if ref.kind == "media_version":
        if not source:
            raise NotFound(msg("library.theMaterialVersionDoesNotExist"))
        row, name, blob = source
        if row.status != "ready" or not row.original_hash:
            raise Conflict(msg('harness.theMaterialIsStillBeingProcessedOrNoReadable'))
        typ, version_id = row.media_type, row.id
        meta = {
            "duration_ms": row.duration_ms,
            "width": row.width,
            "height": row.height,
            "has_audio": row.has_audio,
            "ordinal": row.ordinal,
        }
    elif ref.kind == "generation":
        if not source:
            raise NotFound(msg("generation.theMaterialIsNotFound"))
        row, valid, blob = source
        if not valid:
            raise NotFound(msg("generation.theTargetDoesNotExist"))
        if row.trashed_at is not None:
            raise Conflict(msg("generation.restoreThisAssetFromTheTrashFirst"))
        name, typ = "生成结果", getattr(row.output_type, "value", row.output_type)
        meta = {}
    elif ref.kind == "attachment":
        if not source:
            raise NotFound(msg("attachments.theAttachmentDoesNotExistOrIsNotAccessible"))
        row, name, blob = source
        if row.status != "ready" or not row.blob_hash:
            raise Conflict(msg("attachments.waitForTheAttachmentToFinishUploadingBeforeSending"))
        typ = row.kind
        if blob is None or not blob.mime.startswith(f"{typ}/"):
            raise Conflict(msg("attachments.theAttachmentOriginalFileIsUnavailablePleaseUploadIt"))
        meta = {key: getattr(row, key) for key in ("duration_ms", "width", "height", "has_audio")}
    else:
        raise CapabilityUnsupported(
            msg("harness.mediaInspectionOnlyAcceptsFixedMaterialVersionsDialogueAttachmentsOr")
        )
    if blob is None:
        raise NotFound(msg('harness.theMaterialFileDoesNotExist'))
    if ref.expected_blob_hash and ref.expected_blob_hash != blob.hash:
        raise Conflict(msg('harness.theMaterialContentDoesNotMatchTheFixedReferenceAnd'))
    if typ not in ("image", "audio", "video") or not blob.mime.startswith(typ + "/"):
        raise CapabilityUnsupported(msg('harness.theMaterialTypeAndFileFormatDoNotMatch'))
    if typ == "image" and ref.start_ms is not None:
        raise CapabilityUnsupported(msg('harness.theStaticImageDoesNotHaveATimeRange'))
    if typ == "audio" and ref.region is not None:
        raise CapabilityUnsupported(msg('harness.theAudioDoesNotHaveASelectedArea'))
    for key in ("duration_ms", "width", "height"):
        if meta.get(key) is None:
            meta[key] = getattr(blob, key, None)
    if (
        ref.end_ms is not None
        and meta.get("duration_ms") is not None
        and ref.end_ms > meta["duration_ms"]
    ):
        raise CapabilityUnsupported(
            msg("harness.theSelectedDurationExceedsTheSourceMaterialSLength")
        )
    return (
        ref,
        blob,
        {
            "reference": {**ref.model_dump(mode="json"), "expected_blob_hash": blob.hash},
            "name": name,
            "media_type": typ,
            "mime": blob.mime,
            "size_bytes": blob.size_bytes,
            "metadata": meta,
            "observation": "metadata_only",
            "content_parts": [],
            "coverage": {"frames_ms": [], "audio_ranges": [], "transcript_ranges": []},
            "unobserved": ["visual_content", "audio_content", "creative_quality"],
        },
        version_id,
    )


def describe_media(db, ctx, reference):
    ctx = revalidate_context(db, ctx)
    return _resolve(db, ctx, reference)[2]


def _image_part(data, region=None, *, edge=1536):
    if len(data) > MAX_SOURCE_BYTES:
        raise CapabilityUnsupported(msg('harness.imageFileExceedsTheMaximumReadLimit'))
    try:
        with Image.open(io.BytesIO(data)) as source:
            if source.width * source.height > 40_000_000:
                raise CapabilityUnsupported(msg('harness.theImageHasMoreThan40MillionPixels'))
            source.load()
            im = ImageOps.exif_transpose(source).convert("RGB")
            if region:
                x, y, w, h = region.x, region.y, region.width, region.height
                left, top = round(x * im.width), round(y * im.height)
                right, bottom = round((x + w) * im.width), round((y + h) * im.height)
                if right <= left or bottom <= top:
                    raise CapabilityUnsupported(msg('harness.theSelectedAreaIsLessThanOnePixel'))
                im = im.crop((left, top, right, bottom))
            im.thumbnail((edge, edge))
            out = io.BytesIO()
            im.save(out, "JPEG", quality=88)
            return {
                "type": "image_url",
                "image_url": {
                    "url": "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode(),
                    "detail": "high",
                },
            }, {"width": im.width, "height": im.height}
    except (OSError, SyntaxError, Image.DecompressionBombError) as exc:
        raise CapabilityUnsupported(msg('harness.theImageCannotBeDecoded')) from exc


def _transcript(db, version_id, start, end):
    if version_id is None:
        return [], False
    rows = list(
        db.scalars(
            select(MediaAnnotation)
            .where(
                MediaAnnotation.version_id == version_id,
                MediaAnnotation.kind == "speech",
                MediaAnnotation.end_ms > start,
                MediaAnnotation.start_ms < end,
            )
            .order_by(MediaAnnotation.start_ms, MediaAnnotation.id)
            .limit(201)
        )
    )
    result, chars = [], 0
    for row in rows[:200]:
        if chars + len(row.text) > 16000:
            return result, True
        # Do not clip transcript timestamps: text has not been word-aligned here.
        result.append(
            {
                "id": str(row.id),
                "start_ms": row.start_ms,
                "end_ms": row.end_ms,
                "text": row.text,
                "source": copy.deepcopy(row.source or {}),
                "trust": "quoted_transcript",
                "word_alignment_verified": False,
            }
        )
        chars += len(row.text)
    return result, len(rows) > 200


def inspect_media(
    db,
    ctx,
    reference,
    *,
    frame_times_ms=None,
    include_transcript=True,
    include_audio=False,
    canceled=lambda: False,
):
    """Decode one image, up to four video frames and/or 15s mono WAV.

    For audio, callers must provide an explicit short range unless the entire
    source is at most 15 seconds. Returned input_audio requires a capable model;
    a text-only adapter must reject it rather than pretending it listened.
    """
    ctx = revalidate_context(db, ctx)
    ref, blob, result, version_id = _resolve(db, ctx, reference)
    if blob.size_bytes > MAX_SOURCE_BYTES:
        raise CapabilityUnsupported(
            msg("harness.theMaterialExceeds256MbPleaseCreateSmallerTestable")
        )
    times = list(frame_times_ms or [])
    if (
        len(times) > MAX_FRAMES
        or len(set(times)) != len(times)
        or any(type(t) is not int or t < 0 for t in times)
    ):
        raise CapabilityUnsupported(msg('harness.eachInspectionCanInvolveUpTo4DifferentNon'))
    typ = result["media_type"]
    if typ != "video" and times:
        raise CapabilityUnsupported(msg('harness.onlyVideosSupportFrameExtraction'))
    if typ == "image":
        if include_audio:
            raise CapabilityUnsupported(msg('harness.imagesDoNotHaveAudioTracks'))
        try:
            part, dimensions = _image_part(cas.read_bytes(blob), ref.region)
        except OSError as exc:
            raise CapabilityUnsupported(
                msg("harness.theImageFileCannotBeReadAndHasNotBeen")
            ) from exc
        result["content_parts"] = [part]
        result["coverage"]["image"] = {
            "region": ref.region.model_dump() if ref.region else None,
            "decoded_size": dimensions,
        }
        result["observation"] = "decoded_media_supplied"
        result["unobserved"] = ["creative_quality", "model_interpretation"]
        return result
    try:
        with cas.local_file(blob, canceled=canceled) as path:
            info = video_tools.probe_file(path, canceled)
            result["metadata"].update(info)
            start, end = (
                ref.start_ms or 0,
                ref.end_ms if ref.end_ms is not None else info["duration_ms"],
            )
            if end > info["duration_ms"]:
                raise CapabilityUnsupported(
                    msg("harness.theSelectedIntervalExceedsTheActualDecodingDuration")
                )
            if any(t < start or t >= end for t in times):
                raise CapabilityUnsupported(
                    msg("harness.theFrameExtractionTimeMustBeWithinTheSelected")
                )
            if typ == "video" and times:
                with video_tools.process_files(
                    path, {"operation": "frames", "times_ms": times}, canceled
                ) as frames:
                    for frame, _, meta in frames:
                        part, dimensions = _image_part(frame, ref.region)
                        result["content_parts"].extend(
                            [
                                {
                                    "type": "text",
                                    "text": (
                                        f"源素材时间 {meta['source_time_ms']} ms 的抽样帧；"
                                        "仅覆盖这一时刻。"
                                    ),
                                },
                                part,
                            ]
                        )
                        result["coverage"]["frames_ms"].append(meta["source_time_ms"])
                        result["coverage"]["decoded_size"] = dimensions
                    result["coverage"]["region"] = ref.region.model_dump() if ref.region else None
            if include_audio:
                if not info.get("has_audio"):
                    raise CapabilityUnsupported(
                        msg("harness.thisMaterialDoesNotContainReadableAudioTracks")
                    )
                if end - start > MAX_AUDIO_MS:
                    raise CapabilityUnsupported(
                        msg("harness.eachTrialListenLastsUpTo15SecondsPlease")
                    )
                with tempfile.TemporaryDirectory(prefix="harness-audio-") as tmp:
                    dest = Path(tmp) / "sample.wav"
                    media_engine.run(
                        [
                            "-ss",
                            str(start / 1000),
                            "-protocol_whitelist",
                            "file,pipe",
                            "-i",
                            str(path),
                            "-t",
                            str((end - start) / 1000),
                            "-map",
                            "0:a:0",
                            "-vn",
                            "-ac",
                            "1",
                            "-ar",
                            "16000",
                            "-c:a",
                            "pcm_s16le",
                            "-threads",
                            "2",
                            str(dest),
                        ],
                        canceled,
                        timeout=45,
                    )
                    data = dest.read_bytes()
                result["content_parts"].append(
                    {
                        "type": "input_audio",
                        "input_audio": {"data": base64.b64encode(data).decode(), "format": "wav"},
                    }
                )
                result["coverage"]["audio_ranges"].append({"start_ms": start, "end_ms": end})
            if include_transcript:
                transcript, truncated = _transcript(db, version_id, start, end)
                result["transcript"] = transcript
                result["transcript_truncated"] = truncated
                result["coverage"]["transcript_ranges"] = [
                    {"start_ms": t["start_ms"], "end_ms": t["end_ms"]} for t in transcript
                ]
                if not transcript:
                    result["transcript_status"] = (
                        "no_existing_transcript; no_new_transcription_requested"
                    )
    except (OSError, ValueError, RuntimeError) as exc:
        raise CapabilityUnsupported(
            msg('harness.materialDecodingFailedNotMarkedAsObserved'), {"reason": str(exc)[:300]}
        ) from exc
    encoded_size = sum(
        len(p.get("image_url", {}).get("url", "")) + len(p.get("input_audio", {}).get("data", ""))
        for p in result["content_parts"]
    )
    if encoded_size > MAX_CONTENT_BYTES:
        raise CapabilityUnsupported(
            msg("harness.multimodalContentExceedsTheContextTransmissionLimitPleaseReduce")
        )
    result["observation"] = (
        "decoded_media_supplied" if result["content_parts"] else "metadata_and_existing_text_only"
    )
    result["unobserved"] = ["creative_quality", "model_interpretation"]
    if typ == "video":
        result["unobserved"].append("motion_between_sampled_frames")
        if not times:
            result["unobserved"].append("visual_content")
    if not include_audio:
        result["unobserved"].append("audio_content")
    return result
