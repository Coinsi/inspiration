"""Actual decode/stream acceptance and durable restart-safe validation receipts."""

# ruff: noqa: F811
import copy
import io
import json
import uuid
from pathlib import Path

import pytest
from PIL import Image
from sqlalchemy import select

from app.core.errors import Forbidden
from app.models.generation import Generation, GenerationJob
from app.models.identity import Membership
from app.models.storage import Blob
from app.modules.generation import media_engine
from app.modules.harness import technical_validation as validation
from app.storage import cas
from tests.test_harness_editing_tools import ctx, png, sound, source
from tests.test_media_workflow import studio  # noqa: F401


@pytest.fixture(autouse=True)
def cache(monkeypatch):
    from collections import OrderedDict

    monkeypatch.setattr(validation, "_CACHE", OrderedDict())


def video(path, *, audio=True, seconds=1):
    args = ["-f", "lavfi", "-i", f"testsrc=size=160x90:rate=24:duration={seconds}"]
    if audio:
        args += [
            "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}",
            "-c:a", "aac", "-shortest",
        ]
    media_engine.run(
        [*args, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(path)]
    )
    return path.read_bytes()


@pytest.mark.parametrize("kind", ["image", "audio", "video"])
def test_real_full_validation_and_persistent_cache_across_restart(
    studio, tmp_path, monkeypatch, kind
):
    _, sessions, ids = studio
    data = (
        png("red")
        if kind == "image"
        else sound(1)
        if kind == "audio"
        else video(tmp_path / "clip.mp4")
    )
    ref = source(sessions, ids, data, kind, duration_ms=1000 if kind != "image" else None)
    with sessions() as db:
        receipt = validation.validate_output(db, ctx(db, ids), ref)
        assert receipt["status"] == "passed", receipt
        assert receipt["technical_ready"] and receipt["coverage"]["full_decode"]
        assert receipt["coverage"]["hash_bytes"] == len(data)
        assert receipt["cache_hit"] is False and "creative_quality" in receipt["unassessed"]
        assert receipt["validator_version"] == validation.VALIDATOR_VERSION
        assert "storage_uri" not in json.dumps(receipt)
        generation = db.get(Generation, uuid.UUID(ref["id"]))
        stored = db.get(GenerationJob, generation.job_id).cost_raw[validation.CACHE_KEY][
            ref["expected_blob_hash"]
        ]
        assert stored == receipt
        db.commit()
    validation._CACHE.clear()

    def unexpected_decode(*args, **kwargs):
        raise AssertionError("verified immutable bytes should not be decoded again")

    monkeypatch.setattr(validation, "_validate", unexpected_decode)
    with sessions() as db:
        cached = validation.validate_output(db, ctx(db, ids), ref)
        assert cached["status"] == "passed" and cached["cache_hit"]
        assert validation.cached_validation(db, ctx(db, ids), ref)["cache_hit"]


@pytest.mark.parametrize("kind", ["image", "audio", "video"])
def test_corrupt_output_with_valid_cas_record_cannot_be_delivered(studio, kind):
    _, sessions, ids = studio
    ref = source(
        sessions,
        ids,
        b"this is not decodable media",
        kind,
        duration_ms=1000 if kind != "image" else None,
    )
    with sessions() as db:
        receipt = validation.validate_output(db, ctx(db, ids), ref)
        assert receipt["status"] == "failed" and not receipt["technical_ready"]
        assert receipt["error"]["code"] == "DECODE_FAILED"
        assert receipt["coverage"]["full_decode"] is False


