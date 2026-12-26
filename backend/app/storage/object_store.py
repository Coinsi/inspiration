"""Storage addresses and provider-specific I/O for the content-addressed store."""

import io
import os
import re
from contextlib import closing, contextmanager
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from urllib.parse import urlsplit

import urllib3
from minio import Minio
from minio.error import MinioException, S3Error

from app.core.config import settings

# Consumers of optional media previews can degrade gracefully without importing SDKs.
# This includes pre-adapter S3 streams as well as normalized storage failures.
READ_ERRORS = (OSError, MinioException, urllib3.exceptions.HTTPError)


class StorageError(OSError):
    """A storage failure that may be shown without leaking credentials or signed URLs."""


@dataclass(frozen=True)
class ObjectRef:
    backend: str
    bucket: str
    key: str

    @property
    def uri(self) -> str:
        # The original format is part of backups and outstanding deletion receipts.
        prefix = "" if self.backend == "minio" else f"{self.backend}://"
        return f"{prefix}{self.bucket}/{self.key}"


def locate(uri: str) -> Path | ObjectRef:
    """Route by durable identity, never by today's write configuration."""
    backend, scheme, address = uri.partition("://")
    if not scheme:
        path = Path(uri)
        # Early filesystem installs could also store a relative path. A missing
        # directory named like the MinIO bucket must not shadow its objects.
        if (
            path.is_absolute()
            or "/" not in uri
            or path.is_file()
            or (
                not uri.startswith(f"{settings.minio_bucket}/")
                and Path(settings.fs_storage_dir) != Path(".")
                and path.is_relative_to(settings.fs_storage_dir)
            )
        ):
            return path
        backend, address = "minio", uri
    elif backend not in ("rustfs", "oss"):
        raise ValueError("Unsupported object storage URI")
    bucket, _, key = address.partition("/")
    if (
        not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]*", bucket)
        or "\\" in key
        or any(part in ("", ".", "..") for part in key.split("/"))
    ):
        raise ValueError("Invalid object storage URI")
    return ObjectRef(backend, bucket, key)


def bucket_for(backend: str) -> str:
    if backend == "minio":
        return settings.minio_bucket
    if backend == "rustfs":
        return settings.rustfs_bucket
    if backend == "oss":
        return settings.oss_bucket
    raise ValueError("Unsupported object storage backend")


@contextmanager
def _s3_errors():
    try:
        yield
    except (MinioException, urllib3.exceptions.HTTPError) as exc:
        if isinstance(exc, S3Error) and exc.code == "NoSuchKey":
            raise FileNotFoundError("素材文件不存在") from None
        if isinstance(exc, S3Error) and re.fullmatch(r"[A-Za-z0-9]{1,64}", exc.code or ""):
            raise StorageError(f"S3 存储请求失败 ({exc.code})") from None
        raise StorageError(f"S3 存储请求失败 ({type(exc).__name__})") from None


@lru_cache(maxsize=8)
def _s3_client(pid, endpoint, access_key, secret_key, secure, create_bucket):
    # Connection pools must not be inherited across worker forks.
    if not all((endpoint, access_key, secret_key)):
        raise StorageError("请配置对象存储地址和访问凭据")
    with _s3_errors():
        client = Minio(
            endpoint,
            access_key=access_key,
            secret_key=secret_key,
            secure=secure,
            http_client=urllib3.PoolManager(timeout=urllib3.Timeout(connect=3, read=20), retries=1),
        )
        if create_bucket and not client.bucket_exists(create_bucket):
            try:
                client.make_bucket(create_bucket)
            except S3Error as exc:
                # Another worker may have initialized the same bucket.
                if exc.code != "BucketAlreadyOwnedByYou":
                    raise
        return client


def s3_client(backend: str, *, initialize=True):
    if backend not in ("minio", "rustfs"):
        raise ValueError("Unsupported S3 backend")
    return _s3_client(
        os.getpid(),
        getattr(settings, f"{backend}_endpoint"),
        getattr(settings, f"{backend}_access_key"),
        getattr(settings, f"{backend}_secret_key"),
        getattr(settings, f"{backend}_secure"),
        bucket_for(backend) if initialize and settings.storage_backend == backend else None,
    )


class S3Store:
    def __init__(self, client):
        self.client = client

    def ready(self, bucket):
        with _s3_errors():
            return self.client.bucket_exists(bucket)

    def put(self, ref, source, length, mime):
        with _s3_errors():
            self.client.put_object(ref.bucket, ref.key, source, length=length, content_type=mime)

    @contextmanager
    def open(self, ref, start, length):
        params = {"offset": start, "length": length or 0} if start or length else {}
        with _s3_errors():
            response = self.client.get_object(ref.bucket, ref.key, **params)
            try:
                yield response
            finally:
                response.close()
                response.release_conn()

    def remove(self, ref):
        with _s3_errors():
            self.client.remove_object(ref.bucket, ref.key)


