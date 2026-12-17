"""Managed showcase media. Originals never become public storage URLs."""

import base64
import hashlib
import hmac
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import jwt
from sqlalchemy import select

from app.core.auth_controls import revocation_key, validate_user_session
from app.core.config import settings
from app.core.errors import CapabilityUnsupported, Conflict, Unauthorized
from app.core.localization import msg
from app.core.platform_permissions import content_editor
from app.core.security import decode_access_token
from app.models.auth import RevokedToken
from app.models.creative import Edition, Resource
from app.models.identity import User
from app.models.storage import Blob
from app.modules.creative import queries
from app.modules.generation import media_engine, video_tools
from app.storage import cas

LIMIT = 80 * 1024 * 1024
SECONDS = 90
MAX_PREVIEW = 480 * 1024
_COOKIE = "creative_playback"
_CAPACITY = threading.BoundedSemaphore(1)


@dataclass(frozen=True)
class Clip:
    digest: str
    poster: str
    playback: Path
    preview: Path

    def store(self, db, edition):
        edition.video_hash = cas.put_file(db, self.playback, "video/mp4").hash
        edition.preview_hash = cas.put_file(db, self.preview, "video/mp4").hash


def _scale(edge):
    # Never upscale, stretch a portrait frame or produce odd H.264 dimensions.
    return (
        f"scale=w='min(iw,{edge})':h='min(ih,{edge})':"
        "force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1"
    )


def _encode(source, folder, digest, fmt):
    info = video_tools.probe_file(source, input_format=fmt, max_duration_ms=SECONDS * 1000)
    if (
        not info["has_video"]
        or info["duration_ms"] < 250
        or min(info["width"], info["height"]) < 32
        or info["width"] * info["height"] > 4096 * 2160
    ):
        raise ValueError
    movie, small, poster = folder / "movie.mp4", folder / "preview.mp4", folder / "poster.jpg"
    common = [
        "-protocol_whitelist",
        "file,pipe",
        "-threads",
        "2",
        "-filter_threads",
        "1",
        "-f",
        fmt,
        "-i",
        str(source),
        "-map",
        "0:V:0",
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-sn",
        "-dn",
    ]
    codec = [
        "-c:v",
        "libx264",
        "-threads",
        "2",
        "-pix_fmt",
        "yuv420p",
        "-preset",
        "veryfast",
        "-movflags",
        "+faststart",
    ]
    # A bounded muted loop for the catalogue and an independently seekable
    # detail copy. Never request the full movie for a card.
    media_engine.run(
        common
        + [
            "-map",
            "0:a:0?",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-ac",
            "2",
            "-t",
            str(SECONDS),
            "-vf",
            _scale(1920),
            "-fpsmax",
            "30",
            *codec,
            "-crf",
            "22",
            "-maxrate",
            "3200k",
            "-bufsize",
            "4000k",
            str(movie),
        ],
        timeout=135,
    )
    media_engine.run(
        common
        + [
            "-an",
            "-t",
            "6",
            "-vf",
            "fps=18," + _scale(512),
            *codec,
            "-crf",
            "26",
            "-maxrate",
            "420k",
            "-bufsize",
            "530k",
            str(small),
        ],
        timeout=30,
    )
    media_engine.run(
        common
        + [
            "-an",
            "-vf",
            _scale(960) + ",thumbnail=12",
            "-frames:v",
            "1",
            "-c:v",
            "mjpeg",
            "-threads",
            "1",
            "-q:v",
            "5",
            str(poster),
        ],
        timeout=25,
    )
    if not 0 < small.stat().st_size <= MAX_PREVIEW or not 0 < movie.stat().st_size <= LIMIT:
        raise ValueError
    image = poster.read_bytes()
    if not image.startswith(b"\xff\xd8\xff") or len(image) > 500_000:
        raise ValueError
    return Clip(digest, "data:image/jpeg;base64," + base64.b64encode(image).decode(), movie, small)


