"""A durable 30-second checkpoint queue. In-flight canceled results are discarded."""

import base64
import hashlib
import logging
import tempfile
import uuid
from pathlib import Path

from sqlalchemy import bindparam, func, select
from sqlalchemy.dialects.postgresql import JSONB

from app.core.config import settings
from app.core.database import SessionLocal
from app.models.library import LibraryMedia, MediaVersion
from app.models.storage import Blob
from app.models.transcription import TranscriptionRun
from app.modules.generation import media_engine
from app.modules.harness.wake import transcription_finished
from app.modules.media import work_queue
from app.modules.transcription import schemas, service
from app.storage import cas

log = logging.getLogger(__name__)
QUEUE_LOCK = 726381909


def _recognize(db, run, lease, stopped):
    def verify():
        if stopped():
            raise media_engine.Canceled()
        service.validate_execution_snapshot(db, run, lease)

    def remote_stop():
        if lease.lost.is_set() or stopped():
            return True
        with SessionLocal() as check:
            return check.scalar(
                select(TranscriptionRun.cancel_requested).where(*lease.owns())
            ) is not False

    probe = media_engine.cancellation_probe(remote_stop)
    snapshot = run.execution_snapshot or {}
    source_hash = (
        MediaVersion.original_hash if snapshot
        else func.coalesce(MediaVersion.proxy_hash, MediaVersion.original_hash)
    )
    source_info = db.execute(
        select(
            MediaVersion.media_id, MediaVersion.duration_ms, Blob,
            func.jsonb_array_length(TranscriptionRun.raw_cues),
        )
        .select_from(TranscriptionRun)
        .join(MediaVersion, MediaVersion.id == TranscriptionRun.version_id)
        .join(Blob, Blob.hash == source_hash)
        .where(*lease.owns())
    ).one_or_none()
    if not source_info:
        raise ValueError("原件缺失，请检查固定素材")
    media_id, duration, blob, cue_count = source_info
    verify()
    db.commit()
    if run.model_key == service.DEFERRED_MODEL_KEY:
        if run.completed:
            raise ValueError("模型记录缺失，请检查已有转写片段")
        model_key = service.resolve_model_key()
        if lease.lock(db):
            raise media_engine.Canceled()
        verify()
        run.model_key = model_key
        db.commit()

    def checkpoint():
        # Cancellation and deletion take the library root before the draft.
        db.scalar(
            select(LibraryMedia.id).where(LibraryMedia.id == media_id).with_for_update()
        )
        if lease.lock(db):
            raise media_engine.Canceled()
        verify()

    with tempfile.TemporaryDirectory(prefix="inspiration-transcription-") as directory:
        root = Path(directory)
        source = root / "source.mp4"
        with cas.open_range(blob) as stream, source.open("wb") as output:
            digest, size = hashlib.sha256(), 0
            while block := stream.read(1024 * 1024):
                if probe():
                    raise media_engine.Canceled()
                size += len(block)
                if snapshot:
                    if size > snapshot["source_bytes"]:
                        raise ValueError("原文件大小变化，请检查固定素材")
                    digest.update(block)
                output.write(block)
            if snapshot and (
                digest.hexdigest() != snapshot["source_blob_hash"]
                or size != snapshot["source_bytes"]
            ):
                raise ValueError("原文件校验失败，请检查固定素材")
        # A restart just after the last legacy checkpoint still needs the
        # same live authorization and ownership guard before publication.
        if run.completed == run.total:
            checkpoint()
            work_queue.release(run, "ready")
            if snapshot:
                transcription_finished(db, lease.id)
            db.commit()
            return
        for ordinal in range(run.completed, run.total):
            if stopped() or probe():
                raise media_engine.Canceled()
            start = ordinal * 30000
            end = min(duration, start + 30000)
            wav = root / "audio.wav"
            try:
                media_engine.run(
                    [
                        "-protocol_whitelist",
                        "file,pipe",
                        "-ss",
                        str(start / 1000),
                        "-i",
                        str(source),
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
                        str(wav),
                    ],
                    canceled=probe,
                    timeout=60,
                )
            except ValueError as exc:
                raise ValueError("音轨无法解码，请确认视频包含有效声音") from exc
            verify()
            db.commit()
            result = service.inference(
                "/transcribe",
                {
                    "audio": base64.b64encode(wav.read_bytes()).decode(),
                    "language": run.language,
                    "expected_model_key": run.model_key,
                },
            )
            if result.get("model_key") != run.model_key:
                raise ValueError("识别模型已变化，请重新建立转写任务")
            rows = result.get("segments")
            if not isinstance(rows, list) or len(rows) > 500:
                raise ValueError("识别返回的字幕无效")
            cues = []
            for n, item in enumerate(rows):
                s = max(0, int(item["start_ms"]))
                e = min(end - start, int(item["end_ms"]))
                content = str(item["text"]).strip()
                if not content or e - s < 100:
                    continue
                cue = schemas.Cue(
                    id=uuid.uuid5(run.id, f"{ordinal}:{n}"),
                    start_ms=start + s,
                    end_ms=start + e,
                    text=content,
                ).model_dump(mode="json")
                cues.append(cue)
            cue_count += len(cues)
            if cue_count > 10000:
                raise ValueError("字幕超过10000条，请按集分开转写")
            checkpoint()
            # Only the new chunk crosses the database connection. Both
            # arrays and the ordinal advance atomically, including on restart.
            if cues:
                append = TranscriptionRun.raw_cues.concat(
                    bindparam("chunk", value=cues, type_=JSONB)
                )
                run.raw_cues = append
                run.cues = append
            run.completed = ordinal + 1
            if run.completed == run.total:
                work_queue.release(run, "ready")
                if snapshot:
                    transcription_finished(db, lease.id)
            db.commit()


def process(run_id, stopped=lambda: False, *, claimed=None):
    with SessionLocal() as db:
        item = work_queue.take(db, TranscriptionRun, QUEUE_LOCK, run_id)
        if not item:
            return False
        run, lease = item
        targeted = bool(run.execution_snapshot)
        if claimed:
            claimed()
        with lease.heartbeat(SessionLocal):
            try:
                _recognize(db, run, lease, stopped)
            except work_queue.Reassigned:
                db.rollback()
            except Exception as exc:
                db.rollback()
                try:
                    canceled = lease.lock(db)
                except work_queue.Reassigned:
                    return True
                if canceled:
                    status = "canceled"
                elif isinstance(exc, media_engine.Canceled) and stopped():
                    status = "queued"
                else:
                    status = "failed"
                error = None
                if status == "failed":
                    error = (
                        str(exc) if isinstance(exc, ValueError) and "请" in str(exc)
                        else "转写中断，已保留完成片段。检查音轨和识别服务后可续接。"
                    )
                work_queue.release(run, status, error)
                if targeted and status != "queued":
                    transcription_finished(db, lease.id)
                db.commit()
                log.warning("Transcription %s ended: %s (%s)", lease.id, status, type(exc).__name__)
        return True


def run_once(stopped=lambda: False, *, claimed=None):
    return process(None, stopped, claimed=claimed)


def start():
    return work_queue.start("transcription", settings.transcription_worker_concurrency, run_once)
