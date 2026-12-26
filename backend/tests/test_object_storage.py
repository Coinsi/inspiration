"""Local-only provider contracts. Opt in to real RustFS with RUSTFS_TEST_BINARY."""

# ruff: noqa: F811

import hashlib
import os
import secrets
import socket
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit

import pytest
from pydantic import ValidationError

from app import maintenance
from app.core import health
from app.core.config import Settings, settings
from app.models.identity import Membership
from app.models.storage import Blob
from app.storage import cas, garbage_collection
from app.storage.object_store import ObjectRef, OSSStore, StorageError, locate, probe_storage
from tests.oss_loopback import serve_oss
from tests.test_media_workflow import changing_video, studio  # noqa: F401


@pytest.fixture(scope="module")
def rustfs_server(tmp_path_factory):
    binary = os.environ.get("RUSTFS_TEST_BINARY")
    if not binary:
        pytest.skip("Set RUSTFS_TEST_BINARY to a local RustFS executable")
    directory = tmp_path_factory.mktemp("rustfs")
    volume = directory / "data"
    volume.mkdir()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        host, port = sock.getsockname()
    endpoint = f"{host}:{port}"
    access_id, secret = secrets.token_hex(8), secrets.token_hex(24)
    env = {
        k: v
        for k, v in os.environ.items()
        if k.upper() in ("PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR")
    }
    env.update(
        RUSTFS_ACCESS_KEY=access_id,
        RUSTFS_SECRET_KEY=secret,
        RUSTFS_CONSOLE_ENABLE="false",
        RUSTFS_OBS_LOG_DIRECTORY=str(directory / "logs"),
    )
    with (directory / "server.log").open("wb") as log:
        server = subprocess.Popen(
            [str(Path(binary).resolve()), "server", "--address", endpoint, str(volume)],
            cwd=directory,
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        try:
            deadline = time.monotonic() + 40
            while time.monotonic() < deadline:
                if server.poll() is not None:
                    pytest.fail(f"RustFS exited during startup. Check {directory / 'server.log'}")
                try:
                    with socket.create_connection((host, port), timeout=0.5):
                        break
                except OSError:
                    time.sleep(0.1)
            else:
                pytest.fail("Timed out waiting for the isolated RustFS server")
            yield endpoint, access_id, secret
        finally:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()


@pytest.fixture
def rustfs(rustfs_server, monkeypatch):
    endpoint, access_id, secret = rustfs_server
    monkeypatch.setattr(settings, "storage_backend", "rustfs")
    monkeypatch.setattr(settings, "rustfs_endpoint", endpoint)
    monkeypatch.setattr(settings, "rustfs_access_key", access_id)
    monkeypatch.setattr(settings, "rustfs_secret_key", secret)
    monkeypatch.setattr(settings, "rustfs_bucket", "qa-rustfs")
    monkeypatch.setattr(settings, "rustfs_secure", False)


def test_unknown_backend_and_invalid_config_fail_closed(monkeypatch):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, storage_backend="rsutfs")
    monkeypatch.setattr(settings, "storage_backend", "rustfs")
    monkeypatch.setattr(settings, "rustfs_access_key", "")
    with pytest.raises(StorageError):
        health.storage_ready()
    monkeypatch.setattr(settings, "storage_backend", "oss")
    monkeypatch.setattr(settings, "oss_bucket", "")
    with pytest.raises(StorageError):
        health.storage_ready()
    monkeypatch.setattr(settings, "oss_bucket", "test-bucket")
    monkeypatch.setattr(settings, "oss_access_key_id", "test")
    monkeypatch.setattr(settings, "oss_access_key_secret", "test-secret")
    monkeypatch.setattr(settings, "oss_region", "cn-hangzhou")
    monkeypatch.setattr(settings, "oss_endpoint", "http://insecure.invalid")
    with pytest.raises(StorageError, match="HTTPS"):
        health.storage_ready()


@pytest.mark.parametrize("backend", ["oss", "rustfs", "minio"])
def test_captured_delete_requires_the_original_bucket_and_exact_cas_key(backend, monkeypatch):
    digest = "1" * 64
    key = f"11/{digest}.{'f' * 32}"
    monkeypatch.setattr(settings, f"{backend}_bucket", "correct-bucket")
    ref = ObjectRef(backend, "correct-bucket", key)
    assert locate(ref.uri) == ref
    if backend == "minio":
        assert ref.uri == f"correct-bucket/{key}"
    invalid = [
        ref.uri.replace("correct-bucket", "other-bucket"),
        ref.uri.replace("11/", "11/../"),
        ref.uri.replace("11/", "22/"),
        ref.uri + ".unknown",
        "unknown://correct-bucket/" + key,
    ]
    monkeypatch.setattr(cas, "_store", lambda _: pytest.fail("Must not reach any storage client"))
    for uri in invalid:
        with pytest.raises(ValueError):
            garbage_collection.delete_object(SimpleNamespace(storage_uri=uri, blob_hash=digest))


