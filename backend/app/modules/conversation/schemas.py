import uuid
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.core.localization import display, msg, render_labels
from app.core.media_limits import CHAT_ATTACHMENT_LIMIT, GENERATION_REFERENCE_LIMIT
from app.modules.generation.workbench import Reference
from app.modules.harness.assembly_settings import CutRevision
from app.modules.harness.assembly_settings import Settings as AssemblySettings
from app.modules.harness.project_tools import FileReference
from app.modules.skill.schemas import SkillUse
from app.modules.tools.contracts import Target


class Create(BaseModel):
    work_id: uuid.UUID | None = None
    id: uuid.UUID = Field(default_factory=uuid.uuid4)
    title: str = Field(default="新的对话", min_length=1, max_length=120)

    @field_validator("title")
    @classmethod
    def clean_title(cls, value):
        if not value.strip():
            raise ValueError(display('conversation.nameCannotBeEmpty'))
        return value.strip()


class Update(BaseModel):
    work_id: uuid.UUID | None = None
    title: str | None = Field(default=None, min_length=1, max_length=120)
    archived: bool | None = None

    @field_validator("title")
    @classmethod
    def clean_title(cls, value):
        if value is not None and not value.strip():
            raise ValueError(display('conversation.nameCannotBeEmpty'))
        return value.strip() if value is not None else None


class MediaRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    provider: str = Field(min_length=1, max_length=120)
    request_type: Literal["image", "video", "audio"]
    provider_params: dict[str, str | int | float | bool] = Field(default_factory=dict)
    references: list[Reference] = Field(default_factory=list, max_length=GENERATION_REFERENCE_LIMIT)


class AttachmentInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    attachment_id: uuid.UUID
    role: Literal["reference", "first_frame", "last_frame"] = "reference"


class ProductionControl(BaseModel):
    model_config = ConfigDict(extra="forbid")
    run_id: uuid.UUID
    action: Literal[
        "steer", "reply", "approve_plan", "restore_image", "guidance", "confirm_guidance",
        "respond",
        "ask", "interact", "progress", "append", "revoke_automation",
        "revise_cut",
        "approve_tool", "reject_tool", "update_limits", "resume_receipt",
    ]
    review_id: uuid.UUID | None = Field(default=None, exclude_if=lambda v: v is None)
    limits: dict[str, int] = Field(default_factory=dict, exclude_if=lambda v: not v)
    expected_revision: int = Field(ge=1)
    expected_event_sequence: int | None = Field(default=None, ge=0, exclude_if=lambda v: v is None)
    start_if_completed: bool = Field(default=False, exclude_if=lambda v: not v)
    task_ids: list[uuid.UUID] = Field(default_factory=list, max_length=256)
    budget_points: int | None = Field(default=None, ge=0, le=1000000)
    guidance_id: uuid.UUID | None = None
    assembly: AssemblySettings | None = Field(default=None, exclude_if=lambda v: v is None)
    accept_input_change: bool = Field(default=False, strict=True, exclude_if=lambda v: not v)
    restore_role: Literal["reference", "first_frame", "last_frame"] | None = Field(
        default=None, exclude_if=lambda v: v is None,
    )
    cut: CutRevision | None = Field(default=None, exclude_if=lambda v: v is None)

    @model_validator(mode="after")
    def operation(self):
        from app.modules.harness.schemas import Control as RunControl

        if ((self.action == "restore_image") != (self.restore_role is not None)
                or (self.accept_input_change and self.action != "approve_plan")):
            raise ValueError(render_labels(msg("harness.invalidProposal")))
        if (self.action == "revise_cut") != (self.cut is not None):
            raise ValueError(display("harness.assemblyRevisionOnly"))
        if self.assembly is not None and self.action != "approve_plan":
            raise ValueError(display("harness.assemblyPlanOnly"))

        if (
            self.expected_event_sequence is not None or self.start_if_completed
        ) and self.action not in {"respond", "interact"}:
            raise ValueError(render_labels(msg("conversation.reviewId")))
        if self.action in {
            "revise_cut", "approve_tool", "reject_tool", "resume_receipt", "update_limits",
            "restore_image",
        }:
            RunControl(
                request_key=uuid.UUID(int=0), expected_revision=self.expected_revision,
                action=self.action, task_ids=self.task_ids,
                review_id=self.review_id, limits=self.limits,
                cut=self.cut, budget_points=self.budget_points, restore_role=self.restore_role,
            )
        elif (self.review_id and self.action != "approve_plan") or self.limits:
            raise ValueError(render_labels(msg("conversation.reviewId")))
        return self


class CutSelection(BaseModel):
    timeline_id: uuid.UUID
    revision: int = Field(ge=0)
    clip_id: uuid.UUID | None = None
    track: Literal["audio", "visuals", "subtitles"] | None = Field(
        default=None, exclude_if=lambda v: v is None
    )
    start_ms: int = Field(ge=0, le=1_800_000)
    end_ms: int = Field(gt=0, le=1_800_000)


class AgentOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")
    allow_web: bool = Field(default=False, exclude_if=lambda value: not value)
    profile: Literal["standard", "extended", "auto"] = "standard"
    use_memory: bool = True
    use_history: bool = Field(default=True, exclude_if=lambda value: value)
    auto_memory: bool = Field(default=False, exclude_if=lambda value: not value)
    allow_sandbox: bool = False


