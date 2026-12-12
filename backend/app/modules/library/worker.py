"""Recoverable preview jobs with one expiring claim per library version."""

import hashlib
import logging
import tempfile
from pathlib import Path

from app.core.config import settings
from app.core.database import SessionLocal
from app.models.library import MediaVersion
from app.models.storage import Blob
from app.modules.generation import media_engine
from app.modules.harness.wake import import_finished
from app.modules.library.media_ingest import build_preview, check_canceled, probe_media
from app.modules.library.service import staging_path
from app.modules.media import work_queue
from app.storage import cas

log = logging.getLogger(__name__)
QUEUE_LOCK = 726381905


def _process(db, v, lease, canceled, retained):
    with tempfile.TemporaryDirectory(prefix="inspiration-proxy-") as tmp:
        folder = Path(tmp)
        source = staging_path(v.id)
        from_store = not source.exists()
        if from_store:
            if not v.original_hash:
                raise ValueError("原始暂存文件缺失，请重新上传")
            source = folder / "source"
            blob = db.get(Blob, v.original_hash)
            if blob is None:
                raise ValueError("原始素材记录缺失，请重新上传")
            db.commit()
            digest = hashlib.sha256()
            with cas.open_range(blob) as stream, source.open("wb") as output:
                while chunk := stream.read(1024 * 1024):
                    check_canceled(canceled)
                    if output.tell() + len(chunk) > v.size_bytes:
                        raise ValueError("源文件长度发生变化，请重新上传")
                    digest.update(chunk)
                    output.write(chunk)
            if digest.hexdigest() != v.original_hash:
                raise ValueError("原始素材内容发生变化，请重新上传")
        if source.stat().st_size != v.size_bytes:
            raise ValueError("源文件长度发生变化，请重新上传")
        if not from_store and v.original_hash:
            digest = hashlib.sha256()
            with source.open("rb") as stream:
                while chunk := stream.read(1024 * 1024):
                    check_canceled(canceled)
                    digest.update(chunk)
            if digest.hexdigest() != v.original_hash:
                raise ValueError("原始素材内容发生变化，请重新上传")
        info = probe_media(source, v.media_type, canceled)
        # A retained object was fully read and verified above. No second
        # hash pass, object existence probe or CAS rewrite is required.
        original_hash = v.original_hash
        if not from_store:
            original = cas.put_file(
                db, source, info["mime"], duration_ms=info["duration_ms"],
                width=info["width"], height=info["height"],
            )
            if original_hash and original_hash != original.hash:
                raise ValueError("原始素材内容发生变化，请重新上传")
            original_hash = original.hash
        lease.lock(db)
        v.has_audio = info["has_audio"]
        v.duration_ms, v.width, v.height = info["duration_ms"], info["width"], info["height"]
        v.original_hash = original_hash
        db.commit()  # A preview failure must not discard the verified original.
        previews = build_preview(source, folder, info, canceled)
        path, mime, metadata = previews["proxy"]
        proxy = cas.put_file(db, path, mime, **metadata).hash
        poster = None
        if previews["poster"]:
            path, mime, metadata = previews["poster"]
            poster = cas.put_file(db, path, mime, **metadata).hash
        check_canceled(canceled)
        lease.lock(db)
        v.proxy_hash, v.poster_hash = proxy, poster
        work_queue.release(v, "ready")
        if retained:
            import_finished(db, v.id)
        db.commit()
    try:
        staging_path(v.id).unlink(missing_ok=True)
    except OSError:
        log.warning("Library staging cleanup failed for version %s", v.id)


def process(version_id, canceled=lambda: False, *, claimed=None):
    with SessionLocal() as db:
        item = work_queue.take(db, MediaVersion, QUEUE_LOCK, version_id)
        if not item:
            return False
        version, lease = item
        retained = bool(version.original_hash)
        if claimed:
            claimed()
        with lease.heartbeat(SessionLocal):
            try:
                _process(db, version, lease, lambda: lease.lost.is_set() or canceled(), retained)
            except work_queue.Reassigned:
                db.rollback()
            except Exception as exc:
                db.rollback()
                try:
                    lease.lock(db)
                except work_queue.Reassigned:
                    return True
                error = "素材预览处理失败，请检查原件、磁盘空间及存储服务后重试。"
                if isinstance(exc, ValueError) and "请重新上传" in str(exc):
                    error = (
                        "素材文件缺失、不完整、实际类型不符或格式不支持，请取消此版本后重新上传。"
                    )
                if isinstance(exc, media_engine.Canceled):
                    work_queue.release(version, "queued")
                else:
                    work_queue.release(version, "failed", error)
                    if retained:
                        import_finished(db, lease.id)
                db.commit()
                log.warning("Library version %s interrupted: %s", lease.id, type(exc).__name__)
        return True


def run_once(canceled=lambda: False, *, claimed=None):
    return process(None, canceled, claimed=claimed)


def start():
    from app.modules.library.index_worker import run_once as index_once

    return work_queue.start(
        "library", settings.library_worker_concurrency, run_once, idle=index_once
    )
