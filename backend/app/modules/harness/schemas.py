"""Versioned kernel and orchestration contracts. State transitions live in service."""

import uuid
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.core.localization import display, msg, render_labels
from app.modules.harness.assembly_settings import CutRevision
from app.modules.harness.assembly_settings import Settings as AssemblySettings
from app.modules.harness.guidance import Decision as GuidanceDecision
from app.modules.skill.schemas import SkillUse
from app.modules.tools.contracts import Target


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Policy(Strict):
    max_parallel: int = Field(default=3, ge=1, le=8)
    max_tasks: int = Field(default=64, ge=1, le=256)
    max_actions: int = Field(default=40, ge=1, le=400)
    max_total_actions: int = Field(default=240, ge=1, le=2000)
    max_active_seconds: int = Field(default=7200, ge=60, le=30 * 86400)
    max_preview_jobs: int = Field(default=12, ge=0, le=100)
    max_model_tokens: int = Field(default=4000000, ge=0, le=100000000)
    max_model_output_tokens: int = Field(default=8192, ge=256, le=32768)
    max_output_storage_bytes: int = Field(default=2147483648, ge=0, le=107374182400)
    max_media_transfer_bytes: int = Field(default=4294967296, ge=0, le=214748364800)
    max_depth: int = Field(default=3, ge=0, le=5)
    max_retries: int = Field(default=2, ge=0, le=5)
    # Omit the opt-in field to preserve historical idempotency fingerprints.
    max_model_service_retries: int | None = Field(
        default=None, ge=0, le=6, exclude_if=lambda v: v is None
    )
    effects: list[Literal["read", "candidate", "generate", "preview"]] = Field(
        default_factory=lambda: ["read", "candidate", "preview"]
    )
    budget_points: int = Field(default=0, ge=0, le=1000000)


class TaskSpec(Strict):
    key: str = Field(min_length=1, max_length=80, pattern=r"^[a-zA-Z0-9_.-]+$")
    goal: str = Field(min_length=1, max_length=8000)
    role: str = Field(default="worker", min_length=1, max_length=40)
    kind: Literal["agent", "tool"] = "agent"
    dependencies: list[str] = Field(default_factory=list, max_length=64)
    tools: list[str] = Field(default_factory=list, max_length=32)
    tool: str | None = Field(default=None, max_length=120)
    arguments: dict = Field(default_factory=dict)
    expected_output: Literal["reply", "artifact", "candidate", "observation"] = "reply"
    references: list[dict] = Field(default_factory=list, max_length=32)
    output_requirements: dict = Field(default_factory=dict, validate_default=True)
    quality_requirements: dict = Field(default_factory=dict)
    scope: list[Target] | None = Field(default=None, max_length=64)
    allowed_tools: list[str] | None = Field(default=None, max_length=64)

    # Validate nested dictionaries on the field. Retries need the full path
    # (e.g. quality_requirements.criteria.0.kind) to correct a bad decision.
    @field_validator("output_requirements")
    @classmethod
    def output_contract(cls, value):
        from app.modules.harness.technical_validation import Expectations

        result = Expectations.model_validate(value).model_dump(exclude_none=True)
        low = result.get("min_duration_ms", 0)
        high = result.get("max_duration_ms", float("inf"))
        if not low <= result.get("duration_ms", low) <= high:
            raise ValueError("The requested duration must fit within the timing limits")
        if result.get("media_type") == "image" and (low or "max_duration_ms" in result):
            raise ValueError("Images have no duration")
        return result

    @field_validator("quality_requirements")
    @classmethod
    def quality_contract(cls, value):
        if not value:
            return value
        from app.modules.harness.quality_tools import QualityRequirements

        return QualityRequirements.model_validate(value).model_dump(mode="json")

    @model_validator(mode="after")
    def operation(self):
        if self.quality_requirements:
            if (
                self.quality_requirements.get("criteria")
                or self.quality_requirements.get("require_human_review")
            ) and self.expected_output != "artifact":
                raise ValueError(
                    display("harness.creativeAndHumanReviewRequirementsMustCorrespondToThe")
                )
            if self.kind == "tool":
                raise ValueError(
                    display('harness.stepsInvolvingCreativeOrManualAcceptanceRequirementsRequireInspection')
                )
        if self.kind == "tool" and not self.tool:
            raise ValueError(display('harness.theToolTaskMustSpecifyTheTool'))
        if self.kind == "agent" and self.tool:
            raise ValueError(display('harness.theAgentTaskUsesAStructuredActionSelectionTool'))
        if len(set(self.dependencies)) != len(self.dependencies):
            raise ValueError(display('harness.theTasksCannotBeRepeated'))
        return self


