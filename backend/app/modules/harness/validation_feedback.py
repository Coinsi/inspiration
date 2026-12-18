"""Translate trusted validation facts, never the decoder log or the source location."""

from app.core.localization import msg
from app.modules.harness.error_copy import error_fields
from app.modules.harness.video_timing import CHAT_MS, STRICT_MS

_REASONS = {
    "CONTENT_MISMATCH": "validation.integrity",
    "MISSING_STREAM": "validation.stream",
    "UNKNOWN_DURATION": "validation.timingUnknown",
    "VIDEO_TIMING_UNKNOWN": "validation.timingUnknown",
    "INCOMPLETE_DECODE": "validation.decodeIncomplete",
    "NO_DECODED_FRAMES": "validation.noFrames",
    "DECODE_UNCONFIRMED": "validation.decodeIncomplete",
    "DECODE_FAILED": "validation.decodeFailed",
    "SOURCE_UNAVAILABLE": "validation.sourceUnavailable",
    "TIME_LIMIT": "validation.timeout",
    "SOURCE_SIZE_LIMIT": "validation.fileLimit",
    "DURATION_LIMIT": "validation.durationLimit",
    "PIXEL_LIMIT": "validation.pixelLimit",
    "DECODE_BUDGET": "validation.decodeLimit",
    "CODEC_UNAVAILABLE": "validation.codec",
    "ANIMATED_IMAGE": "validation.animation",
    "MULTI_STREAM_LIMIT": "validation.streamLimit",
    "MEDIA_TYPE": "validation.type",
    "CANCELED": "validation.canceled",
    "EXPECTATION_MISMATCH": "validation.requirements",
    "INCOMPLETE_VIDEO": "validation.decodeIncomplete",
}
_TIMES = {
    "expected_duration_ms": "validation.duration",
    "decoded_video_duration": "validation.pictureDuration",
    "picture_coverage": "validation.coverage",
}


def _seconds(value):
    return f"{value / 1000:.3f}".rstrip("0").rstrip(".")


def detail(check):
    last = (check.get("checks") or [{}])[-1]
    name = last.get("name") if last.get("status") == "failed" else None
    actual, target = last.get("actual"), last.get("expected")
    numbers = all(type(n) is int and 0 <= n < 10**10 for n in (actual, target))
    if name in {"duration_bounds", "decoded_video_duration", "expected_duration_ms"} and (
        type(actual) is int and 0 <= actual < 10**10
    ):
        spec = check.get("expected") or {}
        for key, label in (("min_duration_ms", "validation.tooShort"),
                           ("max_duration_ms", "validation.tooLong")):
            bound = spec.get(key)
            if type(bound) is int and 0 < bound < 10**10 and (
                actual < bound if key == "min_duration_ms" else actual > bound
            ):
                return msg(label, actual=_seconds(actual), bound=_seconds(bound))
    if name in _TIMES and numbers:
        tolerance = (check.get("expected") or {}).get("duration_tolerance_ms", STRICT_MS)
        if name == "picture_coverage":
            tolerance = STRICT_MS
        if type(tolerance) is int and 0 <= tolerance <= 1000:
            return msg(
                _TIMES[name], actual=_seconds(actual),
                target=_seconds(target), tolerance=_seconds(tolerance),
            )
    if name in ("expected_width", "expected_height") and numbers:
        return msg(
            "validation.width" if name == "expected_width" else "validation.height",
            actual=actual, target=target,
        )
    if name in ("expected_has_audio", "expected_has_video"):
        return msg("validation.audio" if name == "expected_has_audio" else "validation.video")
    if name == "expected_media_type":
        return msg("validation.wrongType")
    code = (check.get("error") or {}).get("code")
    return msg(_REASONS.get(code, "validation.unknown"))


def failure(check, *, index=1):
    explanation = detail(check)
    if index > 1:
        explanation = msg("validation.file", number=index, detail=explanation)
    return error_fields(msg("worker.TECHNICAL_VALIDATION_FAILED.explained", detail=explanation))


def recheckable(check):
    """Only an old, strict timing failure that the new policy can actually resolve."""
    last = (check.get("checks") or [{}])[-1]
    actual, target = last.get("actual"), last.get("expected")
    expected = check.get("expected") or {}
    return (
        check.get("status") == "failed" and check.get("media_type") == "video"
        and last.get("status") == "failed"
        and last.get("name") in ("expected_duration_ms", "decoded_video_duration")
        and expected.get("duration_tolerance_ms") == STRICT_MS
        and not expected.get("min_duration_ms") and not expected.get("max_duration_ms")
        and type(target) is int and target >= 4000 and target == expected.get("duration_ms")
        and type(actual) is int and STRICT_MS < abs(actual - target) <= CHAT_MS
    )


def recheck_offer(check):
    last = check["checks"][-1]
    return {
        **error_fields(msg(
            "worker.TECHNICAL_VALIDATION_FAILED.recheck",
            target=_seconds(last["expected"]), actual=_seconds(last["actual"]),
            prior=_seconds(STRICT_MS), limit=_seconds(CHAT_MS),
        )),
        "retryable": False,
        "recovery": "recheck_media",
    }
