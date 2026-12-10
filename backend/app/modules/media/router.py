"""媒体读取:按 blob 哈希返回二进制(供 <img>/<video> 直接引用)。

为支持 <img> 标签(无法带 Authorization 头),允许通过 ?token= 传 JWT;
也兼容标准 Authorization 头。仅项目成员可读。
"""

import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, Query, Request
from fastapi.responses import RedirectResponse, Response, StreamingResponse
from sqlalchemy import or_, select
from sqlalchemy.orm import Session
from starlette.background import BackgroundTask

from app.core.database import get_db
from app.core.errors import Forbidden, NotFound, Unauthorized
from app.core.localization import msg
from app.core.security import decode_access_token
from app.models.asset import Asset, AssetReferenceImage
from app.models.attachment import Attachment
from app.models.generation import Generation
from app.models.identity import Membership, Project, User
from app.models.library import LibraryMedia, MediaVersion
from app.models.material import GeneratedMaterialState
from app.models.media_index import MediaIndex, MediaSegment
from app.models.narrative import Novel, Script
from app.models.storage import Blob
from app.models.timeline import AudioTrack, Timeline
from app.storage import cas

router = APIRouter(prefix="/projects/{project_id}", tags=["media"])


def _media_user_id(token: str | None, authorization: str | None, db: Session) -> uuid.UUID:
    raw = token
    if raw is None and authorization and authorization.lower().startswith("bearer "):
        raw = authorization[7:]
    if not raw:
        raise Unauthorized(msg('media.missingToken'))
    try:
        payload = decode_access_token(raw)
        user_id = uuid.UUID(payload["sub"])
    except Exception as exc:  # noqa: BLE001
        raise Unauthorized(msg('media.tokenIsInvalid')) from exc
    from app.core.auth_controls import is_revoked, validate_user_session

    if is_revoked(db, raw):
        raise Unauthorized(msg('media.loginFailedPleaseTryAgain'))
    validate_user_session(db.get(User, user_id), payload)
    return user_id


