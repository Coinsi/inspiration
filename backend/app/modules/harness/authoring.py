"""Typed human-reviewed project changes. The kernel can only propose.

All effects use the same project services as the editors, inside the production
control transaction. No domain writes, asset uploads or jobs happen at preview.
"""

import json
import uuid
from typing import Annotated, ClassVar, Literal

from fastapi.encoders import jsonable_encoder
from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    model_validator,
)
from sqlalchemy import func, select

from app.adapters.contracts import StoryboardShotSuggestion
from app.core.errors import CapabilityUnsupported, Conflict, Forbidden, Locked, NotFound
from app.core.localization import label_ref, msg, render_labels
from app.core.permissions import require
from app.models.narrative import Chapter, Scene
from app.models.shot import Shot
from app.models.work import CreativeWork
from app.modules.harness import project_tools
from app.modules.narrative import schemas as narrative_schemas
from app.modules.narrative import service as narrative
from app.modules.tools import capabilities, registry

Title = Annotated[str, Field(min_length=1, max_length=255)]
Tag = Annotated[str, Field(min_length=1, max_length=64)]


def source(db, ctx, kind, ident, lock=False, *, context=None):
    from app.modules.harness.file_pins import require_current

    resource = project_tools.RESOURCES[kind]
    query = project_tools._visible(ctx.project.id, resource).where(resource.model.id == ident)
    if lock:
        query = query.with_for_update(of=resource.model)
    row = db.execute(query).one_or_none()
    if row is None:
        raise NotFound(msg("projectTools.notFound"))
    # The projection already contains updated_at. Respect both the exact
    # file selected in chat and a prior scoped read before freezing a proposal.
    require_current(context, kind, row, editing=True)
    return jsonable_encoder({"kind": kind, **row._mapping})


def ref(kind, row):
    name = getattr(row, "title", None) or getattr(row, "name", None)
    result = {"kind": kind, "id": str(row.id), "name": name}
    if kind == "chapter":
        result.update(
            parent_id=str(row.novel_id), ordinal=row.ordinal, characters=len(row.content or ""),
            expected_updated_at=row.updated_at.isoformat(),
        )
    if hasattr(row, "code"):
        result["code"] = row.code
    if hasattr(row, "revision"):
        result["revision"] = row.revision
    return result


def in_scope(schema, context):
    """Only tools with per-object checks can write under a restricted grant."""
    if not context.scope and not context.input_context.get("narrowed_scope"):
        return True
    kinds = getattr(schema, "target_kinds", ())
    return any(target["target_type"] in kinds for target in context.scope)


def check_scope(context, targets):
    allowed = {(s["target_type"], str(s["target_id"])) for s in context.scope}
    restricted = allowed or context.input_context.get("narrowed_scope")
    if restricted and (not targets or not targets <= allowed):
        raise Forbidden(msg("tools.thisObjectIsNotWithinTheScopeOfAuthorized"))


def writable(item):
    if item.get("status") in {"locked", "archived"}:
        raise Locked(msg("authoring.locked"))


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, allow_inf_nan=False)


class Change(Model):
    summary: str = Field(min_length=1, max_length=280)
    permission: ClassVar[str]
    # Default project-wide changes are unavailable in a targeted turn.
    # Subclasses opt in only when preview also checks the concrete IDs.
    target_kinds: ClassVar[tuple[str, ...]] = ()

    def preview(self, db, ctx, context, *, lock):
        return {}

    def matches_review(self, current, reviewed):
        return current == reviewed

    def apply(self, db, ctx, context, snapshot):
        raise NotImplementedError


def _chapter_text(value: str) -> str:
    if not value.strip():
        raise ValueError(render_labels(msg("authoring.emptyChapter")))
    return value


# Keep the author's indentation and paragraph endings throughout preview,
# fingerprinting and approval. Titles and labels still use normal trimming.
ChapterBody = Annotated[
    str, StringConstraints(strip_whitespace=False, min_length=1, max_length=30000),
    AfterValidator(_chapter_text),
]


