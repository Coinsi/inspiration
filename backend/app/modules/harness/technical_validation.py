"""Bounded technical acceptance for immutable media, independent of creative QA.

prepare_validation/record_validation are short database phases. The expensive
validate_prepared phase has no database or production-run locks. The convenience
validate_output entry point must therefore be called by a validation worker,
never while holding a ProductionRun lock. Receipts can also live in task.state
and survive process restarts; they are not proof of narrative quality.
"""

import copy
import hashlib
import json
import re
import tempfile
import threading
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Literal

from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import select

from app.core.errors import Conflict
from app.core.localization import msg
from app.models.generation import Generation, GenerationJob
from app.modules.generation import media_engine
from app.modules.harness import media_context
from app.modules.harness.context import ContextReference, revalidate_context
from app.modules.harness.video_timing import STRICT_MS
from app.storage import cas
from app.storage.object_store import locate

VALIDATOR_VERSION = "studio.media.technical@2"
# Bound the timestamp sidecar even for malformed, tiny, high-framerate inputs.
# 30 minutes at 240 fps is 432,000 frames.
MAX_TIMED_FRAMES = 500_000
MAX_SOURCE_BYTES = 512 * 1024 * 1024
MAX_DURATION_MS = 30 * 60 * 1000
MAX_PIXELS = 40_000_000
MAX_DECODE_PIXELS = 80_000_000_000
MAX_SECONDS = 300
CACHE_KEY = "harness_technical_validation"
_CACHE = OrderedDict()
_CACHE_LOCK = threading.Lock()
_VALIDATION_LOCKS = [threading.Lock() for _ in range(32)]