class Plan(Strict):
    summary: str = Field(min_length=1, max_length=4000)
    tasks: list[TaskSpec] = Field(min_length=1, max_length=64)

    @model_validator(mode="after")
    def dag(self):
        nodes = {t.key: t for t in self.tasks}
        if len(nodes) != len(self.tasks):
            raise ValueError(display('harness.taskNameMustBeUnique'))
        visited, visiting = set(), set()

        def visit(key):
            if key not in nodes:
                raise ValueError("任务依赖不存在")
            if key in visiting:
                raise ValueError("任务依赖不能循环")
            if key in visited:
                return
            visiting.add(key)
            for dep in nodes[key].dependencies:
                visit(dep)
            visiting.remove(key)
            visited.add(key)

        for key in nodes:
            visit(key)
        return self


class Create(Strict):
    goal: str = Field(min_length=1, max_length=8000)
    request_key: uuid.UUID
    work_id: uuid.UUID | None = None
    conversation_id: uuid.UUID | None = None
    engine: str = Field(default="cloud_llm", min_length=1, max_length=64)
    model_provider: str | None = Field(default=None, max_length=120)
    scope: list[Target] = Field(default_factory=list, max_length=64)
    references: list[dict] = Field(default_factory=list, max_length=32)
    skills: list[uuid.UUID] = Field(default_factory=list, max_length=8)
    skill_versions: list[SkillUse] = Field(default_factory=list, max_length=8)
    policy: Policy = Field(default_factory=Policy)
    plan: Plan | None = None


class Control(Strict):
    request_key: uuid.UUID
    expected_revision: int = Field(ge=1)
    action: Literal[
        "pause",
        "pause_after_stage",
        "clear_stage_pause",
        "revise_stage",
        "resume",
        "cancel",
        "retry",
        "steer",
        "approve_plan",
        "restore_image",
        "reply",
        "revise_cut",
        "approve_tool",
        "reject_tool",
        "update_limits",
        "resume_receipt",
        "recheck_media",
    ]
    stage: int | None = Field(
        default=None, ge=1, le=64, strict=True, exclude_if=lambda v: v is None
    )
    task_ids: list[uuid.UUID] = Field(default_factory=list, max_length=256)
    message: str = Field(default="", max_length=8000)
    budget_points: int | None = Field(default=None, ge=0, le=1000000)
    review_id: uuid.UUID | None = None
    assembly: AssemblySettings | None = Field(default=None, exclude_if=lambda v: v is None)
    accept_input_change: bool = Field(default=False, strict=True, exclude_if=lambda v: not v)
    restore_role: Literal["reference", "first_frame", "last_frame"] | None = Field(
        default=None, exclude_if=lambda v: v is None,
    )
    cut: CutRevision | None = Field(default=None, exclude_if=lambda v: v is None)
    limits: dict[str, int] = Field(default_factory=dict)

    @model_validator(mode="after")
    def content(self):
        if (self.action in {"pause_after_stage", "revise_stage"}) != (self.stage is not None):
            raise ValueError(render_labels(msg("harness.stageChanged")))
        if self.action in {"pause_after_stage", "clear_stage_pause", "revise_stage"} and (
            self.task_ids or self.review_id or self.budget_points is not None
            or (self.action == "revise_stage") != bool(self.message.strip())
        ):
            raise ValueError(render_labels(msg("harness.stageChanged")))
        if (self.action == "restore_image") != (self.restore_role is not None) or (
            self.accept_input_change and self.action != "approve_plan"
        ) or (self.restore_role and (
            self.budget_points is not None or self.review_id or self.task_ids
        )):
            raise ValueError(render_labels(msg("harness.invalidProposal")))
        if (self.action == "revise_cut") != (self.cut is not None):
            raise ValueError(display("harness.assemblyRevisionOnly"))
        if self.assembly is not None and self.action != "approve_plan":
            raise ValueError(display("harness.assemblyPlanOnly"))
        if self.cut is not None and self.budget_points is not None:
            raise ValueError(display("harness.assemblyRevisionOnly"))
        if self.action == "resume_receipt" and len(self.task_ids) != 1:
            raise ValueError(display('harness.selectASingleStepWhereYouNeedToReceive'))
        if self.action == "recheck_media" and len(self.task_ids) != 1:
            raise ValueError(display("harness.recheckOne"))
        if self.action == "update_limits":
            valid = set(Policy.model_fields) - {"effects", "budget_points"}
            if not self.limits or not set(self.limits) <= valid:
                raise ValueError(display('harness.pleaseSelectAValidProductionResourceLimit'))
            Policy.model_validate(self.limits)
        elif self.limits:
            raise ValueError(display('harness.theAdjustmentOfTheLimitRequiresASeparateUpdate'))
        if self.action in {"steer", "reply"} and not self.message.strip():
            raise ValueError(display('harness.pleaseFillInTheGuidanceOrReply'))
        if self.action in {"revise_cut", "approve_tool", "reject_tool"} and (
            len(self.task_ids) != 1 or not self.review_id
        ):
            raise ValueError(display('harness.pleaseSelectTheStepsToBeReviewedAndThe'))
        return self