def test_truncated_faststart_video_and_wrong_stream_are_not_success(studio, tmp_path):
    _, sessions, ids = studio
    data = video(tmp_path / "good.mp4")
    truncated = source(sessions, ids, data[: int(len(data) * 0.65)], "video", duration_ms=1000)
    wrong_stream = source(sessions, ids, sound(1), "video", duration_ms=1000)
    with sessions() as db:
        first = validation.validate_output(db, ctx(db, ids), truncated)
        assert first["status"] == "failed", first
        assert first["error"]["code"] in {"DECODE_FAILED", "INCOMPLETE_DECODE"}
        second = validation.validate_output(db, ctx(db, ids), wrong_stream)
        assert second["status"] == "failed" and second["error"]["code"] == "MISSING_STREAM"


def test_declared_duration_dimensions_and_required_audio_must_match(studio, tmp_path):
    _, sessions, ids = studio
    ref = source(
        sessions, ids, video(tmp_path / "silent.mp4", audio=False), "video", duration_ms=1000
    )
    with sessions() as db:
        for expected in ({"duration_ms": 2000}, {"width": 320}, {"has_audio": True}):
            receipt = validation.validate_output(db, ctx(db, ids), ref, expected=expected)
            assert receipt["status"] == "failed", receipt
            assert receipt["error"]["code"] == "EXPECTATION_MISMATCH"
        passed = validation.validate_output(
            db, ctx(db, ids), ref, expected={"duration_ms": 1000, "width": 160, "height": 90}
        )
        assert passed["status"] == "passed", passed
        assert passed["coverage"]["streams_checked"] == ["video"]