class Expectations(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    media_type: Literal["image", "audio", "video"] | None = None
    duration_ms: int | None = Field(default=None, gt=0)
    min_duration_ms: int | None = Field(
        default=None, strict=True, gt=0, exclude_if=lambda x: x is None,
    )
    max_duration_ms: int | None = Field(
        default=None, strict=True, gt=0, exclude_if=lambda x: x is None,
    )
    duration_tolerance_ms: int = Field(default=STRICT_MS, ge=0, le=1000)
    width: int | None = Field(default=None, gt=0)
    height: int | None = Field(default=None, gt=0)
    has_audio: bool | None = None
    has_video: bool | None = None


@dataclass(frozen=True)
class PreparedValidation:
    reference: dict
    blob_hash: str
    media_type: str
    mime: str
    size_bytes: int
    storage_uri: str = field(repr=False)
    source_fingerprint: str
    expected: dict
    expected_fingerprint: str
    job_id: uuid.UUID | None
    cached_receipt: dict | None = None


def _digest(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def _reference(output):
    if isinstance(output, Generation):
        return ContextReference(
            kind="generation", id=output.id, expected_blob_hash=output.output_blob_hash
        )
    if isinstance(output, ContextReference):
        return output
    if isinstance(output, dict) and "reference" in output:
        return ContextReference.model_validate(output["reference"])
    return ContextReference.model_validate(output)


def _identity(blob):
    identity = {"uri": blob.storage_uri, "size_bytes": blob.size_bytes, "mime": blob.mime}
    path = locate(blob.storage_uri)
    if isinstance(path, Path):
        try:
            stat = path.stat()
            identity["physical"] = [stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns]
        except OSError:
            identity["physical"] = "missing"
    # CAS repairs allocate a new remote object identity; the URI never appears
    # in user-visible receipts. Remote bytes remain subject to CAS immutability.
    return _digest(identity)


def prepare_validation(db, ctx, output, *, expected=None):
    """Authorize and detach fixed identity/expectations without decoding media."""
    return prepare_validations(db, ctx, [output], expected=expected)[0]


def prepare_validations(db, ctx, outputs, *, expected=None, delivery=False):
    refs = [_reference(output) for output in outputs]
    return _prepare_batch(db, ctx, refs, [expected] * len(refs), delivery=delivery)


def _prepare_batch(db, ctx, refs, requirements, *, delivery=False):
    ctx = revalidate_context(db, ctx)
    for ref in refs:
        if ref.kind == "document" or ref.start_ms is not None or ref.region:
            raise ValueError("技术交付验收要求完整固定媒体，不能用区域或片段检查代替整份结果")
    sources = media_context._sources(db, ctx, refs)
    return _prepare_authorized(db, ctx, refs, requirements, sources, delivery=delivery)


def _prepare_authorized(db, ctx, refs, requirements, sources, *, delivery=False):
    job_ids = {
        source[0].job_id for ref in refs
        if ref.kind == "generation"
        and (source := sources.get((ref.kind, ref.id))) and source[0].job_id
    }
    cached = {}
    if job_ids:
        cached = dict(
            db.execute(
                select(GenerationJob.id, GenerationJob.cost_raw[CACHE_KEY]).where(
                    GenerationJob.id.in_(job_ids), GenerationJob.project_id == ctx.project.id
                )
            ).all()
        )
    result = []
    for ref, expected in zip(refs, requirements, strict=True):
        _, blob, info, _ = media_context._resolve(db, ctx, ref, sources=sources)
        job_id = sources[ref.kind, ref.id][0].job_id if ref.kind == "generation" else None
        if job_id and job_id not in cached:
            raise Conflict(msg("harness.theGenerationTaskDoesNotBelongToTheCurrentProject"))
        stored = (cached.get(job_id) or {}).get(blob.hash)
        item = _prepare_one(blob, info, job_id, stored, expected)
        if delivery and stored and not item.cached_receipt:
            item = _stricter_delivery(item, stored)
        result.append(item)
    return result


def _prepare_one(blob, info, job_id, stored, expected):
    reference = info["reference"]
    metadata = info["metadata"]
    required = {
        k: metadata[k]
        for k in ("duration_ms", "width", "height", "has_audio")
        if metadata.get(k) is not None
    }
    if info["media_type"] == "video":
        required["has_video"] = True
    elif info["media_type"] == "audio":
        required["has_audio"] = True
    required.update(Expectations.model_validate(expected or {}).model_dump(exclude_unset=True))
    required = Expectations.model_validate(required).model_dump()
    if required["media_type"] is None:
        required.pop("media_type")  # Preserve the fingerprint of existing receipts.
    prepared = PreparedValidation(
        reference=reference,
        blob_hash=blob.hash,
        media_type=info["media_type"],
        mime=blob.mime,
        size_bytes=blob.size_bytes,
        storage_uri=blob.storage_uri,
        source_fingerprint=_identity(blob),
        expected=required,
        expected_fingerprint=_digest(required),
        job_id=job_id,
    )
    if stored and receipt_matches(prepared, stored):
        return PreparedValidation(**{**prepared.__dict__, "cached_receipt": copy.deepcopy(stored)})
    return prepared


def _stricter_delivery(item, stored):
    """Retain a stricter successful job check across a coordinator handoff.

    An approved timeline pins dimensions, streams and a ±125ms interval.
    A parent asking for a video has a different hash. Only accept a fully
    reauthenticated receipt whose whole interval fits inside the parent's.
    Never reuse a weaker, incompatible, obsolete or failed check.
    """
    if not isinstance(stored, dict) or stored.get("status") != "passed":
        return item
    prior = stored.get("expected")
    try:
        Expectations.model_validate(prior, strict=True)
    except ValidationError:
        return item
    stronger = replace(item, expected=prior, expected_fingerprint=_digest(prior))
    if not receipt_matches(stronger, stored):
        return item
    wanted = item.expected
    for key in ("min_duration_ms", "max_duration_ms"):
        if wanted.get(key) is not None and wanted[key] != prior.get(key):
            return item
    for key in ("media_type", "width", "height", "has_audio", "has_video"):
        if wanted.get(key) is not None and prior.get(key) != wanted[key]:
            return item
    target = wanted.get("duration_ms")
    if not target and item.media_type == "video":
        # Full video checks also time the pictures against the probed
        # container length when the brief itself has no duration.
        target = (stored.get("metadata") or {}).get("duration_ms")
        if type(target) is not int or target <= 0:
            return item
    if target is not None:
        span, tolerance = prior.get("duration_ms"), prior.get("duration_tolerance_ms")
        if span is None or tolerance is None or (
            abs(target - span) + tolerance > wanted["duration_tolerance_ms"]
        ):
            return item
    return replace(stronger, cached_receipt=copy.deepcopy(stored))


def _has_video_timing(receipt):
    span = receipt.get("coverage", {}).get("video_duration_ms")
    if type(span) is not int or span <= 0:
        return False
    # Older receipts can predate the separate picture coverage check. Apply
    # it to cached full decodes too without invalidating unrelated receipts.
    tolerance = (receipt.get("expected") or {}).get("duration_tolerance_ms", STRICT_MS)
    if type(tolerance) is not int:
        return False
    if tolerance > STRICT_MS:
        duration = (receipt.get("metadata") or {}).get("duration_ms")
        return type(duration) is int and duration > 0 and span >= duration - STRICT_MS
    return True


def source_durations(db, project_id, sources):
    """Durations for already authorized (generation ID, type, blob) occurrences.

    A successful decode can arrive before the browsing copy fills Blob metadata.
    Reuse only the measured span of the very same output. This grants no right
    to read bytes, approve an edit or skip a final delivery check.
    """
    known, missing = {}, {}
    for ident, kind, blob in sources:
        if blob is None or kind not in {"audio", "video"}:
            continue
        if blob.duration_ms:
            known[ident] = blob.duration_ms
        else:
            missing[ident] = kind, blob
    if not missing:
        return known
    receipt = GenerationJob.cost_raw[CACHE_KEY].op("->")(Generation.output_blob_hash)
    rows = db.execute(
        select(Generation.id, Generation.output_blob_hash, Generation.output_type, receipt)
        .join(GenerationJob, GenerationJob.id == Generation.job_id)
        .where(
            Generation.id.in_(missing.keys()),
            Generation.project_id == project_id,
            GenerationJob.project_id == project_id,
            GenerationJob.status == "succeeded",
        )
    )
    for ident, digest, medium, check in rows:
        kind, blob = missing[ident]
        if not isinstance(check, dict):
            continue
        coverage = check.get("coverage") or {}
        span = (check.get("metadata") or {}).get("duration_ms")
        if (
            digest == blob.hash == check.get("blob_hash")
            and medium == kind == check.get("media_type")
            and check.get("validator_version") == VALIDATOR_VERSION
            and check.get("source_fingerprint") == _identity(blob)
            and check.get("status") == "passed" and check.get("technical_ready") is True
            and coverage.get("full_decode") is True
            and coverage.get("hash_bytes") == blob.size_bytes
            and type(span) is int and 0 < span <= MAX_DURATION_MS
        ):
            if kind == "video":
                if not _has_video_timing(check):
                    continue
                span = min(span, coverage["video_duration_ms"])
            known[ident] = span
    return known


def receipt_matches(prepared, receipt):
    """Only terminal full verification evidence is reusable, never timeouts."""
    return bool(
        isinstance(receipt, dict)
        and receipt.get("validator_version") == VALIDATOR_VERSION
        and receipt.get("blob_hash") == prepared.blob_hash
        and receipt.get("source_fingerprint") == prepared.source_fingerprint
        and receipt.get("expected_fingerprint") == prepared.expected_fingerprint
        and receipt.get("media_type") == prepared.media_type
        and receipt.get("status") in {"passed", "failed"}
        and (
            receipt.get("status") == "failed"
            or (
                receipt.get("technical_ready") is True
                and receipt.get("coverage", {}).get("full_decode") is True
                and receipt.get("coverage", {}).get("hash_bytes") == prepared.size_bytes
                # Old @2 receipts for videos without duration requirements
                # only timed the muxed output. Recheck just those files.
                and (
                    prepared.media_type != "video"
                    or _has_video_timing(receipt)
                )
            )
        )
    )


def _cache_key(prepared):
    return (
        VALIDATOR_VERSION,
        prepared.blob_hash,
        prepared.media_type,
        prepared.source_fingerprint,
        prepared.expected_fingerprint,
    )


def matching_receipts(prepared, receipts):
    """Match persisted evidence in one pass, retaining the first valid receipt per key."""
    wanted = {_cache_key(item): item for item in prepared}
    matched = {}
    for check in receipts or ():
        if not isinstance(check, dict):
            continue
        key = (
            check.get("validator_version"), check.get("blob_hash"), check.get("media_type"),
            check.get("source_fingerprint"), check.get("expected_fingerprint"),
        )
        if not all(isinstance(value, str) for value in key):
            continue
        if key in wanted and receipt_matches(wanted[key], check):
            matched[key] = check
            del wanted[key]
        if not wanted:
            break
    return [matched.get(_cache_key(item)) for item in prepared]


def _cached(prepared, prior_receipt=None):
    for receipt in (prior_receipt, prepared.cached_receipt):
        if receipt_matches(prepared, receipt):
            return {**copy.deepcopy(receipt), "cache_hit": True}
    with _CACHE_LOCK:
        key = _cache_key(prepared)
        if key in _CACHE:
            _CACHE.move_to_end(key)
            return {**copy.deepcopy(_CACHE[key]), "cache_hit": True}
    return None


def cached_validation(db, ctx, output, *, expected=None, prior_receipt=None):
    """Fast cache lookup; authorization and physical identity are checked again."""
    return _cached(prepare_validation(db, ctx, output, expected=expected), prior_receipt)


def cached_descriptions(db, ctx, outputs, *, observed, expected, prior_receipts):
    """Authorize all report media together. Only whole outputs can reuse a full check."""
    ctx = revalidate_context(db, ctx)
    refs = [_reference(output) for output in outputs]
    sources = media_context._sources(db, ctx, [*refs, *observed])
    # The same bytes can appear with different ranges, crops or hashes.
    # Every occurrence must be resolved against the current scoped records.
    for ref in observed:
        media_context._resolve(db, ctx, ref, sources=sources)
    descriptions = [media_context._resolve(db, ctx, ref, sources=sources)[2] for ref in refs]
    indices = [
        i for i, ref in enumerate(refs) if ref.start_ms is None and ref.region is None
    ]
    complete = [refs[i] for i in indices]
    prepared = _prepare_authorized(
        db, ctx, complete, [expected] * len(complete), sources, delivery=True
    )
    checks = [None] * len(refs)
    prior_checks = matching_receipts(prepared, prior_receipts)
    for i, item, prior in zip(indices, prepared, prior_checks, strict=True):
        checks[i] = _cached(item, prior)
    return descriptions, checks


def _receipt(prepared):
    return {
        "validator_version": VALIDATOR_VERSION,
        "blob_hash": prepared.blob_hash,
        "source_fingerprint": prepared.source_fingerprint,
        "expected_fingerprint": prepared.expected_fingerprint,
        "media_type": prepared.media_type,
        "status": "not_checked",
        "technical_ready": False,
        "cache_hit": False,
        "checked_at": datetime.now(UTC).isoformat(),
        "expected": prepared.expected,
        "checks": [],
        "metadata": {},
        "coverage": {
            "hash_bytes": 0,
            "full_decode": False,
            "decoded_until_ms": 0,
            "streams_checked": [],
            "frames_decoded": 0,
        },
        "unassessed": ["creative_quality", "plot_consistency", "instruction_fulfillment"],
    }


def _check(result, name, passed, *, actual=None, expected=None, reason=None):
    result["checks"].append(
        {
            "name": name,
            "status": "passed" if passed else "failed",
            "actual": actual,
            "expected": expected,
            "reason": reason,
        }
    )
    return passed


def _stop(result, status, code, message):
    result.update(status=status, technical_ready=False, error={"code": code, "message": message})
    return result


def _expect(result, prepared, metadata):
    medium = prepared.expected.get("media_type")
    if medium and not _check(
        result,
        "expected_media_type",
        prepared.media_type == medium,
        actual=prepared.media_type,
        expected=medium,
    ):
        return False
    from app.modules.harness.video_timing import within_bounds

    for key in ("width", "height", "has_audio", "has_video", "duration_ms"):
        expected = prepared.expected.get(key)
        if expected is None:
            continue
        actual = metadata.get(key)
        passed = actual == expected
        if key == "duration_ms" and actual is not None:
            passed = abs(actual - expected) <= prepared.expected["duration_tolerance_ms"]
        if not _check(result, "expected_" + key, passed, actual=actual, expected=expected):
            return False
    if prepared.expected.get("min_duration_ms") or prepared.expected.get("max_duration_ms"):
        actual = metadata.get("duration_ms")
        return _check(
            result, "duration_bounds",
            actual is not None and within_bounds(actual, prepared.expected),
            actual=actual,
            expected={k: prepared.expected.get(k) for k in ("min_duration_ms", "max_duration_ms")},
        )
    return True


def _probe(path, canceled, timeout):
    log = media_engine.run(
        [
            "-threads",
            "2",
            "-protocol_whitelist",
            "file,pipe",
            "-i",
            str(path),
            "-t",
            "0.05",
            "-f",
            "null",
            "-",
        ],
        canceled,
        timeout=timeout,
    ).split("Output #", 1)[0]
    duration = re.search(r"Duration: (\d+):(\d+):(\d+(?:\.\d+)?)", log)
    dimensions = re.search(r"Video: [^\n]*?\b(\d{1,5})x(\d{1,5})\b", log)
    fps = re.search(r"Video: [^\n]*?\b(\d+(?:\.\d+)?) fps", log)
    metadata = {
        "has_audio": "Audio:" in log,
        "has_video": "Video:" in log,
        "audio_stream_count": len(re.findall(r"Stream #\d+:\d+[^\n]*Audio:", log)),
        "video_stream_count": len(re.findall(r"Stream #\d+:\d+[^\n]*Video:", log)),
    }
    if duration:
        h, m, s = map(float, duration.groups())
        metadata["duration_ms"] = round((h * 3600 + m * 60 + s) * 1000)
    if dimensions:
        metadata.update(width=int(dimensions[1]), height=int(dimensions[2]))
    if fps:
        metadata["frame_rate"] = float(fps[1])
    return metadata


def _image(path, prepared, result):
    with Image.open(path) as source:
        width, height = source.size
        if width * height > MAX_PIXELS:
            return _stop(result, "not_checked", "PIXEL_LIMIT", "图片超出技术验收像素预算")
        if getattr(source, "n_frames", 1) != 1:
            return _stop(result, "unsupported", "ANIMATED_IMAGE", "动画图片尚未接入整份交付验收")
        source.verify()
    with Image.open(path) as source:
        source.load()
    result["metadata"] = {"width": width, "height": height, "has_video": False, "has_audio": False}
    result["coverage"].update(full_decode=True, frames_decoded=1, streams_checked=["image"])
    _check(result, "image_decode", True)
    if not _expect(result, prepared, result["metadata"]):
        return _stop(result, "failed", "EXPECTATION_MISMATCH", "图片尺寸与固定输出要求不一致")
    result.update(status="passed", technical_ready=True)
    return result


def _video_span(path, fps):
    # Reading only the two ends keeps memory independent of the decoded
    # frame count. Timestamps come from the decoder before any output sync.
    if not path.is_file():
        return None
    with path.open("rb") as stream:
        first = stream.readline(200)
        stream.seek(max(0, path.stat().st_size - 512))
        last = stream.read(512)
    stamp = rb"^frame:(\d+)\s+pts:\s*-?\d+\s+pts_time:\s*(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)"
    start = re.match(stamp, first)
    end = re.findall(stamp, last, re.MULTILINE)
    if not (start and end):
        return None
    index, final = end[-1]
    frames = int(index) + 1
    elapsed = float(final) - float(start[2])
    if frames > MAX_TIMED_FRAMES or elapsed < 0:
        return None
    # PTS describes the start of the last frame. Include its nominal
    # display interval, using observed spacing if the rate is unavailable.
    if not fps and frames == 1:
        return None
    final_frame = 1 / fps if fps else elapsed / (frames - 1)
    return round(1000 * (elapsed + final_frame))


def _av(path, prepared, result, canceled, started):
    def remaining():
        return max(0.1, MAX_SECONDS - (time.monotonic() - started))

    metadata = _probe(path, canceled, min(30, remaining()))
    result["metadata"] = metadata
    if metadata["video_stream_count"] > 1 or metadata["audio_stream_count"] > 8:
        return _stop(result, "unsupported", "MULTI_STREAM_LIMIT", "此多流媒体尚未接入完整交付验收")
    required = "has_video" if prepared.media_type == "video" else "has_audio"
    if not _check(
        result, "required_stream", metadata[required], actual=metadata, expected=required
    ):
        return _stop(result, "failed", "MISSING_STREAM", "结果缺少所声明的画面或音频流")
    duration = metadata.get("duration_ms")
    if not duration:
        return _stop(
            result, "unsupported", "UNKNOWN_DURATION", "无法确定整份媒体时长，不能声明完整验收"
        )
    if duration > MAX_DURATION_MS:
        return _stop(result, "not_checked", "DURATION_LIMIT", "媒体时长超出本次全片验收上限")
    width, height = metadata.get("width", 0), metadata.get("height", 0)
    pixels = width * height
    if metadata["has_video"] and (not pixels or pixels > MAX_PIXELS):
        return _stop(result, "not_checked", "PIXEL_LIMIT", "视频尺寸超出技术验收预算或无法确认")
    if pixels * (duration / 1000) * metadata.get("frame_rate", 60) > MAX_DECODE_PIXELS:
        return _stop(result, "not_checked", "DECODE_BUDGET", "全片像素帧量超出本次验收预算")
    if not _expect(result, prepared, metadata):
        return _stop(result, "failed", "EXPECTATION_MISMATCH", "时长、媒体流或尺寸与输出要求不一致")
    maps = (
        ["-map", "0:v:0", "-map", "0:a?"] if prepared.media_type == "video" else ["-map", "0:a:0"]
    )
    # A longer audio track can make both the container and ffmpeg's progress
    # clock appear complete while most of the requested pictures are missing.
    # Measure actual video PTS in this same decode, not another media read.
    # For an unconstrained output the container still declares how long
    # pictures should be present. Metadata workers can finish after this check.
    video_duration = prepared.expected.get("duration_ms") or duration
    timed = video_duration if prepared.media_type == "video" else None
    timings = [
        "-vf", "metadata=mode=add:key=studio:value=1,metadata=mode=print:key=studio:file=pts",
        "-frames:v", str(MAX_TIMED_FRAMES + 1),
    ] if timed else []
    log = media_engine.run(
        [
            "-xerror",
            "-threads",
            "2",
            "-err_detect",
            "explode",
            "-protocol_whitelist",
            "file,pipe",
            "-i",
            str(path),
            *maps,
            *timings,
            "-sn",
            "-dn",
            "-t",
            str(MAX_DURATION_MS / 1000 + 1),
            "-progress",
            "pipe:2",
            "-nostats",
            "-f",
            "null",
            "-",
        ],
        canceled,
        timeout=remaining(),
        cwd=path.parent,
    )
    times = re.findall(r"^out_time_us=(\d+)\r?$", log, flags=re.MULTILINE)
    frames = re.findall(r"^frame=\s*(\d+)\r?$", log, flags=re.MULTILINE)
    decoded_ms = round(max(map(int, times), default=0) / 1000)
    frame_count = max(map(int, frames), default=0)
    result["metadata"].update(decoded_duration_ms=decoded_ms)
    result["coverage"].update(
        decoded_until_ms=decoded_ms,
        frames_decoded=frame_count,
        streams_checked=[
            s
            for s in ("video", "audio")
            if metadata.get("has_" + s) and (prepared.media_type == "video" or s == "audio")
        ],
    )
    if timed:
        from app.modules.harness.video_timing import within_bounds

        actual = _video_span(path.parent / "pts", metadata.get("frame_rate"))
        if actual is None:
            return _stop(result, "not_checked", "VIDEO_TIMING_UNKNOWN", "无法核实画面轨时长")
        result["coverage"]["video_duration_ms"] = actual
        if not _check(
            result, "decoded_video_duration",
            abs(actual - timed) <= prepared.expected["duration_tolerance_ms"]
            and within_bounds(actual, prepared.expected),
            actual=actual, expected=timed,
        ):
            return _stop(result, "failed", "INCOMPLETE_VIDEO", "画面轨时长与约定的时长不一致")
        # A nominal preset can differ from a complete clip. Do not let the
        # extra margin on both sides hide a missing tail under longer audio.
        if prepared.expected["duration_tolerance_ms"] > STRICT_MS and not _check(
            result, "picture_coverage", actual >= duration - STRICT_MS,
            actual=actual, expected=duration,
        ):
            return _stop(result, "failed", "INCOMPLETE_VIDEO", "画面未覆盖文件的完整时长")
    tolerance = max(100, round(2000 / (metadata.get("frame_rate") or 24)))
    if not _check(
        result,
        "decoded_duration",
        abs(decoded_ms - duration) <= tolerance,
        actual=decoded_ms,
        expected=duration,
    ):
        return _stop(result, "failed", "INCOMPLETE_DECODE", "实际可解码时长与容器时长不一致")
    if prepared.media_type == "video" and not _check(
        result, "video_frames", frame_count > 0, actual=frame_count, expected=">0"
    ):
        return _stop(result, "failed", "NO_DECODED_FRAMES", "视频没有实际可解码画面")
    _check(result, "full_stream_decode", "progress=end" in log)
    if "progress=end" not in log:
        return _stop(result, "not_checked", "DECODE_UNCONFIRMED", "没有收到完整解码结束记录")
    result["coverage"]["full_decode"] = True
    result.update(status="passed", technical_ready=True)
    return result


def _validate(prepared, canceled):
    result = _receipt(prepared)
    if canceled():
        return _stop(result, "not_checked", "CANCELED", "技术验收已取消")
    if prepared.size_bytes <= 0 or prepared.size_bytes > MAX_SOURCE_BYTES:
        return _stop(result, "not_checked", "SOURCE_SIZE_LIMIT", "源文件超出本次技术验收大小预算")
    started = time.monotonic()
    blob = SimpleNamespace(
        hash=prepared.blob_hash,
        storage_uri=prepared.storage_uri,
        size_bytes=prepared.size_bytes,
        mime=prepared.mime,
    )
    try:
        with tempfile.TemporaryDirectory(prefix="inspiration-technical-") as directory:
            # Decode our verified immutable disk copy. Both local and remote CAS
            # reads are bounded, including a damaged object larger than its row.
            path = Path(directory) / "source"
            digest, count = hashlib.sha256(), 0
            with cas.open_range(blob, 0, MAX_SOURCE_BYTES + 1) as source, path.open("wb") as target:
                while chunk := source.read(min(1024 * 1024, MAX_SOURCE_BYTES + 1 - count)):
                    if canceled():
                        raise media_engine.Canceled()
                    if time.monotonic() - started > MAX_SECONDS:
                        return _stop(
                            result, "not_checked", "TIME_LIMIT", "技术验收超时，不能当作成功"
                        )
                    count += len(chunk)
                    result["coverage"]["hash_bytes"] = count
                    if count > MAX_SOURCE_BYTES:
                        return _stop(
                            result, "not_checked", "SOURCE_SIZE_LIMIT", "实际文件超出读取预算"
                        )
                    digest.update(chunk)
                    target.write(chunk)
            if not _check(
                result,
                "content_integrity",
                count == prepared.size_bytes and digest.hexdigest() == prepared.blob_hash,
                actual={"size_bytes": count, "sha256": digest.hexdigest()},
                expected={"size_bytes": prepared.size_bytes, "sha256": prepared.blob_hash},
            ):
                return _stop(
                    result, "failed", "CONTENT_MISMATCH", "实际文件与固定内容哈希或长度不一致"
                )
            if prepared.media_type == "image":
                return _image(path, prepared, result)
            if prepared.media_type in {"audio", "video"}:
                return _av(path, prepared, result, canceled, started)
            return _stop(result, "unsupported", "MEDIA_TYPE", "此媒体类型没有技术验收器")
    except media_engine.Canceled:
        return _stop(result, "not_checked", "CANCELED", "技术验收已取消")
    except FileNotFoundError:
        return _stop(result, "failed", "SOURCE_UNAVAILABLE", "源文件或媒体解码程序不可用")
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as exc:
        message = str(exc)
        if "超时" in message or time.monotonic() - started > MAX_SECONDS:
            return _stop(result, "not_checked", "TIME_LIMIT", "技术验收超时，不能当作成功")
        if any(
            s in message.lower() for s in ("decoder not found", "unknown decoder", "no decoder")
        ):
            return _stop(result, "unsupported", "CODEC_UNAVAILABLE", "当前验收器没有此编码的解码器")
        return _stop(result, "failed", "DECODE_FAILED", "文件损坏、截断或无法完整解码")


def validate_prepared(prepared, *, prior_receipt=None, canceled=lambda: False, force=False):
    """Slow phase: no db argument and no run lock; returns a JSON-safe receipt."""
    if not force:
        cached = _cached(prepared, prior_receipt)
        if cached:
            return cached
    lock = _VALIDATION_LOCKS[int(prepared.blob_hash[:8], 16) % len(_VALIDATION_LOCKS)]
    waiting_since = time.monotonic()
    while not lock.acquire(timeout=0.2):
        if canceled():
            return _stop(_receipt(prepared), "not_checked", "CANCELED", "技术验收等待已取消")
        if time.monotonic() - waiting_since > MAX_SECONDS:
            return _stop(_receipt(prepared), "not_checked", "TIME_LIMIT", "技术验收等待超时")
    try:
        if not force:
            cached = _cached(prepared, prior_receipt)
            if cached:
                return cached
        result = _validate(prepared, canceled)
        if result["status"] in {"passed", "failed"}:
            with _CACHE_LOCK:
                _CACHE[_cache_key(prepared)] = copy.deepcopy(result)
                _CACHE.move_to_end(_cache_key(prepared))
                while len(_CACHE) > 128:
                    _CACHE.popitem(last=False)
        return result
    finally:
        lock.release()


def record_validation(db, ctx, prepared, receipt):
    """Short write phase; caller commits. Never adopts or changes job success."""
    return record_validations(db, ctx, [prepared], [receipt])[0]


def record_validations(db, ctx, prepared, receipts):
    """Fence the entire batch again after decoding. Lock each job once in ID order."""
    for item, receipt in zip(prepared, receipts, strict=True):
        if (
            receipt.get("validator_version") != VALIDATOR_VERSION
            or receipt.get("blob_hash") != item.blob_hash
            or receipt.get("source_fingerprint") != item.source_fingerprint
            or receipt.get("expected_fingerprint") != item.expected_fingerprint
            or receipt.get("media_type") != item.media_type
        ):
            raise Conflict(msg("harness.technicalAcceptanceReceiptDoesNotMatchTheFixedMedia"))
    fresh = _prepare_batch(
        db,
        ctx,
        [_reference(item.reference) for item in prepared],
        [item.expected for item in prepared],
    )
    updates, result = {}, []
    for item, current, receipt in zip(prepared, fresh, receipts, strict=True):
        if (
            current.source_fingerprint != item.source_fingerprint
            or current.blob_hash != item.blob_hash
            or current.job_id != item.job_id
        ):
            result.append(
                _stop(
                    _receipt(current),
                    "not_checked",
                    "SOURCE_CHANGED",
                    "验收期间源对象已改变，请重新检查",
                )
            )
            continue
        if item.job_id:
            updates.setdefault(item.job_id, {})[item.blob_hash] = copy.deepcopy(receipt)
        result.append(receipt)
    if updates:
        from sqlalchemy.orm import load_only

        jobs = db.scalars(
            select(GenerationJob)
            .where(
                GenerationJob.id.in_(updates.keys()),
                GenerationJob.project_id == ctx.project.id,
            )
            .order_by(GenerationJob.id)
            .options(load_only(GenerationJob.id, GenerationJob.cost_raw))
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        locked = list(jobs)
        if len(locked) != len(updates):
            raise Conflict(msg("harness.unableToVerifyTheSourceOfTheResultsFor"))
        for job in locked:
            raw = dict(job.cost_raw or {})
            raw[CACHE_KEY] = {**raw.get(CACHE_KEY, {}), **updates[job.id]}
            job.cost_raw = raw
        db.flush()
    return result


def validate_output(
    db, ctx, output, *, expected=None, prior_receipt=None, canceled=lambda: False, force=False
):
    """Worker convenience API. Do not call inside a production-run row lock."""
    prepared = prepare_validation(db, ctx, output, expected=expected)
    receipt = validate_prepared(
        prepared, prior_receipt=prior_receipt, canceled=canceled, force=force
    )
    return record_validation(db, ctx, prepared, receipt)
