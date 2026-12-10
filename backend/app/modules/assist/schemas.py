"""assist DTO。"""
import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator
from app.core.localization import display
from app.modules.skill.schemas import SkillUse


class CreateChatIn(BaseModel):
    target_type: str
    target_id: uuid.UUID
    title: str | None = None


class ProposalOut(BaseModel):
    summary: str = ""
    ops: list[dict] = Field(default_factory=list)
    needs_clarification: bool = False
    preview: dict | None = None  # dry-run 后的对象新状态(供前端预览/diff)
    applied_at: str | None = None
    changes: list[dict] = Field(default_factory=list)
    undone_at: str | None = None
    can_undo: bool = False


class MessageOut(BaseModel):
    id: str
    role: str
    content: str = ""
    created_at: str | None = None
    proposal: ProposalOut | None = None
    skills: list[dict] = Field(default_factory=list)
    scope_label: str | None = None
    sources: list[dict] = Field(default_factory=list)


class ChatOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    target_type: str
    target_id: uuid.UUID
    title: str | None = None
    created_at: datetime
    messages: list[MessageOut] = Field(default_factory=list)


class ChatDetailOut(ChatOut):
    state: dict | None = None  # 目标对象当前状态


class WritingFocus(BaseModel):
    mode: Literal["document", "scene", "paragraphs", "selection", "cursor"]
    revision: str = Field(pattern=r"^[a-f0-9]{64}$")
    block_id: str | None = Field(default=None, max_length=160)
    through_id: str | None = Field(default=None, max_length=160)
    start: int = Field(default=0, ge=0)
    end: int = Field(default=0, ge=0)


class PostMessageIn(BaseModel):
    model_provider: str | None = Field(default=None, min_length=1, max_length=160)
    content: str
    focus: WritingFocus | None = None
    read_only: bool = False
    skills: list[SkillUse] = Field(default_factory=list, max_length=4)
    engine: str | None = None  # 可选:强制 mock / cloud_llm

    @model_validator(mode="after")
    def check_model_engine(self):
        if self.model_provider and self.engine not in (None, "cloud_llm"):
            raise ValueError(display('assist.whenSpecifyingTheTextModelYouNeedToUse'))
        return self


class SendMessageOut(BaseModel):
    chat_id: uuid.UUID
    message: MessageOut  # 助手回复(含提议与预览)


class ApplyOut(BaseModel):
    applied: bool
    state: dict | None = None
    version_id: str | None = None
