import hashlib
import json
import math
import urllib.error
import urllib.request

from sqlalchemy import case, cast, delete, func, select, update
from sqlalchemy.dialects.postgresql import JSONB, JSONPATH
from sqlalchemy.orm import defer

from app.core import audit
from app.core.config import settings
from app.core.errors import CapabilityUnsupported, Conflict, NotFound, ProviderError
from app.core.localization import msg
from app.models.library import LibraryMedia, MediaVersion
from app.models.media_index import MediaAnnotation
from app.models.transcription import TranscriptionRun
from app.modules.library import service as library


class _FixedDestination(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # The reviewed endpoint, not a redirect target, receives audio and credentials.
        return None


def inference(path, payload=None):
    if not settings.transcriber_url:
        raise ProviderError(msg('transcription.speechRecognitionServiceIsNotConfiguredYet'))
    headers = {"Content-Type": "application/json"}
    if settings.transcriber_token:
        headers["Authorization"] = "Bearer " + settings.transcriber_token
    if payload and "expected_model_key" in payload:
        payload = dict(payload)
        expected = payload.pop("expected_model_key")
        headers["X-Inspiration-ASR-Model"] = hashlib.sha256(expected.encode()).hexdigest()
    req = urllib.request.Request(
        settings.transcriber_url.rstrip("/") + path,
        data=json.dumps(payload).encode() if payload else None,
        headers=headers,
    )
    try:
        opener = urllib.request.build_opener(_FixedDestination)
        with opener.open(req, timeout=120 if payload else 5) as response:
            return json.loads(response.read(1_000_000))
    except Exception as exc:
        if isinstance(exc, urllib.error.HTTPError):
            exc.close()
            if exc.code == 409 and path == "/transcribe":
                raise ValueError("识别模型已变化，请重新建立转写任务") from None
        raise ProviderError(
            msg("transcription.theSpeechRecognitionServiceIsCurrentlyUnavailablePleaseCheck")
        ) from exc


PUBLIC = (
    "id", "version_id", "status", "model_key", "language", "total", "completed",
    "revision", "published_revision", "cancel_requested", "error", "created_at",
)


def visible(query, project_id):
    return (
        query.select_from(TranscriptionRun)
        .join(MediaVersion, MediaVersion.id == TranscriptionRun.version_id)
        .join(LibraryMedia, LibraryMedia.id == MediaVersion.media_id)
        .where(
            TranscriptionRun.project_id == project_id,
            LibraryMedia.project_id == project_id,
            LibraryMedia.deleted_at.is_(None),
        )
    )


def cue_slice(offset, limit):
    return func.jsonb_path_query_array(
        TranscriptionRun.cues, cast("$[$first to $last]", JSONPATH),
        func.jsonb_build_object("first", offset, "last", offset + limit - 1), type_=JSONB,
    )


def projection(*, offset=None, limit=100, verify_ready=False):
    """List metadata only, or fetch an actual page of recorded captions."""
    t = TranscriptionRun
    fields = [getattr(t, key) for key in PUBLIC]
    fields.append(func.jsonb_array_length(t.cues).label("cue_count"))
    if offset is not None:
        page = cue_slice(offset, limit)
        # Validate every cue exactly once when the draft becomes ready. Idle
        # polls need only the same bounded preview that enters the receipt.
        if verify_ready:
            page = case((t.status == "ready", t.cues), else_=page)
        fields.append(page.label("cues"))
    return select(*fields)


def page(db, ctx, ident, offset, limit):
    query = visible(projection(offset=offset, limit=limit), ctx.project.id).add_columns(
        TranscriptionRun.updated_at
    )
    row = db.execute(query.where(TranscriptionRun.id == ident)).one_or_none()
    if not row:
        raise NotFound(msg("transcription.transcriptionTaskNotFound"))
    return row


def get(db, ctx, id, lock=False):
    target = TranscriptionRun.id == id
    query = visible(select(TranscriptionRun), ctx.project.id).where(target)
    if lock:
        # The same media-root -> draft lock order as cancellation and workers.
        root = visible(select(LibraryMedia.id), ctx.project.id).where(target)
        if not db.scalar(root.with_for_update(of=LibraryMedia)):
            raise NotFound(msg("transcription.transcriptionTaskNotFound"))
        query = query.with_for_update(of=TranscriptionRun)
    r = db.scalar(
        query.options(defer(TranscriptionRun.raw_cues)).execution_options(populate_existing=True)
    )
    if not r:
        raise NotFound(msg("transcription.transcriptionTaskNotFound"))
    return r


def retry_target(db, ctx, run_id):
    t = TranscriptionRun
    row = db.execute(visible(
        select(t.model_key, t.completed, t.execution_snapshot, t.updated_at, t.status),
        ctx.project.id,
    ).where(t.id == run_id)).one_or_none()
    if not row:
        raise NotFound(msg("transcription.transcriptionTaskNotFound"))
    if row.status not in {"failed", "canceled"}:
        raise Conflict(msg("transcription.ifTheTaskFailsOrIsCanceledItCan"))
    return row


def out(r, detail=True):
    data = {k: getattr(r, k) for k in PUBLIC}
    data["cue_count"] = r.cue_count if hasattr(r, "cue_count") else len(r.cues)
    if detail:
        data["cues"] = r.cues
    return data


DEFERRED_MODEL_KEY = "__pending_health_check__"


def resolve_model_key():
    health = inference("/health")
    key = health.get("model_key") if isinstance(health, dict) else None
    if not isinstance(key, str) or not key or len(key) > 255 or key == DEFERRED_MODEL_KEY:
        raise ProviderError(msg('transcription.speechRecognitionServiceAgreementIsNotCompatible'))
    return key


def endpoint_digest():
    # Never store endpoint credentials or tokens in a public task receipt.
    return hashlib.sha256(settings.transcriber_url.rstrip("/").encode()).hexdigest()


def execution_snapshot(db, version):
    from app.models.storage import Blob

    if settings.harness_transcription_cost_mode != "self_hosted" or not settings.transcriber_url:
        raise CapabilityUnsupported(
            msg("transcription.theExecutionStrategyOfTheTranscriptionServiceIsNot")
        )
    blob = db.get(Blob, version.original_hash)
    if not blob or blob.size_bytes > 256 * 1024 * 1024 or not 0 < version.duration_ms <= 1_800_000:
        raise CapabilityUnsupported(msg('transcription.fixedInputExceedsExecutionLimit'))
    return {
        "version": 1,
        "source_blob_hash": blob.hash,
        "source_bytes": blob.size_bytes,
        "duration_ms": version.duration_ms,
        "endpoint_digest": endpoint_digest(),
        "cost_mode": "self_hosted",
    }


def validate_execution_snapshot(db, run, lease):
    """Re-read authorization, cancellation and source together at each boundary."""
    from app.core.permissions import require
    from app.models.enums import Role
    from app.models.identity import Membership, Project, User
    from app.models.storage import Blob
    from app.modules.generation import media_engine

    snapshot = run.execution_snapshot or {}
    if snapshot:
        if snapshot.get("version") != 1 or snapshot.get("cost_mode") != "self_hosted":
            raise ValueError("转写执行契约变化，请检查既有任务")
        if (
            settings.harness_transcription_cost_mode != "self_hosted"
            or snapshot["endpoint_digest"] != endpoint_digest()
        ):
            raise ValueError("转写服务地址或费用策略已变化，请确认后续接原任务")
    # Avoid expiring the session and fetching both cue arrays, all identity
    # records and a potentially huge multipart upload manifest for each check.
    source = (
        select(Membership.role, TranscriptionRun.cancel_requested)
        .select_from(TranscriptionRun)
        .join(MediaVersion, MediaVersion.id == TranscriptionRun.version_id)
        .join(LibraryMedia, LibraryMedia.id == MediaVersion.media_id)
        .join(Project, Project.id == LibraryMedia.project_id)
        .join(Membership, Membership.project_id == Project.id)
        .join(User, User.id == Membership.user_id)
        .where(
            *lease.owns(),
            TranscriptionRun.created_by == User.id, User.id == run.created_by,
            TranscriptionRun.project_id == Project.id, Project.id == run.project_id,
            TranscriptionRun.version_id == run.version_id,
            TranscriptionRun.completed == run.completed,
            TranscriptionRun.model_key == run.model_key,
            TranscriptionRun.execution_snapshot == snapshot,
            Project.deleted_at.is_(None), LibraryMedia.deleted_at.is_(None),
            User.is_active.is_(True), MediaVersion.status == "ready",
        )
    )
    if snapshot:
        source = source.join(Blob, Blob.hash == MediaVersion.original_hash).where(
            Blob.hash == snapshot["source_blob_hash"], Blob.size_bytes == snapshot["source_bytes"],
            MediaVersion.duration_ms == snapshot["duration_ms"],
        )
    current = db.execute(source).one_or_none()
    if not current:
        raise ValueError("转写授权或源素材已变化，请检查原任务")
    if current.cancel_requested:
        raise media_engine.Canceled()
    require(Role(current.role), "asset.edit")


def source(db, ctx, version_id, *, lock=False):
    """Read only the original recording identity and the active draft ID."""
    if lock and not library.lock_version_roots(db, ctx.project.id, [version_id]):
        raise NotFound(msg("library.theMaterialVersionDoesNotExist"))
    v, t = MediaVersion, TranscriptionRun
    active = (
        select(t.id)
        .where(
            t.project_id == ctx.project.id, t.version_id == v.id,
            t.status.in_(["queued", "processing"]),
        )
        .limit(1).scalar_subquery()
    )
    row = db.execute(
        select(
            v.id, v.original_hash, v.media_type, v.duration_ms, v.status, v.has_audio,
            active.label("active_id"),
        )
        .select_from(v)
        .join(LibraryMedia, LibraryMedia.id == v.media_id)
        .where(
            v.id == version_id, LibraryMedia.project_id == ctx.project.id,
            LibraryMedia.deleted_at.is_(None),
        )
    ).one_or_none()
    if not row:
        raise NotFound(msg("library.theMaterialVersionDoesNotExist"))
    if (
        row.media_type == "image" or not row.duration_ms or row.duration_ms < 0
        or (row.media_type == "video" and row.has_audio is False)
    ):
        raise Conflict(msg("transcription.pleaseSelectAudioAndVideoMaterialsThatIncludeAudio"))
    if row.status != "ready":
        raise Conflict(msg("transcription.finishProcessingTheVideoPreviewBeforeTranscribingIt"))
    return row


def start(db, ctx, data, *, defer_health=False, model_key=None):
    # The HTTP boundary resolves health with no database connection. Harness
    # callers persist the intent first and check the model in the worker.
    key = DEFERRED_MODEL_KEY if defer_health else model_key or resolve_model_key()
    v = source(db, ctx, data.version_id, lock=True)
    if v.active_id:
        if defer_health:
            raise Conflict(
                msg("harness.theMaterialAlreadyHasATranscriptionTaskPleaseRead"),
                {"transcription_id": str(v.active_id)},
            )
        return out(get(db, ctx, v.active_id))
    if not data.new_run:
        old = db.scalar(
            select(TranscriptionRun)
            .options(defer(TranscriptionRun.raw_cues))
            .where(
                TranscriptionRun.project_id == ctx.project.id,
                TranscriptionRun.version_id == v.id,
                TranscriptionRun.model_key == key,
                TranscriptionRun.language == data.language,
                TranscriptionRun.status == "ready",
            )
            .order_by(TranscriptionRun.created_at.desc(), TranscriptionRun.id)
            .limit(1)
        )
        if old:
            return out(old)
    r = TranscriptionRun(
        project_id=ctx.project.id,
        version_id=v.id,
        model_key=key,
        execution_snapshot=execution_snapshot(db, v) if defer_health else {},
        language=data.language,
        total=math.ceil(v.duration_ms / 30000),
        created_by=ctx.user.id,
    )
    db.add(r)
    db.flush()
    audit.record(
        db,
        action="transcription.start",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_id=r.id,
        detail={"version_id": str(v.id), "model_key": key},
    )
    return out(r)


def save(db, ctx, id, data):
    r = get(db, ctx, id, True)
    duration = db.scalar(select(MediaVersion.duration_ms).where(MediaVersion.id == r.version_id))
    return save_locked(db, ctx, r, data, duration)


def validate_edit(r, data, duration):
    if r.status != "ready":
        raise Conflict(msg('transcription.subtitlesCanOnlyBeModifiedAfterTheTranscriptionIs'))
    if r.revision != data.revision:
        raise Conflict(msg('transcription.theSubtitlesDraftHasBeenUpdatedPleaseReloadThe'))
    if not duration or any(c.end_ms > duration for c in data.cues):
        raise CapabilityUnsupported(
            msg("transcription.theSubtitlesExceedTheOriginalDurationOfTheVideo")
        )


def save_locked(db, ctx, r, data, duration):
    validate_edit(r, data, duration)
    r.cues = sorted(
        [c.model_dump(mode="json") for c in data.cues],
        key=lambda c: (c["start_ms"], c["end_ms"], c["id"]),
    )
    r.revision += 1
    audit.record(
        db,
        action="transcription.edit",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_id=r.id,
        detail={"revision": r.revision, "count": len(r.cues)},
    )
    return out(r)


def publish(db, ctx, id, revision):
    return publish_locked(db, ctx, get(db, ctx, id, True), revision)


def publish_locked(db, ctx, r, revision):
    if r.status != "ready" or r.revision != revision:
        raise Conflict(msg('transcription.saveTheLatestCaptionsBeforePublishingThemForSearch'))
    if r.published_revision == revision:
        return {"published": len(r.cues), "revision": revision}
    # One reviewed ASR publication per source version; handwritten/SRT entries survive.
    db.execute(
        delete(MediaAnnotation).where(
            MediaAnnotation.version_id == r.version_id,
            MediaAnnotation.source["transcription_id"].astext.is_not(None),
        )
    )
    db.execute(
        update(TranscriptionRun)
        .where(
            TranscriptionRun.version_id == r.version_id, TranscriptionRun.id != r.id,
            TranscriptionRun.published_revision.is_not(None),
        )
        .values(published_revision=None)
    )
    if r.cues:
        from sqlalchemy import insert

        # One bulk operation, with no ORM instances or generated IDs to return.
        db.execute(insert(MediaAnnotation), [
            dict(
                version_id=r.version_id,
                start_ms=cue["start_ms"],
                end_ms=cue["end_ms"],
                kind="speech",
                text=cue["text"],
                created_by=ctx.user.id,
                source={
                    "transcription_id": str(r.id),
                    "model_key": r.model_key,
                    "revision": revision,
                    "cue_id": cue["id"],
                    "reviewed": True,
                },
            )
            for cue in r.cues
        ])
    r.published_revision = revision
    audit.record(
        db,
        action="transcription.publish",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_id=r.id,
        detail={"revision": revision, "count": len(r.cues)},
    )
    return {"published": len(r.cues), "revision": revision}