TurnIntent = Literal["answer", "draft", "project", "quote", "image", "video", "audio"]


class Goal(Strict):
    """Describe outcomes in the user's terms. Proof kinds are stable execution boundaries."""

    outcome: str = Field(min_length=1, max_length=360, pattern=r"\S")
    proof: Literal["text", "source", "project", "quote", "image", "audio", "video"]
    deferred: bool = False
    count: int = Field(default=1, ge=1, le=256, strict=True)


SearchKind = Literal["web", "image", "video"]
SearchCount = Annotated[int, Field(ge=1, le=24, strict=True)]


class TurnAction(Strict):
    # The coordinator describes the deliverable of this turn alongside its
    # ordinary next action. Old clients, saved actions and child jobs omit it.
    intent: TurnIntent | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    goals: list[Goal] = Field(default_factory=list, max_length=12, exclude_if=lambda v: not v)
    # Omission is distinct from explicitly deciding that public search is unnecessary.
    # The field never enters a tool's arguments, a permission or an old fingerprint.
    search: dict[SearchKind, SearchCount] | None = Field(
        default=None, exclude_if=lambda value: value is None,
    )

    @field_validator("search")
    @classmethod
    def bounded_search(cls, value):
        if value and sum(value.values()) > 24:
            raise ValueError("At most 24 distinct public sources per turn")
        return value


class ToolAction(TurnAction):
    kind: Literal["tool"]
    more: bool = Field(default=False, strict=True, exclude_if=lambda v: not v)
    part: int | None = Field(default=None, ge=1, le=64, strict=True, exclude_if=lambda v: v is None)
    tool: str = Field(min_length=1, max_length=120)
    arguments: dict = Field(default_factory=dict)
    # A role is a request to bind the one in-focus, already pinned drawing.
    # It is never passed to a provider or used as an authorization.
    reuse_image_as: Literal["reference", "first_frame", "last_frame"] | None = Field(
        default=None, exclude_if=lambda v: v is None,
    )
    message: str = Field(default="", max_length=2000)


class AssemblyOptions(Strict):
    name: str | None = Field(default=None, min_length=1, max_length=120, pattern=r"\S")
    height: Literal[720, 1080] = 720
    aspect_ratio: Literal["16:9", "9:16", "1:1"] = "16:9"
    mute: bool = Field(default=False, strict=True)