def test_filesystem_and_verified_minio_fallback_respect_exact_range(tmp_path, monkeypatch):
    payload = bytes(range(256)) * 1234
    digest = hashlib.sha256(payload).hexdigest()
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(settings, "minio_bucket", "shared")
    monkeypatch.setattr(settings, "fs_storage_dir", "shared")
    monkeypatch.setattr(settings, "storage_gc_enabled", False)
    legacy = f"shared/{digest[:2]}/{digest}.{'1' * 32}"
    assert locate(legacy).backend == "minio"

    def unavailable():
        raise StorageError("offline")

    monkeypatch.setattr(cas, "_minio", unavailable)
    local = tmp_path / "shared" / digest[:2] / digest
    local.parent.mkdir(parents=True)
    local.write_bytes(payload)
    for uri in (legacy, str(local)):
        blob = SimpleNamespace(storage_uri=uri, hash=digest, size_bytes=len(payload))
        with cas.open_range(blob, 127, 9000) as stream:
            assert stream.read(1) == payload[127:128]
            assert stream.read() == payload[128:9127]
            assert not stream.read(1)
    local.write_bytes(b"corrupt")
    with (
        pytest.raises(StorageError, match="offline"),
        cas.open_range(SimpleNamespace(storage_uri=legacy, hash=digest), 1, 3),
    ):
        pytest.fail("An invalid fallback must not hide a remote failure")


def _check_io(backend, tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "storage_gc_enabled", False)
    probe_storage()
    assert health.storage_ready()
    payload = b"CAS data \x00 \xff" * 1024
    digest = hashlib.sha256(payload).hexdigest()
    uri = cas._store_bytes(digest, payload, "application/octet-stream")
    assert uri.startswith(f"{backend}://qa-{backend}/{digest[:2]}/{digest}.")
    blob = SimpleNamespace(storage_uri=uri, hash=digest, size_bytes=len(payload))
    monkeypatch.setattr(settings, "storage_backend", "fs")
    monkeypatch.setattr(settings, "fs_storage_dir", str(tmp_path / "fs"))
    assert cas.read_bytes(blob) == payload
    with cas.open_range(blob, 7, 21) as stream:
        assert stream.read() == payload[7:28]
    with cas.open_range(blob, 100) as stream:
        assert stream.read() == payload[100:]
    with cas.open_range(blob, 1, 0) as stream:
        assert stream.read() == b""
    with cas.local_file(blob, temp_dir=tmp_path) as path:
        assert path.read_bytes() == payload
    assert not path.exists()
    receipt = SimpleNamespace(storage_uri=uri, blob_hash=digest)
    garbage_collection.delete_object(receipt)
    garbage_collection.delete_object(receipt)
    with pytest.raises(FileNotFoundError):
        cas.read_bytes(blob)


def test_real_rustfs(rustfs, tmp_path, monkeypatch):
    _check_io("rustfs", tmp_path, monkeypatch)


def test_rustfs_multipart_file_and_range_across_parts(rustfs, tmp_path):
    payload = bytes(range(256)) * 40960 + b"tail"
    source = tmp_path / "large.bin"
    source.write_bytes(payload)
    digest = hashlib.sha256(payload).hexdigest()
    uri = cas._store_file(source, digest, "application/octet-stream")
    blob = SimpleNamespace(storage_uri=uri, hash=digest, size_bytes=len(payload))
    boundary = 5 * 1024 * 1024
    with cas.open_range(blob, boundary - 7, 16) as stream:
        assert stream.read() == payload[boundary - 7 : boundary + 9]
    with cas.local_file(blob, temp_dir=tmp_path) as path:
        assert path.stat().st_size == len(payload)


@pytest.fixture
def oss(monkeypatch):
    with serve_oss() as state:
        monkeypatch.setattr(settings, "storage_backend", "oss")
        monkeypatch.setattr(settings, "oss_endpoint", state.endpoint)
        monkeypatch.setattr(settings, "oss_region", "cn-hangzhou")
        monkeypatch.setattr(settings, "oss_bucket", "qa-oss")
        monkeypatch.setattr(settings, "oss_access_key_id", "local")
        monkeypatch.setattr(settings, "oss_access_key_secret", "local-secret")
        monkeypatch.setattr(settings, "oss_security_token", "testing-only")
        yield state