class NovelDraft(Change):
    permission = "narrative.edit"
    title: Title
    opening_title: Title
    opening_text: ChapterBody

    def apply(self, db, ctx, context, snapshot):
        novel = narrative.create_novel(db, ctx, self.title)
        first = db.scalar(select(Chapter).where(Chapter.novel_id == novel.id, Chapter.ordinal == 1))
        chapter = narrative.edit_chapter(
            db,
            ctx,
            first.id,
            narrative_schemas.ChapterEdit(
                title=self.opening_title,
                content=self.opening_text,
                expected_revision=first.content_revision,
            ),
        )
        return [
            {**ref("novel", novel), "entries": 1},
            {**ref("chapter", chapter), "parent_name": novel.title},
        ]


class NewChapter(Change):
    permission = "narrative.edit"
    novel_id: uuid.UUID
    title: Title
    content: ChapterBody

    def preview(self, db, ctx, context, *, lock):
        parent = source(db, ctx, "novel", self.novel_id, lock, context=context)
        writable(parent)
        last = db.scalar(select(func.max(Chapter.ordinal)).where(Chapter.novel_id == self.novel_id))
        return {"parent": parent, "ordinal": (last or 0) + 1}

    def apply(self, db, ctx, context, snapshot):
        chapter = narrative.add_chapter(db, ctx, self.novel_id, self.title)
        narrative.edit_chapter(
            db,
            ctx,
            chapter.id,
            narrative_schemas.ChapterEdit(
                title=self.title,
                content=self.content,
                expected_revision=chapter.content_revision,
            ),
        )
        return [{**ref("chapter", chapter), "parent_name": snapshot["parent"]["name"]}]


class Block(Model):
    block_type: Literal["action", "character", "dialogue", "parenthetical", "transition"]
    text: str = Field(min_length=1, max_length=4000)


class SceneDraft(Model):
    heading: Title
    blocks: list[Block] = Field(min_length=1, max_length=80)


class Screenplay(Change):
    permission = "narrative.edit"
    title: Title
    scenes: list[SceneDraft] = Field(min_length=1, max_length=20)
    source_chapter_id: uuid.UUID | None = None
    link_to_current_work: bool = False

    def preview(self, db, ctx, context, *, lock):
        result = {"scene_count": len(self.scenes)}
        if self.source_chapter_id:
            result["source"] = source(
                db, ctx, "chapter", self.source_chapter_id, lock, context=context
            )
        if self.link_to_current_work:
            if not context.work_id:
                raise Conflict(msg("authoring.selectWork"))
            work = source(db, ctx, "work", uuid.UUID(str(context.work_id)), lock, context=context)
            if work["script_id"]:
                raise Conflict(msg("authoring.alreadyLinked"))
            result["work"] = work
        return result

    def apply(self, db, ctx, context, snapshot):
        script = narrative.create_script(db, ctx, self.title)
        script.source_chapter_id = self.source_chapter_id
        db.flush()
        blocks = []
        for scene in self.scenes:
            blocks.append({"block_type": "scene_heading", "text": scene.heading})
            blocks.extend(block.model_dump() for block in scene.blocks)
        narrative.update_script_blocks(db, ctx, script.id, blocks, script.content_revision)
        if self.link_to_current_work:
            work = db.get(CreativeWork, uuid.UUID(str(context.work_id)), populate_existing=True)
            work.script_id = script.id
        return [
            ref("script", script),
            *(
                {**ref("scene", scene), "parent_name": script.title, "parent_id": str(script.id),
                 "ordinal": scene.ordinal}
                for scene in script.screenplay
            ),
        ]


class DraftShot(StoryboardShotSuggestion):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, allow_inf_nan=False)
    title: Title
    description: str = Field(min_length=1, max_length=3000)
    duration_sec: float | None = Field(default=None, gt=0, le=1800)


