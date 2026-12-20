"""Append a reviewed storyboard selection as a single undoable timeline revision."""

import math
import re
import uuid
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import select

from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.models.identity import Project
from app.models.narrative import Scene
from app.models.shot import Shot
from app.models.timeline import Timeline
from app.modules.media.motion import StillMotion, storyboard_motion
from app.modules.media.timing import duration
from app.modules.timeline import editing, schemas, service


class ShotUse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    shot_id: uuid.UUID
    generation_id: uuid.UUID | None
    still_motion: StillMotion | None = None
    planned_ms: int = Field(ge=100, le=1_800_000)
    duration_ms: int = Field(ge=100, le=1_800_000)
    caption_parts: list[Annotated[str, Field(min_length=1, max_length=4000)]] = Field(
        default_factory=list, max_length=100
    )

    @model_validator(mode="after")
    def caption_limits(self):
        if len(self.caption_parts) * 100 > self.duration_ms or any(
            not part.strip() or "\ufffd" in part for part in self.caption_parts
        ):
            raise ValueError("Each subtitle needs text and at least 100 ms in its shot")
        return self


class StoryboardEdit(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    request_key: uuid.UUID
    scene_id: uuid.UUID
    name: str = Field(min_length=1, max_length=255)
    timeline_id: uuid.UUID | None = None
    revision: int = Field(ge=0)
    include_motion: bool = False
    include_dialogue: bool = False
    shots: list[ShotUse] = Field(min_length=1, max_length=100)


def _planned_ms(shot: Shot) -> int:
    try:
        seconds = float((shot.storyboard or {}).get("duration_sec") or 0)
    except (TypeError, ValueError, OverflowError):
        return 3000
    if not math.isfinite(seconds) or seconds <= 0:
        return 3000
    return math.floor(min(seconds, 1801) * 1000 + 0.5)


def _check_selection(db, project_id, data):
    scene = db.scalar(
        select(Scene.id)
        .where(
            Scene.id == data.scene_id,
            Scene.project_id == project_id,
            Scene.deleted_at.is_(None),
        )
        .with_for_update()
    )
    if not scene:
        raise NotFound(msg("generation.theSceneDoesNotExist"))
    rows = db.scalars(
        select(Shot)
        .where(
            Shot.id.in_([item.shot_id for item in data.shots]),
            Shot.scene_id == scene,
            Shot.project_id == project_id,
            Shot.deleted_at.is_(None),
        )
        .order_by(Shot.ordinal, Shot.created_at, Shot.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    ).all()
    versions = service.generation_sources(
        db,
        project_id,
        {shot.selected_generation_id for shot in rows if shot.selected_generation_id},
    )
    if len(rows) != len(data.shots):
        raise Conflict(msg("generation.theSelectedShotHasChangedPleaseRefreshTheList"))
    for shot, item in zip(rows, data.shots, strict=True):
        source = versions.get(shot.selected_generation_id)
        expected = (
            storyboard_motion(shot.storyboard)
            if data.include_motion and source and source.output_type == "image" else None
        )
        dialogue = (shot.storyboard or {}).get("dialogue")
        # The client may choose line breaks, never invent text from directions,
        # notes, or a stale version of the reviewed storyboard.
        text = dialogue.strip() if data.include_dialogue and isinstance(dialogue, str) else ""
        if (
            "".join(item.caption_parts) != text
            or item.still_motion != expected
            or item.shot_id != shot.id
            or item.generation_id != shot.selected_generation_id
            or item.planned_ms != _planned_ms(shot)
            or item.duration_ms > item.planned_ms
            or (
                item.duration_ms < item.planned_ms and (not source or source.output_type != "video")
            )
        ):
            raise Conflict(msg("generation.theSelectedShotHasChangedPleaseRefreshTheList"))


def _captions(item: ShotUse, clip_id: uuid.UUID, offset: int):
    # Mirror shot-captions.ts. Keep the entire cue inside the accepted picture
    # length, including a video that was shorter than the storyboard plan.
    texts = [re.sub(r"[\r\n]+", "\n", part.strip()) for part in item.caption_parts]
    remaining = item.duration_ms - 100 * len(texts)
    total = sum(map(len, texts))
    used = 0
    start = offset
    for i, text in enumerate(texts):
        used += len(text)
        end = offset + 100 * (i + 1) + remaining * used // total
        yield schemas.SubtitleCue(
            id=uuid.uuid5(clip_id, f"dialogue/{i}"), start_ms=start, end_ms=end, text=text
        )
        start = end


def assemble(db, ctx, data: StoryboardEdit):
    project_id = ctx.project.id
    key = uuid.uuid5(project_id, f"storyboard/{ctx.user.id}/{data.request_key}")
    if data.timeline_id:
        timeline = editing.lock(db, project_id, data.timeline_id)
    else:
        db.scalar(select(Project.id).where(Project.id == project_id).with_for_update())
        timeline = db.get(Timeline, key)
        if timeline:
            if timeline.deleted_at or timeline.project_id != project_id:
                raise Conflict(msg("timeline.theTimelineHasBeenModifiedOnAnotherPagePlease"))
            return {"id": timeline.id, "revision": timeline.revision}
        timeline = Timeline(id=key, project_id=project_id, name=data.name, created_by=ctx.user.id)
        db.add(timeline)
        db.flush()
    loaded = editing.capture(db, timeline)
    # The same request can be retried after a lost response. An existing
    # instance, even after a later edit, must never be appended twice.
    ids = [uuid.uuid5(key, f"{timeline.id}/{i}") for i in range(len(data.shots))]
    if set(ids).intersection(row.id for row in loaded.items):
        return {"id": timeline.id, "revision": timeline.revision}
    if data.revision != timeline.revision or len(loaded.items) + len(ids) > 100:
        raise Conflict(msg("timeline.theTimelineHasBeenModifiedOnAnotherPagePlease"))
    _check_selection(db, project_id, data)
    document = schemas.TimelineDocumentIn.model_validate(loaded.document)
    offset = duration(loaded.document["items"])
    if offset + sum(item.duration_ms for item in data.shots) > 1_800_000:
        raise CapabilityUnsupported(msg("timeline.theTimelineIsUpTo30MinutesLong"))
    if len(document.subtitles) + sum(len(item.caption_parts) for item in data.shots) > 10000:
        raise CapabilityUnsupported(msg("timeline.theSubtitlesAfterMappingAreTooManyPleaseSplit"))
    for item, clip_id in zip(data.shots, ids, strict=True):
        document.subtitles.extend(_captions(item, clip_id, offset))
        offset += item.duration_ms
        document.items.append(
            schemas.TimelineItemIn(
                id=clip_id,
                shot_id=item.shot_id,
                generation_id=item.generation_id,
                duration_ms=item.duration_ms,
                still_motion=item.still_motion,
            )
        )
    edit = editing.prepare_edit(db, ctx, loaded, document)
    editing.save_locked(db, ctx, edit)
    return {"id": timeline.id, "revision": timeline.revision}
