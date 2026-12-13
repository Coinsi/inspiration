"""内容寻址存储(CAS):二进制按 sha256 去重。

后端可切换:
- minio:S3 兼容对象存储(生产)
- fs:本地文件系统(轻量自托管 / 开发,无需 MinIO)
"""

import hashlib
import io
import os
import shutil
import tempfile
import uuid
from contextlib import contextmanager
from pathlib import Path

from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.storage import Blob

_client = None


def _lock_key(digest):
    return int.from_bytes(bytes.fromhex(digest[:16]), "big", signed=True)


def _write_lock(db, digest):
    """Serialize logical CAS publication, including repairs, until DB commit."""
    from sqlalchemy import func, select

    if db.get_bind().dialect.name == "postgresql":
        db.execute(select(func.pg_advisory_xact_lock(_lock_key(digest))))


def _object_name(digest):
    # Logical hash is stable; physical identities are never reused after repair.
    # A delayed delete receipt must only ever name the old physical object.
    return f"{digest[:2]}/{digest}.{uuid.uuid4().hex}"


@contextmanager
def _local_file(blob, canceled=lambda: False, *, temp_dir=None):
    """Seek local objects directly; download remote objects with bounded RAM and cleanup."""
    path = Path(blob.storage_uri)
    if path.is_absolute() or path.is_file():
        if not path.is_file():
            raise FileNotFoundError("素材文件不存在")
        yield path
        return
    with tempfile.TemporaryDirectory(prefix="inspiration-source-", dir=temp_dir) as tmp:
        path = Path(tmp) / "source"
        digest = hashlib.sha256()
        with open_range(blob) as source, path.open("wb") as target:
            while chunk := source.read(1024 * 1024):
                if canceled():
                    from app.modules.generation.media_engine import Canceled

                    raise Canceled()
                target.write(chunk)
                digest.update(chunk)
        if path.stat().st_size != blob.size_bytes or digest.hexdigest() != blob.hash:
            raise ValueError("素材文件不完整，请检查存储服务")
        yield path


def _store_file(path, digest, mime):
    object_name = _object_name(digest)
    if settings.storage_backend == "fs":
        target = (Path(settings.fs_storage_dir) / object_name).resolve()
        target.parent.mkdir(parents=True, exist_ok=True)
        fd, staging = tempfile.mkstemp(dir=target.parent, prefix=".upload-")
        try:
            with os.fdopen(fd, "wb") as output, path.open("rb") as source:
                shutil.copyfileobj(source, output, 1024 * 1024)
            os.replace(staging, target)
        finally:
            Path(staging).unlink(missing_ok=True)
        uri = str(target)
    else:
        with path.open("rb") as source:
            _minio().put_object(
                settings.minio_bucket, object_name, source, path.stat().st_size, content_type=mime
            )
        uri = f"{settings.minio_bucket}/{object_name}"
    return uri


class HashMismatch(ValueError):
    """A previously verified file changed before publication."""


def replace_files(db, entries, staged_file):
    """Repair a verified set. Retain one file on disk and one page of rows in memory.

    As with put_file(force_store=True), each replacement gets a new physical
    identity. An old deletion can only address the original URI. Take the same
    transaction locks in digest order before inspecting the destination.
    """
    from sqlalchemy import select, text

    ordered, page_size = sorted(entries), 128
    for start in range(0, len(ordered), page_size):
        page = ordered[start:start + page_size]
        if db.get_bind().dialect.name == "postgresql":
            db.execute(
                text(
                    "SELECT pg_advisory_xact_lock(lock_key) "
                    "FROM unnest(CAST(:keys AS bigint[])) AS locks(lock_key)"
                ),
                {"keys": list(dict.fromkeys(_lock_key(key) for key in page))},
            ).all()
        existing = {
            row.hash: row for row in db.scalars(
                select(Blob).where(Blob.hash.in_(page)).execution_options(populate_existing=True)
            )
        }
        for digest in page:
            entry = entries[digest]
            with staged_file(digest) as path:
                with path.open("rb") as stream:
                    actual = hashlib.file_digest(stream, "sha256").hexdigest()
                if actual != digest or path.stat().st_size != entry["size"]:
                    raise HashMismatch(digest)
                uri = _store_file(path, digest, entry["mime"])
                row = existing.get(digest)
                if row is None:
                    row = Blob(hash=digest, mime=entry["mime"], size_bytes=entry["size"])
                    db.add(row)
                row.storage_uri = uri
                for field in ("width", "height", "duration_ms"):
                    if getattr(row, field) is None:
                        setattr(row, field, entry[field])
        db.flush()


def put_file(db, path: Path, mime: str, *, force_store=False, **metadata):
    """Hash and store a disk file with bounded memory on either storage backend."""
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    _write_lock(db, digest)
    existing = db.get(Blob, digest, populate_existing=True)
    if existing:
        for name, value in metadata.items():
            if value is not None and getattr(existing, name, None) is None:
                setattr(existing, name, value)
    from app.storage.lifecycle import blocked

    if existing and blocked(db, existing.storage_uri):
        force_store = True
    if existing and not force_store:
        try:
            with open_range(existing, 0, 1) as stream:
                if stream.read(1):
                    db.flush()
                    return existing
        except (OSError, ValueError):
            pass  # An exact re-upload may repair a missing object, preserving all references.
    uri = _store_file(path, digest, mime)
    from sqlalchemy.dialects.postgresql import insert

    if existing:
        existing.storage_uri = uri
        db.flush()
        return existing
    db.execute(
        insert(Blob)
        .values(hash=digest, storage_uri=uri, mime=mime, size_bytes=path.stat().st_size, **metadata)
        .on_conflict_do_nothing(index_elements=[Blob.hash])
    )
    return db.get(Blob, digest)