class Storyboard(Change):
    target_kinds = ("scene",)
    permission = "shot.edit"
    scene_id: uuid.UUID
    shots: list[DraftShot] = Field(min_length=1, max_length=40)

    def preview(self, db, ctx, context, *, lock):
        check_scope(context, {("scene", str(self.scene_id))})
        scene = source(db, ctx, "scene", self.scene_id, context=context)
        script = source(db, ctx, "script", uuid.UUID(scene["parent_id"]), lock, context=context)
        if lock:
            # Screenplay saves take the script lock before scene locks.
            scene = source(db, ctx, "scene", self.scene_id, True, context=context)
            if scene["parent_id"] != script["id"]:
                raise Conflict(msg("projectTools.changed"))
        writable(scene)
        writable(script)
        # No existing shot is rewritten. Pin both the text and the append position.
        current = db.execute(
            select(func.count(), func.max(Shot.ordinal), func.max(Shot.updated_at)).where(
                Shot.scene_id == self.scene_id
            )
        ).one()
        return {
            "parent": scene,
            "script": script,
            "previous_shots": current[0],
            "last_ordinal": current[1] or 0,
            "latest_change": current[2],
            "shot_count": len(self.shots),
        }

    def apply(self, db, ctx, context, snapshot):
        from app.modules.shot.breakdown import create_drafts

        scene = db.get(Scene, self.scene_id, populate_existing=True)
        shots = create_drafts(db, ctx, scene, self.shots)
        # The final storyboard update can expire updated_at on every object.
        # Capture committed versions in one read while still holding the save lock.
        from app.modules.harness.outline import _files

        files = _files(db, ctx, "shot", [str(shot.id) for shot in shots])
        return [
            {**ref("shot", shot), **pin, "parent_name": scene.title, "parent_id": str(scene.id),
             "ordinal": shot.ordinal}
            for shot, pin in zip(shots, files, strict=True)
        ]


class NewAsset(Change):
    permission = "asset.edit"
    type: Literal["character", "prop", "location", "costume", "vehicle", "style"]
    name: Title
    description: str = Field(min_length=1, max_length=12000)
    tags: list[Tag] = Field(default_factory=list, max_length=32)

    def apply(self, db, ctx, context, snapshot):
        from app.modules.asset import schemas, service

        asset = service.create(
            db,
            ctx,
            schemas.AssetIn(
                type=self.type,
                name=self.name,
                summary=self.description,
                tags=self.tags,
            ),
        )
        return [ref("asset", asset)]


class NewSetting(Change):
    permission = "narrative.edit"
    novel_id: uuid.UUID | None = None
    category: str = Field(min_length=1, max_length=32)
    name: Title
    content: str = Field(min_length=1, max_length=16000)

    def preview(self, db, ctx, context, *, lock):
        if not self.novel_id:
            return {}
        parent = source(db, ctx, "novel", self.novel_id, lock, context=context)
        writable(parent)
        return {"parent": parent}

    def apply(self, db, ctx, context, snapshot):
        from app.modules.setting import schemas, service

        return [
            ref(
                "setting",
                service.create_setting(
                    db,
                    ctx,
                    schemas.SettingIn(**self.model_dump(exclude={"summary"})),
                ),
            )
        ]


class NewPrompt(Change):
    permission = "prompt.edit"
    kind: Literal["prompt", "fragment"]
    name: Title
    positive: str = Field(min_length=1, max_length=16000)
    negative: str = Field(default="", max_length=8000)
    tags: list[Tag] = Field(default_factory=list, max_length=32)
    category: str | None = Field(default=None, min_length=1, max_length=32)

    @model_validator(mode="after")
    def prompt_fields(self):
        if (self.kind == "fragment" and (self.negative or self.tags)) or (
            self.kind == "prompt" and self.category
        ):
            raise ValueError(render_labels(msg("authoring.promptFields")))
        return self

    def apply(self, db, ctx, context, snapshot):
        from app.modules.prompt import schemas, service

        if self.kind == "fragment":
            prompt = service.create_fragment(
                db,
                ctx,
                schemas.FragmentIn(
                    name=self.name,
                    text=self.positive,
                    category=self.category or "custom",
                ),
            )
        else:
            prompt = service.create_prompt(
                db,
                ctx,
                schemas.PromptIn(
                    name=self.name,
                    positive=self.positive,
                    negative=self.negative,
                    tags=self.tags,
                ),
            )
        return [ref(self.kind, prompt)]


