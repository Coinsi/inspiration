"""Explicit user settings for a proposed edit. These cannot request an export."""

import re
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

from app.core.localization import display


class ClipRange(BaseModel):
    model_config = ConfigDict(extra="forbid")
    generation_id: UUID
    in_point_ms: int = Field(strict=True, ge=0, le=1_800_000)
    duration_ms: int = Field(strict=True, ge=100, le=1_800_000)


CutRevision = Annotated[list[ClipRange], Field(min_length=1, max_length=100)]


class Render(BaseModel):
    model_config = ConfigDict(extra="forbid")
    height: Literal[720, 1080]
    aspect_ratio: Literal["16:9", "9:16", "1:1"]
    mute: bool = Field(strict=True)


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=120)
    render: Render | None


# Only explicit, unambiguous fields in a final-export instruction. Reading
# these hints never adds a step, grants a tool or bypasses a user review.
_EXPORT = re.compile(r"导出|输出|成片|渲染|\b(?:export|render|final cut|mp4)\b", re.I)
_AMBIGUOUS = re.compile(
    r"例如|例子|参考|原片|原视频|示例|如果|不|别|勿|禁止|而非|或者|曾经|之前|原来|上次|以前|"
    r"\b(?:if|example|reference|source|instead|or|not|never|don't|previous|last time|was)\b", re.I
)
_TITLE = re.compile(
    r"(?:时间线(?:命名为|取名为|名为|叫做|叫)?|timeline(?: named| called)?)\s*[：:]?\s*$", re.I
)
_RATIO = re.compile(r"(?<![\d:：])(16\s*[:：]\s*9|9\s*[:：]\s*16|1\s*[:：]\s*1)(?![\d:：])")
_HEIGHT = re.compile(r"(?<!\d)(720|1080)\s*p(?![a-z0-9])", re.I)
_MUTE = re.compile(r"静音|无声|取消原声|去掉原声|\b(?:mute|muted|silent|no audio)\b", re.I)
_KEEP = re.compile(r"保留原声|带原声|\b(?:unmuted|keep (?:the )?(?:original )?audio)\b", re.I)


def _single(values, fallback):
    choices = set(values)
    return next(iter(choices)) if len(choices) == 1 else fallback


def propose(goal, options, *, rendering):
    """Keep quoted project content, dialogue and inline examples out of render settings."""
    from app.modules.harness import media_quote

    goal = re.sub(r"```[\s\S]*?(?:```|$)|`[^`\n]*`", " ", goal)
    titles = []

    def title(prefix, literal):
        if _TITLE.search(prefix) and not _AMBIGUOUS.search(prefix):
            if 1 <= len(literal.strip()) <= 120:
                titles.append(literal.strip())

    text = media_quote.instruction(goal, on_literal=title)
    fallback = options.name.strip() if options.name else display("harness.assemblyName")
    name = _single(titles, fallback)
    if not rendering:
        return {"name": name, "render": None}
    relevant = " ".join(
        part for part in re.split(r"[。；;！？!?\n]|\.\s+", text)
        if _EXPORT.search(part) and not _AMBIGUOUS.search(part)
    )
    mute = bool(_MUTE.search(relevant))
    keep = bool(_KEEP.search(relevant))
    # Free-form export hints are defaults only. Keep an explicitly supplied
    # structured choice even when an earlier example contains another value.
    explicit = options.model_fields_set
    return Settings(
        name=name,
        render=Render(
            height=options.height if "height" in explicit else _single(
                (int(v) for v in _HEIGHT.findall(relevant)), options.height
            ),
            aspect_ratio=options.aspect_ratio if "aspect_ratio" in explicit else _single(
                (re.sub(r"\s+", "", v).replace("：", ":") for v in _RATIO.findall(relevant)),
                options.aspect_ratio,
            ),
            mute=mute if "mute" not in explicit and mute != keep else options.mute,
        ),
    ).model_dump()