class GenerationConsent(BaseModel):
    """Explicit user consent for one run. Never populated by a model or plan."""

    model_config = ConfigDict(extra="forbid")
    mode: Literal["smart", "continuous"]
    media: list[Literal["image", "video", "audio"]] = Field(min_length=1, max_length=3)
    budget_points: int = Field(strict=True, ge=1, le=1000000)
    max_outputs: int = Field(strict=True, ge=1, le=256)

    @field_validator("media")
    @classmethod
    def distinct_media(cls, values):
        return list(dict.fromkeys(values))


class ChangeAutomation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_key: uuid.UUID
    expected_revision: int = Field(strict=True, ge=1)
    expected_version: int = Field(strict=True, ge=0)
    # A null choice restores manual review. Absence is never a command.
    automation: GenerationConsent | None
    pending_event_sequence: int | None = Field(default=None, strict=True, ge=0)


class SearchReference(BaseModel):
    model_config = ConfigDict(extra="forbid")
    message_id: uuid.UUID
    source_id: str = Field(pattern=r"^w[0-9a-f]{10}$")


class Send(BaseModel):
    cloud_documents: list[uuid.UUID] = Field(
        default_factory=list, max_length=4, exclude_if=lambda v: not v
    )
    web_references: list[SearchReference] = Field(
        default_factory=list, max_length=4, exclude_if=lambda v: not v,
    )
    search_focus: Literal["web", "image", "video"] | None = Field(
        default=None, exclude_if=lambda v: v is None
    )
    assistant_revision: tuple[int, int] | None = Field(default=None, exclude_if=lambda v: v is None)
    automation: GenerationConsent | None = Field(default=None, exclude_if=lambda v: v is None)
    project_files: list[FileReference] = Field(
        default_factory=list, max_length=12, exclude_if=lambda v: not v
    )
    agent_options: AgentOptions | None = Field(default=None, exclude_if=lambda v: v is None)
    content: str = Field(default="", max_length=8000)
    request_key: uuid.UUID
    model_provider: str | None = Field(default=None, max_length=120)
    mode: Literal["standard", "test"] = "standard"
    scope: list[Target] = Field(default_factory=list, max_length=12)
    skills: list[SkillUse] = Field(default_factory=list, max_length=3)
    media: MediaRequest | None = None
    production: ProductionControl | None = None
    attachments: list[AttachmentInput] = Field(
        default_factory=list, max_length=GENERATION_REFERENCE_LIMIT
    )
    references: list[Reference] = Field(default_factory=list, max_length=CHAT_ATTACHMENT_LIMIT)
    cut_selection: CutSelection | None = None

    @model_validator(mode="after")
    def media_controls(self):
        research = self.search_focus or self.web_references or self.cloud_documents
        if research and (self.media or self.production):
            raise ValueError(render_labels(msg("projectTools.chatOnly")))
        if self.project_files and (
            (self.media and (
                self.media.request_type not in {"image", "video"}
                or any(f.kind in {"skill", "media_version"} for f in self.project_files)
            ))
            or (self.production and self.production.action not in {
                "respond", "guidance", "reply", "ask", "interact"
            })
        ):
            raise ValueError(render_labels(msg("projectTools.chatOnly")))
        if not self.content:
            if (
                self.media
                or (self.production and self.production.action not in {
                    "respond", "guidance", "ask", "interact"
                })
                or not (
                    self.attachments or self.references or self.project_files
                    or self.cloud_documents
                )
            ):
                raise ValueError(display('conversation.pleaseFillInTheMessageOrAddTheAttachment'))
            self.content = display("conversation.readSelectedFiles")
        limit = GENERATION_REFERENCE_LIMIT if self.media else CHAT_ATTACHMENT_LIMIT
        references = self.media.references if self.media else self.references
        if len(self.attachments) + len(references) > limit:
            raise ValueError(
                display("conversation.thisTimeYouCanAddUpToLimitReference", limit=limit)
            )
        if len({a.attachment_id for a in self.attachments}) != len(self.attachments):
            raise ValueError(display('conversation.theSameAttachmentCannotBeAddedRepeatedly'))
        if self.media and self.references:
            raise ValueError(
                display("conversation.generateReferencePleaseUseTheReferenceGeneratedInThis")
            )
        if self.production and self.media:
            raise ValueError(
                display("conversation.pleaseSendSeparateRequestsForTaskGuidanceAndIndividual")
            )
        if self.media and (self.mode != "standard" or self.scope):
            raise ValueError(
                display("conversation.generateDirectlyInStandardModeWithoutModifyingTheSelected")
            )
        if self.media and len(self.content) > 6000:
            raise ValueError(display('conversation.imageAndVideoPromptsRequireAMaximumOf6000'))
        return self

    @field_validator("content")
    @classmethod
    def clean_content(cls, value):
        return value.strip()


class Control(BaseModel):
    action: Literal["pause", "resume", "cancel"]
    origin: Literal["composer_stop", "message_menu"] | None = None
    request_key: uuid.UUID | None = None
    additional_turns: int = Field(default=0, ge=0, le=12)


class Retry(BaseModel):
    request_key: uuid.UUID
