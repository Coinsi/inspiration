"""shot DTO。"""
import uuid
from typing import Literal
from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.models.enums import ProductionStatus, RefMode
from app.modules.media.motion import StillMotion, custom_framing


class SelectedPreview(BaseModel):
    generation_id: uuid.UUID
    type: Literal["image", "video"] | None = None
    blob_hash: str | None = None


class ShotOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    code: str
    scene_id: uuid.UUID
    ordinal: int
    title: str | None
    description: str
    production_status: ProductionStatus
    prompt_override: str | None
    selected_generation_id: uuid.UUID | None
    created_at: datetime | None = None
    # 关联上下文(镜头 → 场次 → 章节 → 小说),单镜头查询时为空,看板列表会填充
    script_id: uuid.UUID | None = None
    script_title: str | None = None
    selected_preview: SelectedPreview | None = None
    scene_code: str | None = None
    scene_title: str | None = None
    chapter_id: uuid.UUID | None = None
    chapter_ordinal: int | None = None
    chapter_title: str | None = None
    novel_id: uuid.UUID | None = None
    novel_title: str | None = None
    storyboard: dict = Field(default_factory=dict)


class MotionReview(BaseModel):
    generation_id: uuid.UUID
    motion: StillMotion | None
    duration_sec: float | int | str | None


class ShotUpdate(BaseModel):
    motion_review: MotionReview | None = None
    title: str | None = Field(default=None, max_length=255)
    description: str | None = None
    prompt_override: str | None = None
    storyboard: dict | None = None  # 传入则按 key 合并到现有分镜规格

    @field_validator("storyboard")
    @classmethod
    def validate_motion(cls, board):
        if board and board.get("still_motion") is not None:
            return {**board, "still_motion": custom_framing(board["still_motion"]).stored()}
        return board


class StoryboardMedia(BaseModel):
    type: Literal["image", "video"]
    blob_hash: str


class StoryboardCastMember(BaseModel):
    asset_id: uuid.UUID
    name: str
    removed: bool


class StoryboardReference(BaseModel):
    name: str
    kind: str
    source: Literal["asset", "media"]
    removed: bool


class StoryboardShot(ShotOut):
    references: list[StoryboardReference] = Field(default_factory=list)
    cast: list[StoryboardCastMember] = Field(default_factory=list)
    selected_media: StoryboardMedia | None = None


class SceneVisuals(BaseModel):
    brief: str = Field(max_length=4000)
    previous: str = Field(max_length=4000)


class ShotCreate(BaseModel):
    title: str | None = Field(default=None, max_length=255)
    description: str = ""


class ReorderIn(BaseModel):
    shot_ids: list[uuid.UUID] = Field(default_factory=list)


class ShotSelection(BaseModel):
    shot_ids: list[uuid.UUID] = Field(min_length=1)


class ShotChangeCount(BaseModel):
    changed: int


class RemovedShotOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    code: str
    title: str | None
    ordinal: int
    deleted_at: datetime


class AssetUsage(BaseModel):
    aspects: list[Literal["face", "wardrobe", "layout", "light", "appearance"]] = Field(
        default_factory=list
    )
    look: str = Field(default="", max_length=120)
    evidence: str = Field(default="", max_length=500)


class AssetRefIn(BaseModel):
    resolves_subject: str | None = Field(default=None, max_length=255)
    asset_id: uuid.UUID
    role: str = "character"
    ref_mode: RefMode = RefMode.floating
    pinned_version_id: uuid.UUID | None = None
    usage: AssetUsage | None = None


class SetAssetRefsIn(BaseModel):
    refs: list[AssetRefIn] = Field(default_factory=list)


class AssetRefOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    asset_id: uuid.UUID
    asset_name: str | None = None
    asset_removed: bool = False
    role: str
    ref_mode: RefMode
    pinned_version_id: uuid.UUID | None
    ordinal: int
    usage: AssetUsage = Field(default_factory=AssetUsage)


class TransitionIn(BaseModel):
    to: ProductionStatus


class ComposeOut(BaseModel):
    final_prompt: str
    parts: list[str]
    overridden: bool


class BoardOut(BaseModel):
    total: int
    by_status: dict[str, int]


class ProductionReference(BaseModel):
    asset_id: uuid.UUID
    name: str
    role: str
    ref_mode: RefMode
    reference_hash: str | None = None
    asset_cover: str | None = None
    look: str = ""
    scene_element_id: uuid.UUID | None = None
    scene_direction: str = ""
    scene_reference: bool = False
    unavailable: bool = False
