"""Create an optional, unselected still from one saved timeline occurrence."""

import uuid

from pydantic import BaseModel, ConfigDict, Field

from app.core.errors import CapabilityUnsupported, Conflict
from app.core.localization import msg
from app.core.permissions import require
from app.modules.generation import jobs
from app.modules.timeline import editing, service


class FrameRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(ge=0)
    item_id: uuid.UUID
    source_generation_id: uuid.UUID
    target_item_id: uuid.UUID


def submit(db, ctx, timeline_id, request: FrameRequest):
    require(ctx.role, "generation.trigger")
    project = ctx.project.id
    timeline = editing.lock(db, project, timeline_id)
    if request.revision != timeline.revision:
        raise Conflict(msg("timeline.theTimelineHasBeenModifiedOnAnotherPagePlease"))
    items = service.list_items(db, project, timeline_id, refresh=True)
    index = next((i for i, item in enumerate(items) if item.id == request.item_id), None)
    if index is None:
        raise Conflict(msg("timeline.theTimelineHasBeenModifiedOnAnotherPagePlease"))
    item = items[index]
    destination = next(
        (row for row in items[index : index + 2] if row.id == request.target_item_id), None
    )
    if not item.shot_id or destination is None or not destination.shot_id:
        raise Conflict(msg("generation.theSelectedShotHasChangedPleaseRefreshTheList"))
    # Resolve live selection under the same project lock used by adoption.
    # The client cannot submit arbitrary paths, times, takes or destinations.
    source = service.clip_sources(db, project, [item])[0]
    if not source or source.id != request.source_generation_id:
        raise Conflict(msg("generation.theSelectedShotHasChangedPleaseRefreshTheList"))
    if (
        source.output_type != "video"
        or source.target_type != "shot"
        or source.target_id != item.shot_id
    ):
        raise CapabilityUnsupported(msg("generation.selectVideoMaterial"))
    start = item.in_point_ms or 0
    end = item.out_point_ms or start + (item.duration_ms or 0)
    if end <= start:
        raise CapabilityUnsupported(msg("timeline.theOutputPointMustBeLaterThanTheInputPoint"))
    return jobs.local_job(
        db,
        ctx,
        "shot",
        destination.shot_id,
        "video_frames",
        {
            "source_generation_id": str(source.id),
            "source_blob": source.output_blob_hash,
            "options": {
                "operation": "cut_frame",
                "timeline_id": str(timeline.id),
                "timeline_revision": timeline.revision,
                "item_id": str(item.id),
                "target_item_id": str(destination.id),
                "start_ms": start,
                "end_ms": end,
            },
        },
        "image",
    )
