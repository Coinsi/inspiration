"""Content-addressed storage. Writes select a backend, reads follow the stored URI."""

import hashlib
import io
import os
import shutil
import tempfile
import uuid
from contextlib import ExitStack, contextmanager
from pathlib import Path

from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.storage import Blob
from app.storage.object_store import ObjectRef, OSSStore, S3Store, bucket_for, locate, s3_client


def _minio():
    return s3_client("minio")


def _store(backend: str) -> S3Store | OSSStore:
    if backend == "oss":
        return OSSStore()
    return S3Store(_minio() if backend == "minio" else s3_client(backend))


def object_storage_ready():
    backend = settings.storage_backend
    return _store(backend).ready(bucket_for(backend))


def _upload(object_name, source, length, mime):
    backend = settings.storage_backend
    ref = ObjectRef(backend, bucket_for(backend), object_name)
    _store(backend).put(ref, source, length, mime)
    return ref.uri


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
    path = locate(blob.storage_uri)
    if isinstance(path, Path):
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
            uri = _upload(object_name, source, path.stat().st_size, mime)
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
    """Hash and store a disk file with bounded memory on any configured storage backend."""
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
            with open_range(existing, 0, 1 if existing.size_bytes else None) as stream:
                if stream.read(1) or not existing.size_bytes:
                    db.flush()
                    return existing
        except FileNotFoundError:
            pass  # A missing key can be repaired. Outages and access failures must propagate.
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


class _FileRange(io.RawIOBase):
    """Keep filesystem reads bounded like an object store Range response."""

    def __init__(self, source, length):
        self.source = source
        self.remaining = length

    def readable(self):
        return True

    def readinto(self, buffer):
        if not self.remaining:
            return 0
        count = self.source.readinto(memoryview(buffer)[:self.remaining])
        self.remaining -= count
        return count


@contextmanager
def _open_range(blob, start=0, length=None):
    """Open a range without loading a whole video into process memory."""
    if start < 0 or (length is not None and length < 0):
        raise ValueError("Invalid byte range")
    if length == 0:
        with io.BytesIO() as empty:
            yield empty
        return
    location = locate(blob.storage_uri)
    with ExitStack() as stack:
        if isinstance(location, Path):
            stream = stack.enter_context(location.open("rb"))
        else:
            try:
                store = _store(location.backend)
                stream = stack.enter_context(store.open(location, start, length))
            except (OSError, RuntimeError, ValueError):
                # Only a verified pre-migration copy may recover a legacy MinIO read.
                if location.backend != "minio":
                    raise
                local = Path(settings.fs_storage_dir) / blob.hash[:2] / blob.hash
                if not local.is_file():
                    raise
                stream = stack.enter_context(local.open("rb"))
                if hashlib.file_digest(stream, "sha256").hexdigest() != blob.hash:
                    raise
            else:
                yield stream
                return
        stream.seek(start)
        if length is not None:
            stream = stack.enter_context(io.BufferedReader(_FileRange(stream, length)))
        yield stream


def _store_bytes(digest: str, data: bytes, mime: str) -> str:
    object_name = _object_name(digest)
    if settings.storage_backend == "fs":
        path = (Path(settings.fs_storage_dir) / object_name).resolve()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return str(path)
    with io.BytesIO(data) as source:
        return _upload(object_name, source, len(data), mime)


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

        location = locate(existing.storage_uri)
        if blocked(db, existing.storage_uri) or (
            isinstance(location, Path) and not location.is_file()
        ):
            # Never revive a tombstoned physical identity, even if old bytes remain.
            existing.storage_uri = _store_bytes(digest, data, mime)
        db.flush()
        return existing

    uri = _store_bytes(digest, data, mime)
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
    if "://" not in blob.storage_uri:
        # A verified local CAS copy can survive an unavailable legacy MinIO object.
        local_copy = Path(settings.fs_storage_dir) / blob.hash[:2] / blob.hash
        if local_copy.is_file():
            data = local_copy.read_bytes()
            if hashlib.sha256(data).hexdigest() == blob.hash:
                return data
    with _open_range(blob) as stream:
        return stream.read()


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