def test_changed_physical_bytes_and_cas_repair_invalidate_prior_pass(studio, tmp_path):
    _, sessions, ids = studio
    data = png("blue")
    ref = source(sessions, ids, data)
    with sessions() as db:
        receipt = validation.validate_output(db, ctx(db, ids), ref)
        assert receipt["status"] == "passed"
        blob = db.get(Blob, ref["expected_blob_hash"])
        path = Path(blob.storage_uri)
        path.write_bytes(data[: len(data) // 2])
        assert validation.cached_validation(db, ctx(db, ids), ref) is None
        failed = validation.validate_output(db, ctx(db, ids), ref, prior_receipt=receipt)
        assert failed["status"] == "failed" and failed["error"]["code"] == "CONTENT_MISMATCH"
        upload = tmp_path / "exact-original.png"
        upload.write_bytes(data)
        repaired = cas.put_file(db, upload, "image/png", force_store=True)
        assert repaired.storage_uri != str(path)
        healthy = validation.validate_output(db, ctx(db, ids), ref)
        assert healthy["status"] == "passed" and not healthy["cache_hit"]


def test_budget_timeout_cancellation_and_animation_are_not_checked_or_unsupported(
    studio, tmp_path, monkeypatch
):
    _, sessions, ids = studio
    ref = source(sessions, ids, video(tmp_path / "good.mp4"), "video", duration_ms=1000)
    animation = io.BytesIO()
    Image.new("RGB", (16, 16), "red").save(
        animation,
        "PNG",
        save_all=True,
        append_images=[Image.new("RGB", (16, 16), "blue")],
        duration=100,
        loop=0,
    )
    animated = source(sessions, ids, animation.getvalue())
    with sessions() as db:
        unsupported = validation.validate_output(db, ctx(db, ids), animated)
        assert unsupported["status"] == "unsupported"
        canceled = validation.validate_output(db, ctx(db, ids), ref, canceled=lambda: True)
        assert canceled["status"] == "not_checked" and canceled["error"]["code"] == "CANCELED"
        monkeypatch.setattr(validation, "MAX_DURATION_MS", 500)
        bounded = validation.validate_output(db, ctx(db, ids), ref)
        assert bounded["status"] == "not_checked" and bounded["error"]["code"] == "DURATION_LIMIT"
        monkeypatch.setattr(validation, "MAX_DURATION_MS", 1800000)

        def timeout(*args, **kwargs):
            raise ValueError("视频处理超时")

        monkeypatch.setattr(media_engine, "run", timeout)
        timed_out = validation.validate_output(db, ctx(db, ids), ref)
        assert timed_out["status"] == "not_checked" and timed_out["error"]["code"] == "TIME_LIMIT"


def test_state_receipt_reuse_requires_exact_validator_hash_and_expectations(studio, monkeypatch):
    _, sessions, ids = studio
    ref = source(sessions, ids, sound(1), "audio", library=True, duration_ms=1000)
    with sessions() as db:
        prepared = validation.prepare_validation(db, ctx(db, ids), ref)
    # The slow phase needs neither a DB session nor a held production-run row.
    receipt = validation.validate_prepared(prepared)
    assert receipt["status"] == "passed"
    validation._CACHE.clear()
    prior = json.loads(json.dumps(receipt))
    wrong = copy.deepcopy(prior)
    wrong["validator_version"] = "obsolete"
    assert validation.receipt_matches(prepared, prior)
    assert not validation.receipt_matches(prepared, wrong)
    wrong = {**prior, "expected_fingerprint": "wrong"}
    assert not validation.receipt_matches(prepared, wrong)
    monkeypatch.setattr(
        validation, "_validate", lambda *_: pytest.fail("re-decoded persisted state")
    )
    cached = validation.validate_prepared(prepared, prior_receipt=prior)
    assert cached["cache_hit"] and cached["status"] == "passed"


def test_access_rechecked_after_decode_and_partial_observations_not_accepted(studio):
    _, sessions, ids = studio
    ref = source(sessions, ids, sound(1), "audio", duration_ms=1000)
    with sessions() as db:
        with pytest.raises(ValueError):
            validation.prepare_validation(db, ctx(db, ids), {**ref, "start_ms": 0, "end_ms": 500})
        prepared = validation.prepare_validation(db, ctx(db, ids), ref)
        receipt = validation.validate_prepared(prepared)
        member = db.scalar(select(Membership).where(Membership.user_id == ids["user"]))
        db.delete(member)
        db.commit()
        with pytest.raises(Forbidden):
            validation.record_validation(db, ctx(db, ids), prepared, receipt)


def test_oversized_object_is_not_downloaded_and_validator_never_adopts(studio, monkeypatch):
    _, sessions, ids = studio
    ref = source(sessions, ids, png("red"))
    with sessions() as db:
        blob = db.get(Blob, ref["expected_blob_hash"])
        blob.size_bytes = validation.MAX_SOURCE_BYTES + 1
        db.flush()
        monkeypatch.setattr(cas, "open_range", lambda *a, **k: pytest.fail("oversized object read"))
        receipt = validation.validate_output(db, ctx(db, ids), ref)
        assert receipt["status"] == "not_checked"
        assert receipt["error"]["code"] == "SOURCE_SIZE_LIMIT"
        assert db.get(Generation, uuid.UUID(ref["id"])).is_selected is False


@pytest.mark.parametrize("contract", [True, False])
@pytest.mark.parametrize(("frames", "delay"), [(1, 0), (1, 3), (4, 0)])
def test_longer_audio_or_late_start_cannot_hide_missing_video(
    studio, tmp_path, frames, delay, contract
):
    _, sessions, ids = studio
    path = tmp_path / "asymmetric.mp4"
    media_engine.run([
        "-f", "lavfi", "-i", f"testsrc=size=160x90:rate=24:duration={frames}",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
        "-vf", f"setpts=PTS+{delay}/TB", "-fps_mode", "passthrough",
        "-c:a", "aac", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path),
    ])
    ref = source(sessions, ids, path.read_bytes(), "video", duration_ms=4000 if contract else None)
    with sessions() as db:
        receipt = validation.validate_output(
            db, ctx(db, ids), ref, expected={"duration_ms": 4000} if contract else {},
        )
    assert abs(receipt["metadata"]["duration_ms"] - 4000) < 50
    if frames == 1:
        assert receipt["status"] == "failed", receipt
        assert receipt["error"]["code"] == "INCOMPLETE_VIDEO"
        assert not receipt["technical_ready"] and not receipt["coverage"]["full_decode"]
    else:
        assert receipt["status"] == "passed", receipt
        with sessions() as db:
            prepared = validation.prepare_validation(db, ctx(db, ids), ref)
            assert validation.receipt_matches(prepared, receipt)
            legacy = copy.deepcopy(receipt)
            legacy["coverage"].pop("video_duration_ms")
            assert not validation.receipt_matches(prepared, legacy)
    assert abs(receipt["coverage"]["video_duration_ms"] - frames * 1000) < 50


def test_delivery_can_only_reuse_a_stricter_full_job_receipt(studio, tmp_path):
    _, sessions, ids = studio
    content = video(tmp_path / "export.mp4")
    ref = source(sessions, ids, content, "video", duration_ms=1000)
    export = {
        "width": 160, "height": 90, "has_video": True, "has_audio": True,
        "media_type": "video", "duration_ms": 1000, "duration_tolerance_ms": 125,
    }
    with sessions.begin() as db:
        stored = validation.validate_output(db, ctx(db, ids), ref, expected=export)
        assert stored["status"] == "passed"
    validation._CACHE.clear()
    with sessions() as db:
        grant = ctx(db, ids)

        def lookup(expected):
            item, = validation.prepare_validations(
                db, grant, [ref], expected=expected, delivery=True
            )
            return item.cached_receipt

        generic = validation.prepare_validation(db, grant, ref)
        assert generic.cached_receipt is None
        assert not validation.receipt_matches(generic, stored)
        assert lookup({}) == stored
        assert lookup({"duration_ms": 1125}) == stored
        for changed in (
            {"width": 320}, {"height": 180}, {"has_audio": False}, {"media_type": "audio"},
            {"duration_ms": 1126}, {"duration_ms": 874}, {"duration_tolerance_ms": 124},
        ):
            assert lookup(changed) is None
        partial = {**stored["coverage"], "full_decode": False}
        no_clock = {**stored["coverage"], "video_duration_ms": 0}
        for wrong in (
            {"source_fingerprint": "old"}, {"validator_version": "old"},
            {"expected_fingerprint": "changed"}, {"status": "failed"},
            {"coverage": partial}, {"coverage": no_clock}, {"blob_hash": "f" * 64},
            {"expected": {**export, "width": True}},
        ):
            assert validation._stricter_delivery(generic, {**stored, **wrong}) is generic


def test_large_delivery_indexes_each_receipt_once_without_merging_requirements(monkeypatch):
    # Many independent jobs may have the same physical output but distinct acceptance criteria.
    items = [
        validation.PreparedValidation(
            reference={}, blob_hash="a" * 64, media_type="image", mime="image/png",
            size_bytes=10, storage_uri="memory", source_fingerprint="source",
            expected={"width": i}, expected_fingerprint=str(i), job_id=uuid.uuid4(),
        )
        for i in range(1, 513)
    ]
    checks = [
        {**validation._receipt(item), "status": "passed", "technical_ready": True,
         "coverage": {"full_decode": True, "hash_bytes": 10}}
        for item in items
    ]
    original = validation.receipt_matches
    count = 0

    def counted(*args):
        nonlocal count
        count += 1
        return original(*args)

    monkeypatch.setattr(validation, "receipt_matches", counted)
    invalid = [
        None,
        {**checks[0], "expected_fingerprint": []},
        {**checks[0], "status": "not_checked"},
        {**checks[0], "coverage": {"full_decode": True, "hash_bytes": 1}},
        {**checks[-1], "source_fingerprint": "other"},
    ]
    duplicate = {**checks[3], "status": "failed"}
    matched = validation.matching_receipts(
        [*items, items[3]], [*invalid, *reversed(checks[:-1]), duplicate]
    )
    assert matched == [*checks[:-1], None, checks[3]]
    assert count <= len(checks) + len(invalid)