STORY_TOOLS = {
    "story.create_novel": NovelDraft,
    "story.append_chapter": NewChapter,
    "story.create_script": Screenplay,
    "story.append_shots": Storyboard,
    "project.create_asset": NewAsset,
    "project.create_setting": NewSetting,
    "project.save_prompt": NewPrompt,
}


def tools():
    from app.modules.harness.library_import import IMPORT, ImportAttachment
    from app.modules.harness.project_changes import EDITS
    from app.modules.harness.project_decisions import CHOICES
    from app.modules.harness.shot_changes import TOOL as UPDATE_SHOTS
    from app.modules.harness.shot_changes import ShotUpdate
    from app.modules.harness.studio_changes import STUDIO_TOOLS
    from app.modules.harness.timeline_changes import TOOL as UPDATE_TIMELINE
    from app.modules.harness.timeline_changes import TimelineUpdate
    from app.modules.harness.transcript_changes import TRANSCRIPT_TOOLS

    return {
        **STORY_TOOLS, **STUDIO_TOOLS, **EDITS, **CHOICES, **TRANSCRIPT_TOOLS,
        IMPORT: ImportAttachment, UPDATE_TIMELINE: TimelineUpdate, UPDATE_SHOTS: ShotUpdate,
    }


def chat_reviews():
    return {"object.propose_edit", "memory.propose", "sandbox.run", *tools()}


def _snapshot(db, ctx, context, args, *, lock=False):
    if not context.input_context.get("conversation_id"):
        raise Forbidden(msg("authoring.chatOnly"))
    require(ctx.role, "agent.run")
    require(ctx.role, args.permission)
    if not in_scope(type(args), context):
        raise Forbidden(msg("tools.thisObjectIsNotWithinTheScopeOfAuthorized"))
    # Default-expanded nested DTOs (e.g. canvas nodes) must still fit the
    # registry on approval. Never offer a change that cannot be replayed.
    if len(json.dumps(args.model_dump(mode="json"), ensure_ascii=False)) > 64000:
        raise CapabilityUnsupported(msg("tools.theToolParametersAreTooLarge"))
    return jsonable_encoder(
        {
            "summary": args.summary,
            "fingerprint": registry.fingerprint(args.model_dump(mode="json")),
            **args.preview(db, ctx, context, lock=lock),
        }
    )


def propose(db, ctx, context, args):
    return _snapshot(db, ctx, context, args)


def approve(db, ctx, context, args, snapshot):
    # Only the versioned production command can supply a review ID. It holds
    # the run lock and records the decision and its domain changes atomically.
    if not context.input_context.get("approval_key"):
        raise Forbidden(msg("authoring.chatOnly"))
    if not args.matches_review(_snapshot(db, ctx, context, args, lock=True), snapshot):
        raise Conflict(msg("projectTools.changed"))
    created = args.apply(db, ctx, context, snapshot)
    db.flush()
    return {"status": "saved", "resources": created, "summary": args.summary}


def register_tools():
    for name, schema in tools().items():
        if name in registry.CATALOG:
            continue
        registry.register(
            registry.Tool(name, label_ref(f"tools.{name}"), schema, review=True, group="authoring"),
            propose,
            approve,
        )
        capabilities.register_contract(
            name,
            capabilities.ToolPolicy(
                effect="candidate",
                permissions=("agent.run", schema.permission),
                scope="conversation",
                idempotency="proposal_only",
                cancellation="not_applicable",
                recovery="repeat_proposal",
                output_kind="project_draft",
            ),
        )
