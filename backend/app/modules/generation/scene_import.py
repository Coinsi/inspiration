"""Create one editable scene with local frames, in a single transaction."""

import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, File, Form, UploadFile
from pydantic import BaseModel, ConfigDict, Field, Json, field_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.deps import ProjectContext, require_action
from app.core.errors import CapabilityUnsupported, Conflict
from app.core.localization import msg
from app.core.permissions import require
from app.models.identity import Project
from app.models.narrative import Scene, Script
from app.models.shot import Shot
from app.modules.generation import adoption
from app.modules.generation.uploads import prepare_upload, store_uploaded_media
from app.modules.media.motion import StillMotion, custom_framing
from app.modules.narrative import schemas, service
from app.modules.shot import breakdown

router = APIRouter()


class Frame(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    title: str = Field(min_length=1, max_length=120)
    direction: str = Field(min_length=1, max_length=1000)
    dialogue: str = Field(default="", max_length=1000)
    seconds: float = Field(ge=1, le=30, allow_inf_nan=False)
    size: Literal[
        "extreme_long", "long", "full", "medium", "medium_close", "close_up", "extreme_close_up"
    ]
    move: Literal["static", "tracking", "pan", "push_in", "pull_out", "tilt", "crane", "handheld"]
    still_motion: StillMotion | None = None

    @field_validator("still_motion")
    @classmethod
    def validate_motion(cls, value):
        return custom_framing(value) if value else None


class SceneCopy(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    request_key: uuid.UUID
    title: str = Field(min_length=1, max_length=160)
    ratio: Literal["16:9", "9:16", "1:1"]
    shots: list[Frame] = Field(min_length=1, max_length=6)


@router.post("/storyboard/studies")
def create_study(
    manifest: Annotated[Json[SceneCopy], Form()],
    frames: Annotated[list[UploadFile], File()],
    ctx: Annotated[ProjectContext, Depends(require_action("narrative.edit"))],
    db: Annotated[Session, Depends(get_db, scope="function")],
):
    require(ctx.role, "shot.edit")
    require(ctx.role, "generation.trigger")
    if len(frames) != len(manifest.shots):
        raise CapabilityUnsupported(msg("generation.pleaseUploadAnImageOrAnMp4File"))

    # Validate every file before publishing even one to physical storage.
    # Image decoding also stays outside the project write lock.
    prepared = [prepare_upload(file, still_only=True) for file in frames]

    # Project-scoped idempotency: a retry must never replace a director's edits.
    db.scalar(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
    script_id = uuid.uuid5(ctx.project.id, f"study/{ctx.user.id}/{manifest.request_key}")
    script = db.get(Script, script_id)
    if script and script.deleted_at:
        raise Conflict(msg("methods.exampleTrashed"))
    creating = script is None
    if creating:
        service.create_script(db, ctx, manifest.title, script_id=script_id)
        service.update_script_blocks(
            db,
            ctx,
            script_id,
            [
                {"block_type": "scene_heading", "text": manifest.title},
                *({"block_type": "action", "text": shot.direction} for shot in manifest.shots),
            ],
        )
    scene = db.scalar(
        select(Scene)
        .where(
            Scene.script_id == script_id,
            Scene.project_id == ctx.project.id,
            Scene.deleted_at.is_(None),
            Scene.script_position.is_not(None),
        )
        .order_by(Scene.script_position)
        .limit(1)
    )
    if not scene:
        raise Conflict(msg("methods.exampleEdited"))
    if creating:
        drafts = [
            schemas.ShotBrief(
                title=shot.title,
                description=shot.direction,
                dialogue=shot.dialogue,
                still_prompt=shot.direction,
                motion_prompt=shot.direction,
                duration_sec=shot.seconds,
                shot_size=shot.size,
                camera_move=shot.move,
                aspect_ratio=manifest.ratio,
                source_quotes=[shot.direction],
            )
            for shot in manifest.shots
        ]
        breakdown.fill_empty_scenes(db, ctx, [(scene, drafts)], [])
        shots = db.scalars(select(Shot).where(Shot.scene_id == scene.id).order_by(Shot.ordinal))
        for shot, file, frame in zip(shots, prepared, manifest.shots, strict=True):
            if frame.still_motion:
                shot.storyboard = {**shot.storyboard, "still_motion": frame.still_motion.stored()}
            image = store_uploaded_media(db, ctx, "shot", shot.id, file)
            adoption.select_output(db, ctx, image, check_expected=True)
    return {"script_id": script_id, "scene_id": scene.id}