@router.get("/blobs/{blob_hash}")
def get_blob(
    request: Request,
    project_id: uuid.UUID,
    blob_hash: str,
    db: Annotated[Session, Depends(get_db, scope="function")],
    token: str | None = Query(None),
    authorization: str | None = Header(None),
    range: str | None = Header(None),
    download: bool = Query(False),
    view: Literal["thumbnail", "display", "playback"] | None = Query(None),
    if_none_match: str | None = Header(None),
    if_range: str | None = Header(None),
):
    user_id = _media_user_id(token, authorization, db)
    is_member = db.scalar(
        select(Membership)
        .join(User, User.id == Membership.user_id)
        .join(Project, Project.id == Membership.project_id)
        .where(
            Membership.project_id == project_id,
            Membership.user_id == user_id,
            User.is_active.is_(True),
            Project.deleted_at.is_(None),
        )
    )
    if is_member is None:
        raise Forbidden(msg('media.notAProjectMember'))
    owned = db.scalar(
        select(
            or_(
                select(Project.id)
                .where(Project.id == project_id, Project.cover_blob_hash == blob_hash)
                .exists(),
                select(Attachment.id)
                .where(
                    Attachment.project_id == project_id,
                    Attachment.created_by == user_id,
                    Attachment.status == "ready",
                    or_(Attachment.blob_hash == blob_hash, Attachment.thumbnail_hash == blob_hash),
                )
                .exists(),
                select(MediaSegment.id)
                .join(MediaIndex)
                .join(MediaVersion)
                .join(LibraryMedia)
                .where(
                    LibraryMedia.project_id == project_id,
                    LibraryMedia.deleted_at.is_(None),
                    MediaSegment.frames.contains([{"hash": blob_hash}]),
                )
                .exists(),
                select(MediaVersion.id)
                .join(LibraryMedia)
                .where(
                    LibraryMedia.project_id == project_id,
                    LibraryMedia.deleted_at.is_(None),
                    or_(
                        MediaVersion.original_hash == blob_hash,
                        MediaVersion.proxy_hash == blob_hash,
                        MediaVersion.poster_hash == blob_hash,
                    ),
                )
                .exists(),
                select(Generation.id)
                .where(
                    Generation.project_id == project_id,
                    or_(
                        Generation.output_blob_hash == blob_hash,
                        Generation.thumbnail_hash == blob_hash,
                    ),
                )
                .exists(),
                select(Asset.id)
                .where(
                    Asset.project_id == project_id,
                    or_(Asset.representative_blob_hash == blob_hash, Asset.portrait_blob_hash == blob_hash),
                )
                .exists(),
                select(AssetReferenceImage.id)
                .join(Asset, Asset.id == AssetReferenceImage.asset_id)
                .where(Asset.project_id == project_id, AssetReferenceImage.blob_hash == blob_hash)
                .exists(),
                select(Novel.id)
                .where(
                    Novel.project_id == project_id,
                    or_(Novel.original_blob_hash == blob_hash, Novel.cover_blob_hash == blob_hash),
                )
                .exists(),
                select(GeneratedMaterialState.generation_id)
                .join(Generation, Generation.id == GeneratedMaterialState.generation_id)
                .where(
                    Generation.project_id == project_id,
                    GeneratedMaterialState.poster_hash == blob_hash,
                )
                .exists(),
                select(Script.id)
                .where(Script.project_id == project_id, Script.cover_blob_hash == blob_hash)
                .exists(),
                select(AudioTrack.id)
                .join(Timeline, Timeline.id == AudioTrack.timeline_id)
                .where(Timeline.project_id == project_id, AudioTrack.blob_hash == blob_hash)
                .exists(),
            )
        )
    )
    if not owned:
        raise NotFound(msg('media.theResourceDoesNotExist'))
    blob = db.get(Blob, blob_hash)
    if blob is None:
        raise NotFound(msg('media.theResourceDoesNotExist'))
    if view and not download:
        from app.core.config import settings
        from app.models.storage import MediaRendition
        from app.modules.media.renditions import lookup

        supported = {
            "thumbnail": ("image/", "video/"),
            "display": ("image/",),
            "playback": ("video/",),
        }
        if not blob.mime.startswith(supported[view]):
            raise NotFound(msg('media.thisMaterialDoesNotHaveAnyPreviewsAvailable'))
        # Uploads already own a normalized playback file. Reuse it when a historical
        # attachment or reference only knows the original hash.
        upload_proxy = None
        if view == "playback" and blob.mime.startswith("video/"):
            upload_proxy = db.scalar(
                select(MediaVersion.proxy_hash)
                .join(LibraryMedia)
                .where(
                    LibraryMedia.project_id == project_id,
                    LibraryMedia.deleted_at.is_(None),
                    MediaVersion.original_hash == blob_hash,
                    MediaVersion.proxy_hash.is_not(None),
                    MediaVersion.status == "ready",
                )
                .order_by(MediaVersion.created_at.desc())
                .limit(1)
            )
        rendition = db.get(Blob, upload_proxy) if upload_proxy else lookup(db, blob, view)
        if rendition is None:
            # Only explicit playback goes straight to the source during preparation.
            # Redirect onto the stable original URL so a sequence of Range reads
            # cannot mix bytes from before and after the playback copy was published.
            pending = db.get(MediaRendition, blob.hash)
            fallback_image = blob.mime.startswith("image/") and (
                not settings.library_worker_enabled or (pending and pending.attempts)
            )
            if view == "playback" or fallback_image:
                query = request.url.remove_query_params("view").query
                location = request.url.path + (f"?{query}" if query else "")
                return RedirectResponse(
                    location, status_code=307, headers={"Cache-Control": "no-store"}
                )
            return Response(
                status_code=503, headers={"Cache-Control": "no-store", "Retry-After": "2"}
            )
        blob = rendition
    # Streaming must not hold a DB pool connection for the duration of a long video.
    db.expunge(blob)
    db.commit()
    size = blob.size_bytes
    etag = f'"{blob.hash}"'
    headers = {"Accept-Ranges": "bytes", "Cache-Control": "private, max-age=300", "ETag": etag}
    if if_none_match and any(
        tag.strip().removeprefix("W/") in (etag, "*") for tag in if_none_match.split(",")
    ):
        return Response(status_code=304, headers=headers)
    if if_range and if_range != etag:
        range = None
    if blob.mime.startswith("video/"):
        headers["X-Accel-Buffering"] = "no"
    if download:
        ext = {
            "video/mp4": "mp4",
            "video/quicktime": "mov",
            "video/x-matroska": "mkv",
            "video/webm": "webm",
            "audio/mp4": "m4a",
            "audio/wav": "wav",
            "audio/mpeg": "mp3",
            "audio/ogg": "ogg",
            "audio/flac": "flac",
            "image/png": "png",
            "image/jpeg": "jpg",
            "image/webp": "webp",
            "text/plain": "txt",
        }.get(blob.mime, "bin")
        headers["Content-Disposition"] = (
            f'attachment; filename="inspiration-{blob_hash[:12]}.{ext}"'
        )
    start, end = 0, size - 1
    if range:
        import re

        match = re.fullmatch(r"bytes=(\d*)-(\d*)", range)
        if not match or not any(match.groups()):
            return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
        left, right = match.groups()
        start = int(left) if left else max(0, size - int(right))
        end = min(int(right), size - 1) if left and right else size - 1
        if start > end or start >= size:
            return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    length = end - start + 1
    manager = cas.open_range(blob, start, length)
    try:
        stream = manager.__enter__()
    except Exception as exc:
        raise NotFound(msg('media.theResourceDataIsUnreadablePossiblyDueToAChange')) from exc
    closed = False

    def close():
        nonlocal closed
        if not closed:
            closed = True
            manager.__exit__(None, None, None)

    def chunks():
        remaining = length
        chunk_size = 64 * 1024
        try:
            while remaining > 0:
                chunk = stream.read(min(chunk_size, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
                yield chunk
                chunk_size = 256 * 1024
        finally:
            close()

    headers["Content-Length"] = str(length)
    return StreamingResponse(
        chunks(),
        status_code=206 if range else 200,
        media_type=blob.mime,
        headers=headers,
        background=BackgroundTask(close),
    )