@contextmanager
def _open_range(blob, start=0, length=None):
    """Open a bounded range without loading a whole video into process memory."""
    path = Path(blob.storage_uri)
    if path.is_absolute() or path.is_file():
        with path.open("rb") as stream:
            stream.seek(start)
            yield stream
        return
    bucket, object_name = blob.storage_uri.split("/", 1)
    try:
        response = _minio().get_object(bucket, object_name, offset=start, length=length or 0)
    except Exception:
        # Preserve the verified local repair fallback of read_bytes for legacy objects.
        path = Path(settings.fs_storage_dir) / blob.hash[:2] / blob.hash
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != blob.hash:
                raise ValueError("Local repair hash mismatch") from None
            stream.seek(start)
            yield stream
        return
    try:
        yield response
    finally:
        response.close()
        response.release_conn()


# ── MinIO 后端 ──
def _minio():
    global _client
    if _client is None:
        import urllib3
        from minio import Minio

        _client = Minio(
            settings.minio_endpoint,
            access_key=settings.minio_access_key,
            secret_key=settings.minio_secret_key,
            secure=settings.minio_secure,
            http_client=urllib3.PoolManager(timeout=urllib3.Timeout(connect=3, read=20), retries=1),
        )
        if not _client.bucket_exists(settings.minio_bucket):
            _client.make_bucket(settings.minio_bucket)
    return _client


def _store_minio(object_name: str, data: bytes, mime: str) -> str:
    _minio().put_object(
        settings.minio_bucket, object_name, io.BytesIO(data), length=len(data), content_type=mime
    )
    return f"{settings.minio_bucket}/{object_name}"


# ── 文件系统后端 ──
def _store_fs(object_name: str, data: bytes) -> str:
    base = Path(settings.fs_storage_dir)
    path = base / object_name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return str(path)


def put_bytes(
    db: Session, data: bytes, mime: str, *, width=None, height=None, duration_ms=None
) -> Blob:
    """写入二进制,返回 Blob(按内容哈希去重)。"""
    digest = hashlib.sha256(data).hexdigest()
    _write_lock(db, digest)
    existing = db.get(Blob, digest, populate_existing=True)
    if existing is not None:
        # Verified technical metadata may arrive after the same immutable bytes were stored.
        for name, value in {"width": width, "height": height, "duration_ms": duration_ms}.items():
            if value is not None and getattr(existing, name) is None:
                setattr(existing, name, value)
        from app.storage.lifecycle import blocked

        if blocked(db, existing.storage_uri) or (
            settings.storage_backend == "fs" and not Path(existing.storage_uri).is_file()
        ):
            # Never revive a tombstoned physical identity, even if old bytes remain.
            object_name = _object_name(digest)
            existing.storage_uri = (
                _store_fs(object_name, data)
                if settings.storage_backend == "fs"
                else _store_minio(object_name, data, mime)
            )
            db.flush()
        db.flush()
        return existing

    object_name = _object_name(digest)
    if settings.storage_backend == "fs":
        uri = _store_fs(object_name, data)
    else:
        uri = _store_minio(object_name, data, mime)

    from sqlalchemy.dialects.postgresql import insert

    db.execute(
        insert(Blob)
        .values(
            hash=digest,
            storage_uri=uri,
            mime=mime,
            size_bytes=len(data),
            width=width,
            height=height,
            duration_ms=duration_ms,
        )
        .on_conflict_do_nothing(index_elements=[Blob.hash])
    )
    return db.get(Blob, digest)


def _read_bytes(blob: Blob) -> bytes:
    # A verified local CAS copy can survive an unavailable legacy MinIO object.
    local_copy = Path(settings.fs_storage_dir) / blob.hash[:2] / blob.hash
    if local_copy.is_file():
        data = local_copy.read_bytes()
        if hashlib.sha256(data).hexdigest() == blob.hash:
            return data
    # Keep existing objects readable when new writes switch storage backend.
    if Path(blob.storage_uri).is_absolute() or Path(blob.storage_uri).is_file():
        return Path(blob.storage_uri).read_bytes()
    bucket, object_name = blob.storage_uri.split("/", 1)
    response = _minio().get_object(bucket, object_name)
    try:
        return response.read()
    finally:
        response.close()
        response.release_conn()


@contextmanager
def local_file(blob, canceled=lambda: False, *, temp_dir=None):
    from app.storage.lifecycle import reading
    with reading(blob), _local_file(blob, canceled, temp_dir=temp_dir) as path:
        yield path


@contextmanager
def open_range(blob, start=0, length=None):
    from app.storage.lifecycle import reading
    with reading(blob), _open_range(blob, start, length) as stream:
        yield stream


def read_bytes(blob):
    from app.storage.lifecycle import reading
    with reading(blob):
        return _read_bytes(blob)
