"""Immutable physical object identities make delayed deletion receipts safe."""

# ruff: noqa: F811
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from app.models.storage import Blob
from app.storage import cas
from tests.test_media_workflow import studio  # noqa: F401


def test_repair_never_reuses_physical_identity_and_normal_dedupe_keeps_it(studio, tmp_path):
    _, sessions, _ = studio
    data = b"immutable source bytes"
    with sessions() as db:
        first = cas.put_bytes(db, data, "application/octet-stream")
        digest, original = first.hash, first.storage_uri
        db.commit()
    with sessions() as db:
        assert cas.put_bytes(db, data, "application/octet-stream").storage_uri == original
        db.commit()
    source = tmp_path / "repair.bin"
    source.write_bytes(data)
    with sessions() as db:
        repaired = cas.put_file(db, source, "application/octet-stream", force_store=True)
        replacement = repaired.storage_uri
        assert replacement != original and repaired.hash == digest
        db.commit()
    # Simulate a delayed cleanup targeting only its recorded old identity.
    Path(original).unlink()
    with sessions() as db:
        blob = db.get(Blob, digest)
        assert cas.read_bytes(blob) == data
        assert Path(replacement).is_file()
    Path(replacement).unlink()
    with sessions() as db:
        healed = cas.put_bytes(db, data, "application/octet-stream")
        assert healed.storage_uri not in (original, replacement)
        assert cas.read_bytes(healed) == data
        db.commit()


def test_concurrent_duplicate_writes_publish_one_object(studio):
    _, sessions, _ = studio

    def write(_):
        with sessions() as db:
            blob = cas.put_bytes(db, b"shared upload", "application/octet-stream")
            result = (blob.hash, blob.storage_uri)
            db.commit()
            return result

    with ThreadPoolExecutor(max_workers=4) as pool:
        outputs = list(pool.map(write, range(4)))
    assert len(set(outputs)) == 1
    digest, uri = outputs[0]
    assert len(list(Path(uri).parent.glob(digest + ".*"))) == 1


def test_remote_repair_uses_a_distinct_object_key(studio, tmp_path, monkeypatch):
    import io

    from app.core.config import settings

    class Response(io.BytesIO):
        def release_conn(self):
            pass

    class Store:
        def __init__(self):
            self.objects = {}

        def put_object(self, bucket, key, source, length, **kwargs):
            self.objects[(bucket, key)] = source.read(length)

        def get_object(self, bucket, key, offset=0, length=0):
            data = self.objects[(bucket, key)]
            return Response(data[offset : offset + length] if length else data[offset:])

    _, sessions, _ = studio
    store = Store()
    monkeypatch.setattr(settings, "storage_backend", "minio")
    monkeypatch.setattr(cas, "_minio", lambda: store)
    source = tmp_path / "remote.bin"
    source.write_bytes(b"remote repair source")
    with sessions() as db:
        original = cas.put_file(db, source, "application/octet-stream")
        old_uri, digest = original.storage_uri, original.hash
        db.commit()
    with sessions() as db:
        new = cas.put_file(db, source, "application/octet-stream", force_store=True)
        assert new.storage_uri != old_uri
        db.commit()
        del store.objects[tuple(old_uri.split("/", 1))]
        assert cas.read_bytes(db.get(Blob, digest)) == source.read_bytes()


def test_overlapping_replacements_have_ordered_locks_and_keep_original_metadata(studio, tmp_path):
    import hashlib
    from contextlib import nullcontext
    from threading import Barrier

    import pytest

    from tests.test_engineering_graph_batch import queries

    _, sessions, _ = studio
    entries = {}
    for i in range(129):
        data = f"archived bytes {i}".encode()
        key = hashlib.sha256(data).hexdigest()
        (tmp_path / key).write_bytes(data)
        entries[key] = {
            "size": len(data), "mime": "application/octet-stream",
            "width": 32, "height": 32, "duration_ms": None,
        }
    first = next(iter(entries))
    with sessions.begin() as db:
        existing = cas.put_bytes(
            db, (tmp_path / first).read_bytes(), "application/octet-stream", width=16
        )
        initial = existing.storage_uri

    def stage(digest):
        return nullcontext(tmp_path / digest)

    start = Barrier(2)

    def publish(reverse):
        totals = {}
        order = dict(sorted(entries.items(), reverse=reverse))
        with sessions.begin() as db:
            start.wait(timeout=60)
            with queries(db, totals, "replace") as sql:
                cas.replace_files(db, order, stage)
            assert sum("pg_advisory_xact_lock" in q for q in sql) == 2
            assert totals["replace"] <= 8
            return db.get(Blob, first).storage_uri

    with ThreadPoolExecutor(max_workers=2) as pool:
        replacements = set(pool.map(publish, [True, False]))
    assert len(replacements) == 2 and initial not in replacements
    Path(initial).unlink()
    with sessions() as db:
        final = db.get(Blob, first)
        assert final.storage_uri in replacements
        assert (final.width, final.height) == (16, 32)
        assert cas.read_bytes(final) == (tmp_path / first).read_bytes()
        current = final.storage_uri
    (tmp_path / first).write_bytes(b"changed")
    with pytest.raises(cas.HashMismatch), sessions.begin() as db:
        cas.replace_files(db, {first: entries[first]}, stage)
    with sessions() as db:
        assert db.get(Blob, first).storage_uri == current