@pytest.mark.parametrize(
    ("endpoint", "host"),
    [
        ("", "qa-oss.oss-cn-hangzhou.aliyuncs.com"),
        ("oss-cn-hangzhou-internal.aliyuncs.com", "qa-oss.oss-cn-hangzhou-internal.aliyuncs.com"),
    ],
)
def test_oss_regional_address_offline(oss, endpoint, host, monkeypatch):
    import alibabacloud_oss_v2 as sdk

    # Exercise the SDK's real virtual-host URL selection without sending a request.
    monkeypatch.setattr(settings, "oss_endpoint", endpoint)
    monkeypatch.setattr(settings, "oss_security_token", "")
    signed = OSSStore().client.presign(sdk.GetObjectRequest(bucket="qa-oss", key="ab/file"))
    url = urlsplit(signed.url)
    assert (url.scheme, url.netloc, url.path) == ("https", host, "/ab/file")
    assert not oss.requests


def test_oss_protocol(oss, tmp_path, monkeypatch):
    _check_io("oss", tmp_path, monkeypatch)
    assert list(oss.types.values()) == ["application/octet-stream"]
    assert [h["Range"] for _, _, _, h in oss.requests if "Range" in h] == [
        "bytes=7-27",
        "bytes=100-",
    ]
    assert not oss.objects


def test_oss_readiness_fails_on_forbidden_and_does_not_expose_credential_errors(oss):
    oss.deny = True
    with pytest.raises(StorageError, match="403") as error:
        health.storage_ready()
    assert "private details" not in str(error.value)
    assert [r[0] for r in oss.requests] == ["GET"]


def test_oss_rejects_ignored_range(oss):
    oss.ignore_range = True
    data = b"before-after"
    digest = hashlib.sha256(data).hexdigest()
    uri = cas._store_bytes(digest, data, "video/mp4")
    blob = SimpleNamespace(storage_uri=uri, hash=digest, size_bytes=len(data))
    with pytest.raises(StorageError), cas.open_range(blob, 7, 5):
        pytest.fail("must not stream wrong bytes")


@pytest.mark.parametrize("fail", [False, True])
def test_oss_multipart_disk_upload_and_abort(oss, tmp_path, fail):
    source = tmp_path / "video.mp4"
    data = bytes(range(256)) * 32768 + b"last part"
    source.write_bytes(data)
    digest = hashlib.sha256(data).hexdigest()
    oss.fail_part = fail
    if fail:
        with pytest.raises(StorageError):
            cas._store_file(source, digest, "video/mp4")
        assert oss.aborted and not oss.completed and not oss.objects and not oss.parts
        return
    uri = cas._store_file(source, digest, "video/mp4")
    ref = locate(uri)
    assert oss.completed == [[1, 2]]
    assert oss.objects[ref.key] == data
    assert oss.types[ref.key] == "video/mp4"
    blob = SimpleNamespace(storage_uri=uri, hash=digest, size_bytes=len(data))
    with cas.open_range(blob) as stream:
        assert stream.read(1) == data[:1]
        assert stream.read(256 * 1024) == data[1 : 256 * 1024 + 1]
        assert stream.read() == data[256 * 1024 + 1 :]
        assert not stream.read(1)