@contextmanager
def prepare(upload):
    if not _CAPACITY.acquire(blocking=False):
        raise Conflict(msg("creative.videoBusy"))
    try:
        with tempfile.TemporaryDirectory(prefix="creative-") as folder:
            path = Path(folder) / "source"
            size, sha = 0, hashlib.sha256()
            with path.open("wb") as target:
                while chunk := upload.file.read(1024 * 1024):
                    size += len(chunk)
                    if size > LIMIT:
                        raise CapabilityUnsupported(msg("creative.videoLimit"))
                    sha.update(chunk)
                    target.write(chunk)
            with path.open("rb") as source:
                header = source.read(16)
            if header[4:8] == b"ftyp":
                fmt = "mov"
            elif header.startswith(b"\x1aE\xdf\xa3"):
                fmt = "matroska"
            else:
                raise CapabilityUnsupported(msg("creative.videoLimit"))
            try:
                clip = _encode(path, Path(folder), sha.hexdigest(), fmt)
            except (ValueError, OSError, OverflowError):
                raise CapabilityUnsupported(msg("creative.videoLimit")) from None
            yield clip
    finally:
        _CAPACITY.release()


def _select(actor, ident, revision, moderator, column):
    if moderator:
        content_editor(actor)
    query = (
        queries.joined(Blob, actor_id=actor.id)
        .join(Blob, Blob.hash == column)
        .where(
            Resource.id == ident,
            Resource.official,
            Edition.revision == revision,
        )
    )
    return query if moderator else query.where(queries.visible(actor.id))


def stream(db, request, actor, ident, revision, moderator, *, preview=False):
    from app.modules.media.router import stream_blob

    column = Edition.preview_hash if preview else Edition.video_hash
    blob = db.scalar(_select(actor, ident, revision, moderator, column))
    if not blob:
        raise queries.missing()
    return stream_blob(
        db,
        blob,
        request.headers.get("range"),
        if_none_match=request.headers.get("if-none-match"),
        if_range=request.headers.get("if-range"),
    )


def _signing_key():
    return hmac.digest(settings.secret_key.encode(), b"creative-playback-v1", "sha256")


def issue(db, request, response, actor, ident, revision, moderator):
    # Native video range requests cannot send an Authorization header. Use a
    # short-lived, path-scoped HttpOnly cookie, never the login token in a URL.
    query = _select(actor, ident, revision, moderator, Edition.video_hash)
    if not db.scalar(query.with_only_columns(Blob.hash)):
        raise queries.missing()
    raw = request.headers["authorization"].split(" ", 1)[1]
    try:
        expires = min(int(time.time()) + 600, int(decode_access_token(raw)["exp"]))
    except (jwt.InvalidTokenError, KeyError, ValueError):
        raise Unauthorized(msg("core.tokenIsInvalidOrHasExpired")) from None
    ticket = jwt.encode(
        {
            "aud": "creative-video",
            "sub": str(actor.id),
            "ver": actor.auth_version,
            "edition": f"{ident}:{revision}",
            "mod": moderator,
            "session": revocation_key(raw),
            "exp": expires,
        },
        _signing_key(),
        algorithm="HS256",
    )
    response.set_cookie(
        _COOKIE,
        ticket,
        max_age=600,
        path=request.url.path,
        httponly=True,
        samesite="strict",
        secure=request.url.scheme == "https" or settings.app_env in ("prod", "production"),
    )
    return {"expires_at": expires}


def playback(db, request, ident, revision):
    try:
        claims = jwt.decode(
            request.cookies.get(_COOKIE, ""),
            _signing_key(),
            algorithms=["HS256"],
            audience="creative-video",
        )
        if claims["edition"] != f"{ident}:{revision}":
            raise ValueError
        revoked = (
            select(RevokedToken.token_hash)
            .where(RevokedToken.token_hash == claims["session"])
            .exists()
        )
        actor = db.scalar(select(User).where(User.id == uuid.UUID(claims["sub"]), ~revoked))
    except (KeyError, ValueError, jwt.InvalidTokenError):
        raise Unauthorized(msg("core.tokenIsInvalidOrHasExpired")) from None
    validate_user_session(actor, claims)
    return stream(db, request, actor, ident, revision, claims["mod"])
