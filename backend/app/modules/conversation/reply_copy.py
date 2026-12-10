"""Store mixed replies in their original language and translate only marked system phrases."""

from app.core.localization import Message, label_ref, render_labels


def assemble(parts):
    text = []
    spans = []
    position = 0
    for part in parts:
        if isinstance(part, Message):
            spans.append(
                {
                    "start": position,
                    "end": position + len(part),
                    "key": part.key,
                    "values": part.values,
                }
            )
        text.append(part)
        position += len(part)
    return "".join(text), spans


def localize_reply(text, spans):
    if not text or not spans:
        return text
    parts, position = [], 0
    try:
        for span in spans:
            start, end = span["start"], span["end"]
            original = label_ref(span["key"], **span["values"])
            if not position <= start <= end <= len(text) or text[start:end] != original:
                return text
            parts.extend((text[position:start], render_labels(original)))
            position = end
    except (TypeError, KeyError):
        return text
    return "".join((*parts, text[position:]))


def media_reply(kind, state, simulated=False):
    # Separate full sentences allow translators to handle the gender and inflection of each medium.
    keys = {
        ("audio", "queued"): "conversation.audioQueued",
        ("audio", "ready"): "conversation.audioReady",
        ("audio", "candidate"): "conversation.audioCandidate",
        ("media", "queued"): "conversation.mediaQueued",
        ("media", "ready"): "conversation.mediaReady",
        ("media", "candidate"): "conversation.mediaCandidate",
        ("video", "queued"): "conversation.videoQueued",
        ("image", "queued"): "conversation.imageQueued",
        ("video", "ready"): "conversation.videoReady",
        ("image", "ready"): "conversation.imageReady",
        ("video", "candidate"): "conversation.videoCandidate",
        ("image", "candidate"): "conversation.imageCandidate",
    }
    body = label_ref(keys.get((kind, state), keys["media", state]))
    return (
        [label_ref("conversation.simulated"), body] if simulated and state != "queued" else [body]
    )
