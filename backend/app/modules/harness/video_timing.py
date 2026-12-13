"""Bind reviewed storyboard timings to generation, pricing and acceptance."""

from app.core.errors import CapabilityUnsupported
from app.core.localization import msg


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
    ):
        raise CapabilityUnsupported(msg("harness.durationMismatch"))
    return {
        **required,
        "media_type": "video", "has_video": True, "duration_ms": value * 1000,
        "duration_tolerance_ms": min(required.get("duration_tolerance_ms", 250), 250),
    }