@pytest.mark.parametrize("backend", ["oss", "rustfs"])
def test_import_range_reuse_and_repair_after_switch(
    studio,
    request,
    backend,
    tmp_path,
    monkeypatch,
):
    client, sessions, ids = studio
    with sessions() as db:
        legacy = cas.put_bytes(db, b"local original", "text/plain")
        original_hash = legacy.hash
        db.commit()
    service = request.getfixturevalue(backend)
    root = f"/api/v1/projects/{ids['project']}"
    data = "第一章 雨夜\n桥下的灯。\n第二章 归途\n天亮了。".encode("utf-8-sig")
    digest = hashlib.sha256(data).hexdigest()
    result = client.post(root + "/novels/import", files={"file": ("book.txt", data, "text/plain")})
    assert result.status_code == 200, result.text
    novel = client.get(root + "/novels/" + result.json()["id"]).json()
    assert len(novel["chapters"]) == 2
    with sessions() as db:
        assert cas.read_bytes(db.get(Blob, original_hash)) == b"local original"
        uri = db.get(Blob, digest).storage_uri
        assert uri.startswith(f"{backend}://qa-{backend}/")
    path = tmp_path / "same.txt"
    path.write_bytes(data)
    monkeypatch.setattr(settings, "storage_backend", "fs")
    url = root + "/blobs/" + digest
    assert client.get(url).content == data
    segment = client.get(url, headers={"Range": "bytes=3-16"})
    assert segment.status_code == 206 and segment.content == data[3:17]
    assert segment.headers["content-range"] == f"bytes 3-16/{len(data)}"
    other_url = f"/api/v1/projects/{ids['other']}/blobs/{digest}"
    assert client.get(other_url).status_code == 403
    with sessions() as db:
        db.add(Membership(project_id=ids["other"], user_id=ids["user"], role="admin"))
        db.commit()
    assert client.get(other_url).status_code == 404
    with sessions() as db:
        assert cas.put_bytes(db, data, "text/plain").storage_uri == uri
        assert cas.put_file(db, path, "text/plain").storage_uri == uri
        if backend == "oss":
            service.deny = True
            with pytest.raises(StorageError, match="403"):
                cas.put_file(db, path, "text/plain")
            assert db.get(Blob, digest).storage_uri == uri
            service.deny = False
        garbage_collection.delete_object(SimpleNamespace(storage_uri=uri, blob_hash=digest))
        replacement = cas.put_file(db, path, "text/plain")
        assert Path(replacement.storage_uri).is_file()
        db.commit()
    assert client.get(url).content == data


@pytest.mark.parametrize("backend", ["oss", "rustfs"])
def test_video_upload_probe_and_seek(studio, changing_video, request, backend):
    client, sessions, ids = studio
    request.getfixturevalue(backend)
    root = f"/api/v1/projects/{ids['project']}"
    response = client.post(
        f"{root}/media/shot/{ids['shot']}/upload",
        files={"file": ("source.mp4", changing_video, "video/mp4")},
    )
    assert response.status_code == 200, response.text
    video = response.json()
    digest = video["output_blob_hash"]
    with sessions() as db:
        assert db.get(Blob, digest).storage_uri.startswith(f"{backend}://qa-{backend}/")
    info = client.get(f"{root}/generations/{video['id']}/video-info")
    assert info.status_code == 200 and info.json()["duration_ms"] == 2000
    url = root + "/blobs/" + digest
    original = client.get(url).content
    assert hashlib.sha256(original).hexdigest() == digest
    assert client.get(url, headers={"Range": "bytes=-127"}).content == original[-127:]
    assert client.get(url, headers={"Range": "bytes=128-1023"}).content == original[128:1024]


def test_mixed_inventory_routes_legacy_objects_and_distinct_buckets(
    studio,
    rustfs,
    oss,
    monkeypatch,
    tmp_path,
):
    _, sessions, _ = studio
    # Use a separate bucket on this test's RustFS for the legacy MinIO S3 protocol.
    for suffix in ("endpoint", "access_key", "secret_key", "secure"):
        monkeypatch.setattr(settings, f"minio_{suffix}", getattr(settings, f"rustfs_{suffix}"))
    monkeypatch.setattr(settings, "minio_bucket", "qa-legacy")
    monkeypatch.setattr(maintenance, "SessionLocal", sessions)
    objects = {}
    with sessions() as db:
        for backend in ("fs", "minio", "rustfs", "oss"):
            monkeypatch.setattr(settings, "storage_backend", backend)
            payload = f"written with {backend}".encode()
            blob = cas.put_bytes(db, payload, "application/octet-stream")
            objects[backend] = (blob.hash, blob.storage_uri, payload)
        db.commit()
    assert objects["minio"][1].startswith("qa-legacy/")
    assert len(oss.objects) == 1
    assert maintenance.audit_storage() == {"checked": 4, "ok": 4, "problems": []}
    monkeypatch.setattr(settings, "storage_backend", "minio")
    with sessions() as db:
        for digest, uri, payload in objects.values():
            assert cas.read_bytes(db.get(Blob, digest)) == payload
            assert cas.put_bytes(db, payload, "application/octet-stream").storage_uri == uri
    assert maintenance.audit_storage()["ok"] == 4
    # Exercise real backup copies from all providers without dumping a local database.
    monkeypatch.setattr(maintenance, "engine", sessions.kw["bind"])
    target = tmp_path / "backup"
    maintenance.backup(
        target,
        dump_database=lambda program, options, dest: dest.write_bytes(b"test dump"),
    )
    assert maintenance.verify(target)["status"] == "verified"
    for digest, _, payload in objects.values():
        assert (target / "objects" / digest[:2] / digest).read_bytes() == payload
