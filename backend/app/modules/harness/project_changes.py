"""Small, version-pinned updates to existing resources from a chat review.

A proposal contains the requested changes and a bounded before/after preview.
Approval reconstructs them under the editor's row lock and compares the snapshot.
The model cannot submit a whole document in place of a partial edit.
"""

import json
import uuid
from datetime import datetime
from typing import Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, PrivateAttr
from sqlalchemy import select

from app.core.errors import CapabilityUnsupported, Conflict, Forbidden, NotFound
from app.core.localization import msg
from app.models.prompt import Prompt, PromptFragment
from app.modules.canvas import schemas as canvas_schemas
from app.modules.canvas import service as canvas
from app.modules.director import schemas as director_schemas
from app.modules.director import service as director
from app.modules.harness.authoring import Change, Tag, Title, ref
from app.modules.narrative import schemas as stories
from app.modules.narrative import service as narrative
from app.modules.prompt import schemas as prompts
from app.modules.prompt import service as prompt_service
from app.modules.skill import schemas as skill_schemas
from app.modules.skill import service as skills
from app.modules.tools.registry import fingerprint


def _pin(context, kind, row):
    for item in context.input_context.get("project_files", []):
        if (
            item["kind"] == kind
            and str(item["id"]) == str(row.id)
            and datetime.fromisoformat(item["expected_updated_at"]) != row.updated_at
        ):
            raise Conflict(msg("projectTools.changed"))


def _text(value):
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def _difference(field, before, after):
    entry = {"field": field}
    if field in {"node", "edge", "actor"}:
        item = before or after
        label = (item.get("data") or {}).get("label") or item.get("name")
        entry["subject"] = f"{label} · {item['id']}" if label else item["id"]
    # Show only the changed nested settings, not a node's whole generation
    # configuration. JSONB may reorder keys between proposal and approval.
    if isinstance(before, dict) and isinstance(after, dict):
        before, after = _changed_keys(before, after)
    a, b = _text(before), _text(after)
    if max(len(a), len(b)) > 600:
        start = next(
            (i for i, (x, y) in enumerate(zip(a, b, strict=False)) if x != y), min(len(a), len(b))
        )
        lo = max(0, start - 120)

        def excerpt(text):
            if len(text) <= 600:
                return text
            end = lo + 598
            return ("…" if lo else "") + text[lo:end] + ("…" if end < len(text) else "")

        a, b = excerpt(a), excerpt(b)
        entry["clipped"] = True
    return {**entry, "before": a, "after": b}


def _changed_keys(old, new):
    before, after = {}, {}
    for name in old.keys() | new.keys():
        if name in old and name in new:
            a, b = old[name], new[name]
            if a == b:
                continue
            if isinstance(a, dict) and isinstance(b, dict):
                before[name], after[name] = _changed_keys(a, b)
                continue
        if name in old:
            before[name] = old[name]
        if name in new:
            after[name] = new[name]
    return before, after


def _summary(kind, row, changes, source):
    entries = [(field, a, b) for field, a, b in changes if a != b]
    if not entries:
        raise CapabilityUnsupported(msg("authoring.noChanges"))
    return {
        "parent": ref(kind, row),
        "original": fingerprint(source),
        "modified": fingerprint(entries),
        "change_count": len(entries),
        "differences": [_difference(*entry) for entry in entries[:12]],
    }


class Excerpt(BaseModel):
    model_config = ConfigDict(extra="forbid")
    before: str = Field(min_length=1, max_length=8000)
    after: str = Field(max_length=16000)


class ChapterUpdate(Change):
    permission = "narrative.edit"
    # Whitespace in quotes, leading newlines and indentation are significant.
    model_config = ConfigDict(str_strip_whitespace=False)
    chapter_id: uuid.UUID
    expected_updated_at: AwareDatetime
    title: Title | None = None
    edits: list[Excerpt] = Field(default_factory=list, max_length=16)
    append: str = Field(default="", max_length=24000)
    _prepared: tuple = PrivateAttr()

    def preview(self, db, ctx, context, *, lock):
        chapter = narrative._get_chapter(db, ctx.project.id, self.chapter_id, lock=lock)
        _pin(context, "chapter", chapter)
        if chapter.updated_at != self.expected_updated_at:
            raise Conflict(msg("projectTools.changed"))
        original = chapter.content or ""
        positions = []
        for edit in self.edits:
            start = original.find(edit.before)
            if start < 0 or original.rfind(edit.before) != start:
                raise Conflict(msg("authoring.uniqueQuote"))
            positions.append((start, start + len(edit.before), edit))
        offsets = sorted(positions, key=lambda item: item[0])
        pieces, changes, cursor = [], [], 0
        for start, end, edit in offsets:
            if start < cursor:
                raise Conflict(msg("authoring.overlappingQuotes"))
            pieces.extend([original[cursor:start], edit.after])
            changes.append(("passage", edit.before, edit.after))
            cursor = end
        pieces.extend([original[cursor:], self.append])
        title = chapter.title
        if self.title is not None:
            title = stories.NovelUpdate(title=self.title).title
        content = "".join(pieces)
        revision = chapter.content_revision
        if not content.strip():
            raise CapabilityUnsupported(msg("authoring.emptyChapter"))
        if self.append:
            changes.append(("append", "", self.append))
        changes.insert(0, ("title", chapter.title, title))
        if lock:
            self._prepared = chapter, title, content, revision
        return _summary("chapter", chapter, changes, revision)

    def apply(self, db, ctx, context, snapshot):
        return [ref("chapter", narrative.save_chapter(db, *self._prepared))]