class OutlineAction(TurnAction):
    kind: Literal["outline"]
    tools: list[Annotated[str, Field(min_length=1, max_length=120)]] = Field(
        min_length=1, max_length=64
    )
    all_scenes: bool = Field(default=False, strict=True, exclude_if=lambda v: not v)
    manuscript: Literal["selected"] | None = Field(
        default=None, exclude_if=lambda value: value is None,
    )
    storyboard: Literal["selected", "recent"] | None = Field(
        default=None, exclude_if=lambda value: value is None,
    )
    clips: Literal["recent"] | None = Field(
        default=None, exclude_if=lambda value: value is None,
    )
    # Leave persisted pre-assembly actions byte-compatible on replay.
    edit: AssemblyOptions | None = Field(default=None, exclude_if=lambda value: value is None)

    @model_validator(mode="after")
    def outline_entry(self):
        if self.manuscript and (self.storyboard or self.clips):
            raise ValueError("Select one source for the production")
        if self.clips:
            if self.storyboard or self.tools not in (
                ["project.create_timeline"], ["project.create_timeline", "media.export_timeline"],
            ):
                raise ValueError("An existing video set can only start an edit")
        elif self.storyboard:
            if self.tools[0] not in {"media.plan", "media.target_plan"}:
                raise ValueError("A storyboard source requires media.plan first")
        elif len(self.tools) < 2:
            raise ValueError("A one-step outline needs an existing source")
        return self


class FollowupAction(Strict):
    kind: Literal["followup"]
    operation: Literal["reply", "adjust", "append"]


class PlanAction(TurnAction):
    kind: Literal["plan", "delegate"]
    plan: Plan


class QuestionAction(TurnAction):
    kind: Literal["question"]
    message: str = Field(min_length=1, max_length=4000)
    image_choices: list[uuid.UUID] = Field(
        default_factory=list, max_length=6, exclude_if=lambda v: not v
    )


MAX_FINISH_SELECTION = 32


class LibraryDraft(Strict):
    """Metadata for an optional save button. The visible answer is always the full body."""
    kind: Literal["prompt", "fragment", "skill"]
    title: str = Field(min_length=1, max_length=120, pattern=r"\S")
    description: str = Field(default="", max_length=500)


class QuotedPreference(Strict):
    quote: str = Field(min_length=5, max_length=240)
    replaces: uuid.UUID | None = None
    subject: str = Field(default="", max_length=32)
    attribute: str = Field(default="", max_length=32)
    aliases: list[Annotated[str, Field(min_length=2, max_length=32)]] = Field(
        default_factory=list, max_length=5,
    )


class QuotedDecision(Strict):
    kind: Literal["accepted", "changed", "rejected", "deferred"]
    quote: str = Field(min_length=2, max_length=180)


class Continuity(Strict):
    """Optional private retrieval hints. Never part of the visible answer or tool grants."""
    summary: str = Field(default="", max_length=240)
    decision: QuotedDecision | None = None
    topics: list[Annotated[str, Field(min_length=2, max_length=48)]] = Field(
        default_factory=list, max_length=6
    )
    preferences: list[QuotedPreference] = Field(default_factory=list, max_length=3)


class FinishAction(TurnAction):
    kind: Literal["finish"]
    message: str = Field(min_length=1, max_length=8000)
    draft_images: list[uuid.UUID] = Field(
        default_factory=list, max_length=6, exclude_if=lambda v: not v
    )
    # Only needed when distinct deliverables cannot be counted as a list.
    text_items: list[Annotated[str, Field(min_length=1, max_length=8000)]] = Field(
        default_factory=list, max_length=256, exclude_if=lambda items: not items,
    )
    library_draft: LibraryDraft | None = Field(default=None, exclude_if=lambda v: v is None)
    continuity: Continuity | None = Field(default=None, exclude_if=lambda v: v is None)

    @field_validator("continuity", mode="before")
    @classmethod
    def optional_retrieval_hints(cls, value):
        # An invalid hint must never trigger a retry of an otherwise good answer.
        try:
            return Continuity.model_validate(value) if value is not None else None
        except ValueError:
            return None

    artifacts: list[dict] = Field(default_factory=list, max_length=MAX_FINISH_SELECTION)
    quality_report_id: uuid.UUID | None = None
    # Optional so persisted actions and decision fingerprints remain compatible.
    basis: Literal["unrelated", "insufficient"] | None = Field(
        default=None, exclude_if=lambda v: v is None
    )


class WaitAction(TurnAction):
    kind: Literal["wait"]
    change_id: uuid.UUID
    fingerprint: str = Field(min_length=1, max_length=128)
    message: str = Field(default="请审阅工程候选后继续", max_length=2000)


Action = Annotated[
    ToolAction | OutlineAction | PlanAction | QuestionAction
    | FinishAction | WaitAction | GuidanceDecision | FollowupAction,
    Field(discriminator="kind"),
]
