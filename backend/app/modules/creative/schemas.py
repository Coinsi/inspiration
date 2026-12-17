import uuid
from typing import Annotated, Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator

from app.core.cover_image import CoverImage
from app.core.localization import display
from app.modules.skill.schemas import SkillFile, SkillIn

Kind = Literal["prompt", "fragment", "skill"]
Shelf = Literal[
    "market",
    "official",
    "featured",
    "mine",
    "library",
    "favorites",
    "recent",
    "drafts",
    "published",
    "enabled",
    "archived",
]
Category = Literal[
    "general",
    "character",
    "story",
    "shot",
    "edit",
    "quality",
    "style",
    "lighting",
    "camera",
    "image",
    "video",
    "audio",
    "custom",
]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Draft(Strict):
    kind: Kind
    title: str = Field(min_length=1, max_length=120)
    category: Category = "general"
    description: str = Field(default="", max_length=1000)
    body: str = Field(min_length=1, max_length=20000)
    negative: str = Field(default="", max_length=6000)
    tags: list[Annotated[str, Field(min_length=1, max_length=60)]] = Field(
        default_factory=list, max_length=24
    )
    required_tools: list[Annotated[str, Field(min_length=1, max_length=128)]] = Field(
        default_factory=list, max_length=16
    )
    files: list[SkillFile] = Field(default_factory=list, max_length=40)
    example: str = Field(default="", max_length=3000)
    cover_image: CoverImage = ""
    sample_video: str = Field(default="", max_length=2048)
    video_revision: int | None = Field(default=None, ge=1, le=2147483647)

    @model_validator(mode="after")
    def check(self):
        if self.sample_video and self.video_revision:
            raise ValueError(display("creative.videoSource"))
        if self.sample_video:
            from app.adapters.public_web import public_url

            try:
                self.sample_video = public_url(self.sample_video)
            except ValueError:
                raise ValueError(display("creative.invalidVideo")) from None
        if self.kind == "skill":
            self.document()
        elif self.files or self.required_tools:
            raise ValueError(display("creative.skillOnly"))
        return self

    def document(self):
        common = {"name": self.title, "cover_image": self.cover_image}
        if self.kind == "skill":
            category = (
                self.category
                if self.category in ("character", "story", "shot", "edit")
                else "general"
            )
            doc = SkillIn(
                **common,
                description=self.description or self.title,
                instructions=self.body,
                required_tools=self.required_tools,
                category=category,
                source="Inspiration",
                files=self.files,
            ).model_dump()
        elif self.kind == "fragment":
            doc = {**common, "text": self.body, "category": self.category}
        else:
            doc = {**common, "positive": self.body, "negative": self.negative, "tags": self.tags}
        if self.sample_video:
            doc["sample_video"] = self.sample_video
        return doc


class Create(Strict):
    request_key: uuid.UUID
    draft: Draft


class Version(Strict):
    revision: int = Field(ge=1, le=2147483647)


class Update(Version):
    draft: Draft


class VideoDraft(Strict):
    id: uuid.UUID | None = None
    command: Create | Update

    @model_validator(mode="after")
    def target(self):
        if (self.id is None) != isinstance(self.command, Create):
            raise ValueError(display("creative.videoSource"))
        if self.command.draft.sample_video or self.command.draft.video_revision:
            raise ValueError(display("creative.videoSource"))
        return self


class Pin(Version):
    action: Literal[
        "favorite",
        "unfavorite",
        "helpful",
        "unhelpful",
        "save",
        "remove",
        "enable",
        "disable",
        "use",
    ]


class Publish(Version):
    action: Literal["submit", "withdraw", "unlist", "share", "revoke", "archive", "restore"]
    request_key: uuid.UUID


class OfficialRelease(Version):
    action: Literal["publish_official"] = "publish_official"
    request_key: uuid.UUID
    expected_at: AwareDatetime | None


class Review(Version):
    action: Literal["approve", "reject", "remove", "feature", "unfeature"]
    request_key: uuid.UUID
    expected_at: AwareDatetime
    reason: str = Field(default="", max_length=500)


class Share(Strict):
    token: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")


class Install(Version):
    upgrade_from: int | None = Field(default=None, ge=1)