class PromptUpdate(Change):
    permission = "prompt.edit"
    kind: Literal["prompt", "fragment"]
    prompt_id: uuid.UUID
    expected_updated_at: AwareDatetime
    name: Title | None = None
    positive: str | None = Field(default=None, min_length=1, max_length=16000)
    negative: str | None = Field(default=None, max_length=8000)
    tags: list[Tag] | None = Field(default=None, max_length=32)
    category: str | None = Field(default=None, min_length=1, max_length=32)
    _prepared: tuple = PrivateAttr()

    def preview(self, db, ctx, context, *, lock):
        model = Prompt if self.kind == "prompt" else PromptFragment
        query = select(model).where(
            model.id == self.prompt_id,
            model.project_id == ctx.project.id,
            model.deleted_at.is_(None),
        )
        if lock:
            query = query.with_for_update().execution_options(populate_existing=True)
        row = db.scalar(query)
        if not row:
            raise NotFound(msg("projectTools.notFound"))
        _pin(context, self.kind, row)
        if row.updated_at != self.expected_updated_at:
            raise Conflict(msg("projectTools.changed"))
        values = self.model_dump(
            include={"name", "positive", "negative", "tags", "category"}, exclude_none=True
        )
        if model is Prompt:
            if "category" in values:
                raise CapabilityUnsupported(msg("authoring.promptFields"))
            data = prompts.PromptUpdate(**values)
        else:
            if "negative" in values or "tags" in values:
                raise CapabilityUnsupported(msg("authoring.promptFields"))
            if "positive" in values:
                values["text"] = values.pop("positive")
            data = prompts.FragmentUpdate(
                name=self.name or row.name,
                category=self.category or row.category,
                text=self.positive or row.text,
                expected_updated_at=self.expected_updated_at,
            )
        changes = [(key, getattr(row, key), value) for key, value in values.items()]
        if lock:
            self._prepared = row, data
        return _summary(self.kind, row, changes, row.updated_at.isoformat())

    def apply(self, db, ctx, context, snapshot):
        update = (
            prompt_service.save_prompt if self.kind == "prompt" else prompt_service.save_fragment
        )
        return [ref(self.kind, update(db, *self._prepared))]


class Items(BaseModel):
    """Edit keyed items by ID. Only specified fields change. Add/remove are explicit."""

    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    add: list[dict] = Field(default_factory=list, max_length=40)
    change: list[dict] = Field(default_factory=list, max_length=40)
    remove: list[str] = Field(default_factory=list, max_length=40)

    def merge(self, current, field, differences):
        values = {str(item["id"]): item for item in current}
        active = set()
        for name, items in (("add", self.add), ("change", self.change), ("remove", self.remove)):
            for item in items:
                key = item if name == "remove" else item.get("id")
                if (
                    not isinstance(key, str)
                    or not key
                    or key in active
                    or (name == "add") == (key in values)
                ):
                    raise Conflict(msg("authoring.itemChanged"))
                active.add(key)
                old = values.get(key)
                if name == "remove":
                    del values[key]
                elif name == "add":
                    values[key] = item
                else:
                    values[key] = _merge(old, item)
                differences.append((field, old, values.get(key)))
        return list(values.values())


def _merge(original, patch):
    result = dict(original)
    for key, value in patch.items():
        if key not in original:
            raise CapabilityUnsupported(msg("authoring.fieldNotFound"))
        if isinstance(value, dict) and isinstance(original[key], dict):
            # Provider-specific parameters are a single validated field.
            if key not in {"params", "provider_params"}:
                value = _merge(original[key], value)
        result[key] = value
    return result


class DocumentUpdate(Change):
    revision: int = Field(ge=0)
    name: str | None = Field(default=None, min_length=1, max_length=120)
    _prepared: tuple = PrivateAttr()

    def check(self, row, context, kind):
        if row.revision != self.revision:
            raise Conflict(msg("projectTools.changed"))
        _pin(context, kind, row)
        return [("name", row.name, self.name or row.name)]