@lru_cache(maxsize=4)
def _oss_client(pid, region, endpoint, access_id, access_secret, token):
    import alibabacloud_oss_v2 as oss

    if not (re.fullmatch(r"[a-z0-9-]+", region) and access_id and access_secret):
        raise StorageError("请配置阿里云 OSS 地域和访问凭据")
    cfg = oss.config.load_default()
    cfg.region = region
    cfg.credentials_provider = oss.credentials.StaticCredentialsProvider(
        access_id, access_secret, token or None
    )
    cfg.connect_timeout = 3
    cfg.readwrite_timeout = 30
    cfg.retry_max_attempts = 3
    if endpoint:
        if "://" not in endpoint:
            endpoint = "https://" + endpoint
        url = urlsplit(endpoint)
        loopback = url.hostname in ("127.0.0.1", "localhost", "::1")
        if (
            not url.hostname
            or url.username is not None
            or url.path not in ("", "/")
            or url.query
            or url.fragment
            or (url.scheme != "https" and not (url.scheme == "http" and loopback))
        ):
            raise StorageError("请填写不含桶名和路径的 OSS HTTPS 地址")
        cfg.endpoint = endpoint.rstrip("/")
        cfg.use_path_style = loopback
    return oss.Client(cfg)


@contextmanager
def _oss_errors():
    from alibabacloud_oss_v2 import exceptions

    try:
        yield
    except exceptions.BaseError as exc:
        cause = exc.unwrap() if isinstance(exc, exceptions.OperationError) else exc
        if isinstance(cause, exceptions.ServiceError):
            if cause.code == "NoSuchKey":
                raise FileNotFoundError("素材文件不存在") from None
            raise StorageError(f"OSS 存储请求失败 (HTTP {cause.status_code})") from None
        raise StorageError(f"OSS 存储请求失败 ({type(cause).__name__})") from None


class _OSSReader(io.RawIOBase):
    """Adapt OSS iter_bytes to read(size), retaining at most one input block."""

    def __init__(self, body):
        self.chunks = iter(body.iter_bytes(block_size=64 * 1024))
        self.pending = memoryview(b"")

    def readable(self):
        return True

    def readinto(self, buffer):
        while not self.pending:
            try:
                self.pending = memoryview(next(self.chunks))
            except StopIteration:
                return 0
            except OSError:
                raise StorageError("OSS 素材读取中断") from None
        size = min(len(buffer), len(self.pending))
        buffer[:size] = self.pending[:size]
        self.pending = self.pending[size:]
        return size


class OSSStore:
    """Use native OSS V4 signing, multipart uploads and streamed response bodies."""

    def __init__(self):
        if not settings.oss_bucket:
            raise StorageError("请配置阿里云 OSS 存储桶")
        self.client = _oss_client(
            os.getpid(),
            settings.oss_region,
            settings.oss_endpoint,
            settings.oss_access_key_id,
            settings.oss_access_key_secret,
            settings.oss_security_token,
        )

    def ready(self, bucket):
        import alibabacloud_oss_v2 as oss

        # is_bucket_exist also returns True on AccessDenied. Require an authorized probe.
        with _oss_errors():
            result = self.client.get_bucket_info(oss.GetBucketInfoRequest(bucket=bucket))
            return result.status_code == 200

    def put(self, ref, source, length, mime):
        import alibabacloud_oss_v2 as oss

        with _oss_errors():
            request = oss.PutObjectRequest(bucket=ref.bucket, key=ref.key, content_type=mime)
            self.client.uploader(part_size=8 * 1024 * 1024, parallel_num=2).upload_from(
                request, source
            )

    @contextmanager
    def open(self, ref, start, length):
        import alibabacloud_oss_v2 as oss

        request = oss.GetObjectRequest(bucket=ref.bucket, key=ref.key)
        if start or length:
            end = "" if length is None else start + length - 1
            request.range_header = f"bytes={start}-{end}"
            request.range_behavior = "standard"
        with _oss_errors():
            result = self.client.get_object(request)
            with closing(result.body):
                if request.range_header and (
                    result.status_code != 206
                    or not (result.content_range or "").startswith(f"bytes {start}-")
                    or (
                        length is not None
                        and result.content_length is not None
                        and result.content_length > length
                    )
                ):
                    raise StorageError("OSS 未按请求返回素材片段")
                with io.BufferedReader(_OSSReader(result.body), buffer_size=64 * 1024) as stream:
                    yield stream

    def remove(self, ref):
        import alibabacloud_oss_v2 as oss

        with _oss_errors():
            self.client.delete_object(oss.DeleteObjectRequest(bucket=ref.bucket, key=ref.key))


def probe_storage():
    """Local launcher preflight. Never create buckets or start another provider."""
    backend = settings.storage_backend
    if backend == "fs":
        return
    bucket = bucket_for(backend)
    if backend == "oss":
        if not OSSStore().ready(bucket):
            raise StorageError("阿里云 OSS 存储桶不可用")
    else:
        # S3 installations can initialize a new bucket on first use.
        S3Store(s3_client(backend, initialize=False)).ready(bucket)
