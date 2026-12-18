"""Bind reviewed storyboard timings to generation, pricing and acceptance."""

import re

from app.core.errors import CapabilityUnsupported
from app.core.localization import msg

STRICT_MS = 250
CHAT_MS = 500

# A direct video preset describes a nominal length. Explicit editing constraints
# in the prompt still take priority, even outside a reviewed storyboard.
_PRECISE = re.compile(
    r"(?:精确|精准|严格|恰好|正好|必须|不得|不能|不要?超过|不要?少于|至少|至多|对齐|卡点|逐帧)"
    r".{0,16}(?:秒|帧|\d\s*s\b)|(?:秒|帧)(?:整|以内|以上|以下|之内|不差)|"
    r"\b(?:exact(?:ly)?|precise(?:ly)?|at (?:least|most)|no (?:more|less) than|"
    r"frame[- ]accurate)\b.{0,20}(?:seconds?|\d\s*s\b|frames?)",
    re.IGNORECASE,
)


_SPAN = r"(?<![\d.])(\d{1,5}(?:\.\d{1,3})?)\s*(?:秒|seconds?\b|s\b)"
_BOUNDS = {
    "max_duration_ms": (
        re.compile(r"(?:不(?:要|得|能)?超过|至多|最多|at most|no more than)\s*" + _SPAN, re.I),
        re.compile(_SPAN + r"(?:以内|之内|以下)", re.I),
    ),
    "min_duration_ms": (
        re.compile(
            r"(?:不(?:要|得|能)?(?:低|少|短)于|至少|最少|at least|no less than)\s*" + _SPAN, re.I
        ),
        re.compile(_SPAN + r"以上", re.I),
    ),
}


def bounds(goal):
    """Extract only unambiguous numeric limits, separately from a preset's nominal time."""
    from decimal import Decimal

    from app.modules.harness.media_quote import instruction

    text = instruction(goal)
    result = {}
    for key, patterns in _BOUNDS.items():
        values = {int(Decimal(s) * 1000) for pattern in patterns for s in pattern.findall(text)}
        if len(values) == 1 and (value := values.pop()) > 0:
            result[key] = value
    return result


def within_bounds(duration, expected):
    return (
        (expected.get("min_duration_ms") is None or duration >= expected["min_duration_ms"])
        and (expected.get("max_duration_ms") is None or duration <= expected["max_duration_ms"])
    )


def seconds(value):
    # Channel duration enums are positive whole seconds. bool compares equal
    # to 1 and JSON float 2.0 would otherwise become FormData "2.0".
    if type(value) is int and value > 0:
        return value
    if type(value) is float and value > 0 and value.is_integer():
        return int(value)
    return None


def normalize(item):
    """Only change a draft, before its review, signature and price are frozen."""
    if item.request_type != "video":
        return
    options = dict(item.provider_params)
    if "duration" in item.params:
        # Generic workbench params aren't transported to the video adapter.
        misplaced = seconds(item.params["duration"])
        if not misplaced or (
            "duration" in options and seconds(options["duration"]) != misplaced
        ):
            raise ValueError("Use a single positive whole number for provider_params.duration")
        options["duration"] = misplaced
        item.params = {k: v for k, v in item.params.items() if k != "duration"}
    if "duration" in options:
        if not (value := seconds(options["duration"])):
            raise ValueError("provider_params.duration must be a positive whole number")
        item.provider_params = {**options, "duration": value}


def from_outline(state):
    """A hint from project snapshots and bounded, authenticated catalogue receipts.

    Nothing here grants access to a model. The ordinary quote still validates
    its live schema and pins the selected inputs again at user confirmation.
    """
    outline = state.get("outline") or {}
    durations = outline.get("shot_seconds")
    if not durations or len(durations) != len(outline.get("shots", [])):
        return None
    allowed = {}
    for step in reversed(state.get("steps", [])):
        receipt = step.get("receipt", {})
        if (
            receipt.get("tool") != "media.models" or receipt.get("status") != "succeeded"
            or receipt.get("truncated")
        ):
            continue
        for row in (receipt.get("data") or {}).get("models", []):
            provider = row.get("provider")
            if not provider or provider in allowed or row.get("modality") != "video":
                continue
            choices = row.get("param_schema", {}).get("duration", {}).get("enum", [])
            allowed[provider] = (
                [v for v in choices if seconds(v)]
                if row.get("available") is True and row.get("generation_allowed") is True else []
            )
    return {"durations": durations, "allowed": allowed}


def match(hint, items):
    """No guessing for montages, variations, partial batches or mixed media."""
    if (
        not hint or len(hint["durations"]) != len(items)
        or any(i.request_type != "video" or i.copies != 1 or i.count != 1 for i in items)
    ):
        return {}, None
    result = {}
    for index, item in enumerate(items):
        number = seconds(hint["durations"][index])
        if (
            "duration" not in item.provider_params and number
            and number in hint["allowed"].get(item.provider, [])
        ):
            result[index] = number
    return result, hint["durations"]


def acceptance(request_type, options, required):
    """An output can tighten the 250ms tolerance but cannot waive it."""
    if request_type != "video" or "duration" not in options:
        return required
    value = seconds(options["duration"])
    if (
        not value or required.get("media_type", "video") != "video"
        or required.get("has_video") is False
        or required.get("duration_ms", value * 1000) != value * 1000
        or not within_bounds(value * 1000, required)
    ):
        raise CapabilityUnsupported(msg("harness.durationMismatch"))
    return {
        **required,
        "media_type": "video", "has_video": True, "duration_ms": value * 1000,
        "duration_tolerance_ms": min(required.get("duration_tolerance_ms", STRICT_MS), STRICT_MS),
    }


def casual_clip(direct, key, goal, requirements):
    # TaskSpec populates the validator's default tolerance even for an empty
    # contract. Never loosen a supplied duration, narrower bound or other spec.
    return (
        direct is True and key == "generate"
        and requirements in ({}, {"duration_tolerance_ms": STRICT_MS})
        and not _PRECISE.search(goal)
        and not bounds(goal)
    )


def job_acceptance(run, task, job):
    requirements = task.specification.get("output_requirements", {})
    snapshot = job.input_snapshot
    required = acceptance(job.request_type, snapshot.get("provider_params") or {}, requirements)
    if (
        required.get("duration_ms", 0) >= 4000
        and run.conversation_id and task.kind == "tool" and not task.parent_id
        and task.specification.get("tool") == "media.generate"
        and job.target_type == "creation"
        and casual_clip(run.context.get("direct_request"), task.key, task.goal, requirements)
    ):
        return {**required, "duration_tolerance_ms": CHAT_MS}
    return required


def timing_notice(check):
    """A small, non-blocking note only for a clip accepted by the extra margin."""
    expected = check.get("expected") or {}
    target = expected.get("duration_ms")
    container = (check.get("metadata") or {}).get("duration_ms")
    picture = (check.get("coverage") or {}).get("video_duration_ms")
    if (
        check.get("status") == "passed" and check.get("media_type") == "video"
        and expected.get("duration_tolerance_ms") == CHAT_MS and target
    ):
        for actual in (container, picture):
            if actual and STRICT_MS < abs(actual - target) <= CHAT_MS:
                return {"target_ms": target, "actual_ms": actual}
    return None