class CanvasUpdate(DocumentUpdate):
    permission = "canvas.edit"
    canvas_id: uuid.UUID
    nodes: Items = Field(default_factory=Items)
    edges: Items = Field(default_factory=Items)

    def preview(self, db, ctx, context, *, lock):
        row = canvas.get_canvas(db, ctx.project.id, self.canvas_id, lock)
        changes = self.check(row, context, "canvas")
        saved = canvas_schemas.Document.model_validate(row.document).model_dump(mode="json")
        document = {
            **saved,
            "nodes": self.nodes.merge(saved["nodes"], "node", changes),
            "edges": self.edges.merge(saved["edges"], "edge", changes),
        }
        doc, frozen, _, _ = canvas.inspect_document(db, ctx.project.id, document, forbid_extra=True)
        if not doc["nodes"]:
            raise CapabilityUnsupported(msg("authoring.emptyCanvas"))
        selected = {(str(item["id"]), item["revision"]) for item in context.skill_snapshot}
        previous = {node["id"]: node["data"]["generate"]["skills"] for node in saved["nodes"]}
        for node in doc["nodes"]:
            pins = node["data"]["generate"]["skills"]
            if pins != previous.get(node["id"], []) and any(
                (s["id"], s["revision"]) not in selected for s in pins
            ):
                raise Forbidden(msg("tools.onlyTheSkillsSelectedByTheUserForThisTask"))
        if lock:
            data = canvas_schemas.Save(
                name=self.name or row.name, revision=row.revision, document=doc
            )
            self._prepared = row, data, doc
        return {
            **_summary("canvas", row, changes, saved),
            "sources": fingerprint(frozen),
            "starts_jobs": False,
        }

    def apply(self, db, ctx, context, snapshot):
        result = canvas.save_validated(db, ctx, *self._prepared)
        return [{"kind": "canvas", **{k: result[k] for k in ("name", "id", "revision")}}]


class DirectorUpdate(DocumentUpdate):
    permission = "director.edit"
    scene_id: uuid.UUID
    objects: Items = Field(default_factory=Items)
    settings: dict = Field(default_factory=dict)

    def preview(self, db, ctx, context, *, lock):
        row = director.get(db, ctx, self.scene_id, lock)
        changes = self.check(row, context, "director")
        saved = director_schemas.Document.model_validate(row.document).model_dump(mode="json")
        if "objects" in self.settings:
            raise CapabilityUnsupported(msg("authoring.fieldNotFound"))
        document = _merge(saved, self.settings)
        document["objects"] = self.objects.merge(saved["objects"], "actor", changes)
        data = director_schemas.Save(
            revision=row.revision, name=self.name or row.name, document=document
        )
        changes.extend((k, saved[k], document[k]) for k in sorted(self.settings))
        if lock:
            self._prepared = row, data
        return _summary("director", row, changes, saved)

    def apply(self, db, ctx, context, snapshot):
        return [ref("director", director.save_scene(db, ctx, *self._prepared))]


class SkillUpdate(Change):
    permission = "skill.edit"
    skill_id: uuid.UUID
    revision: int = Field(ge=1)
    name: str | None = Field(default=None, min_length=1, max_length=120)
    description: str | None = Field(default=None, min_length=1, max_length=1000)
    instructions: str | None = Field(default=None, min_length=1, max_length=20000)
    category: Literal["general", "story", "character", "shot", "edit"] | None = None
    _prepared: tuple = PrivateAttr()

    def preview(self, db, ctx, context, *, lock):
        if not any(
            s["id"] == str(self.skill_id) and s["revision"] == self.revision
            for s in context.skill_snapshot
        ):
            raise Forbidden(msg("tools.onlyTheSkillsSelectedByTheUserForThisTask"))
        row = skills.get(db, ctx.project.id, self.skill_id, lock)
        if row.archived or row.revision != self.revision:
            raise Conflict(msg("projectTools.changed"))
        _pin(context, "skill", row)
        values = self.model_dump(
            include={"name", "description", "instructions", "category"}, exclude_none=True
        )
        data = skill_schemas.Save(**{**row.document, **values, "revision": self.revision})
        if lock:
            self._prepared = row, data
        changes = [(key, row.document.get(key), value) for key, value in values.items()]
        return {**_summary("skill", row, changes, row.revision), "current_run_unchanged": True}

    def apply(self, db, ctx, context, snapshot):
        result = skills.save_locked(db, ctx, *self._prepared)
        return [{"kind": "skill", **{k: result[k] for k in ("name", "id", "revision")}}]


EDITS = {
    "story.edit_chapter": ChapterUpdate,
    "project.update_prompt": PromptUpdate,
    "project.update_canvas": CanvasUpdate,
    "project.update_director_scene": DirectorUpdate,
    "project.update_skill": SkillUpdate,
}
