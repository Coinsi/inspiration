"""Reviewed edits to the existing multi-track editor, using stable usage IDs."""
import copy
import json
import uuid
from typing import Annotated, Literal

from pydantic import Field, PrivateAttr, ValidationError, model_validator
from sqlalchemy import select

from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.models.storage import Blob
from app.models.work import CreativeWork, WorkTimeline
from app.modules.generation import jobs
from app.modules.harness import timeline_tools
from app.modules.harness.authoring import Change, Model, check_scope, ref
from app.modules.harness.studio_changes import Transition
from app.modules.media.timing import duration
from app.modules.timeline import editing
from app.modules.timeline.schemas import TimelineDocumentIn
from app.modules.tools.registry import fingerprint

TOOL = "project.update_timeline"
Offset = Annotated[int, Field(ge=0, le=1_800_000)]
Span = Annotated[int, Field(ge=100, le=1_800_000)]
Unit = Annotated[float, Field(ge=0, le=1)]


class Patch(Model):
    action: Literal["add", "update", "remove"]
    id: uuid.UUID | None = None

    def changes(self):
        return self.model_dump(mode="json", exclude={"track", "action", "id"}, exclude_none=True)

    @model_validator(mode="after")
    def valid(self):
        if (self.action == "add") != (self.id is None):
            raise ValueError("Only an addition may omit the existing usage ID")
        values = self.changes()
        if (self.action == "remove") != (not values):
            raise ValueError("Supply fields for additions and updates only")
        if self.action == "add":
            fields = (
                {"start_ms", "end_ms", "text"} if self.track == "subtitles"
                else {"generation_id", "duration_ms"}
            )
            if not fields <= values.keys():
                raise ValueError("Missing required fields for a new track item")
        if values.get("clear_transition") and values.get("transition"):
            raise ValueError("Choose either a transition or clear_transition")
        return self


class Segment(Patch):
    generation_id: uuid.UUID | None = None
    in_point_ms: Offset | None = None
    duration_ms: Span | None = None


class Picture(Segment):
    track: Literal["items"]
    position: int | None = Field(default=None, ge=1, le=100)
    gap_before_ms: Offset | None = None
    gap_after_ms: Offset | None = None
    transition: Transition | None = None
    clear_transition: Literal[True] | None = None
    note: str | None = Field(default=None, max_length=240)


class Audio(Segment):
    track: Literal["audio"]
    name: str | None = Field(default=None, min_length=1, max_length=255)
    kind: Literal["dialogue", "music", "effect"] | None = None
    start_ms: Offset | None = None
    gain_db: float | None = Field(default=None, ge=-60, le=12)
    fade_in_ms: int | None = Field(default=None, ge=0, le=60_000)
    fade_out_ms: int | None = Field(default=None, ge=0, le=60_000)
    muted: bool | None = None


class Overlay(Segment):
    track: Literal["visuals"]
    name: str | None = Field(default=None, min_length=1, max_length=255)
    layer: int | None = Field(default=None, ge=1, le=3)
    start_ms: Offset | None = None
    x: Unit | None = None
    y: Unit | None = None
    width: float | None = Field(default=None, ge=0.05, le=1)
    height: float | None = Field(default=None, ge=0.05, le=1)
    opacity: Unit | None = None
    fit: Literal["contain", "cover"] | None = None
    hidden: bool | None = None


class Caption(Patch):
    track: Literal["subtitles"]
    start_ms: Offset | None = None
    end_ms: Span | None = None
    text: str | None = Field(default=None, min_length=1, max_length=4000)


Operation = Annotated[Picture | Audio | Overlay | Caption, Field(discriminator="track")]


def _apply_patch(items, key, patch):
    index = next((i for i, row in enumerate(items) if row["id"] == key), None)
    if (index is None) != (patch.action == "add"):
        raise Conflict(msg("timelineTools.missingUsage"))
    row = items.pop(index) if index is not None else {"id": key}
    if patch.action == "remove":
        return
    values = patch.changes()
    position = values.pop("position", None)
    if position is not None:
        index = position - 1
        if index > len(items):
            raise Conflict(msg("timelineTools.missingUsage"))
    if values.pop("clear_transition", False):
        values["transition"] = None
    if "layer" in values:
        values["track"] = values.pop("layer")
    if patch.track == "items" and {"duration_ms", "in_point_ms"} & values.keys():
        if row.get("out_point_ms"):
            span = row["out_point_ms"] - row.get("in_point_ms", 0)
            values.setdefault("duration_ms", span)
        values["out_point_ms"] = 0
    if patch.track == "subtitles" and any(row.get(k) != v for k, v in values.items()):
        # A manual correction is no longer the literal reviewed transcript.
        row.pop("source", None)
    items.insert(index if index is not None else len(items), {**row, **values})


def _track_rows(document, target):
    result = {}
    for track in {op.track for op, _ in target}:
        for position, item in enumerate(document[track], 1):
            result[track, item["id"]] = {"position": position, **item}
    return result


def _diff(before, after, target):
    old, new = _track_rows(before, target), _track_rows(after, target)
    edits = []
    for op, key in target:
        a, b = old.get((op.track, key)), new.get((op.track, key))
        if a == b:
            raise CapabilityUnsupported(msg("authoring.noChanges"))
        edits.append({
            "track": op.track, "action": op.action, "id": key, "before": a, "after": b,
        })
    if len(json.dumps(edits, ensure_ascii=False)) > 48_000:
        raise CapabilityUnsupported(msg("timelineTools.smallerChanges"))
    return edits


def _sources(db, ctx, edit):
    if not edit.sources or any(g is None for g in edit.sources):
        raise CapabilityUnsupported(msg("generation.theFootageHasNotBeenSelectedYet"))
    targets = jobs.available_targets(db, ctx.project.id, edit.sources)
    from app.modules.harness.technical_validation import source_durations

    blobs = {
        b.hash: b for b in db.scalars(
            select(Blob).where(Blob.hash.in_({g.output_blob_hash for g in edit.sources}))
        )
    }
    spans = source_durations(
        db, ctx.project.id,
        ((g.id, g.output_type, blobs.get(g.output_blob_hash)) for g in edit.sources),
    )
    for row, source in zip(edit.data.items, edit.sources, strict=True):
        if (
            source.output_blob_hash not in blobs
            or (source.target_type, source.target_id) not in targets
        ):
            raise NotFound(msg("generation.theMaterialIsNotFound"))
        if source.output_type == "image" and row.in_point_ms:
            raise CapabilityUnsupported(msg("harness.theSourcePointOfTheStaticImageMustBe"))
        end = row.out_point_ms or (row.in_point_ms + row.duration_ms)
        if source.output_type == "video" and end > spans.get(source.id, 0):
            raise CapabilityUnsupported(
                msg("harness.theRecipeLacksValidSourceDurationOrExceedsTheFixed")
            )
    # Resolve the exact same shot fallback, hidden layers and file digests as export.
    _, recipe = jobs.resolved_render_snapshot(
        edit.data, edit.cues, edit.tracks, edit.overlays, edit.sources
    )
    timeline_tools._visible(db, {"clips": recipe["clips"], "options": recipe["tracks"]})
    return recipe


def _media(recipe, changes, auto_pinned):
    """Allow on-demand inspection without loading a generation per clip."""
    tracks = recipe["tracks"]
    sources = {
        item["generation_id"]: item
        for item in [*recipe["clips"], *tracks["audio"], *tracks["visuals"]]
    }
    refs = [
        change["after"]["generation_id"] for change in changes
        if change["after"] and change["track"] != "subtitles"
    ]
    refs.extend(item["generation_id"] for item in auto_pinned)
    return [
        {
            "generation_id": gid,
            "media_type": sources[gid].get("output_type", "audio"),
            "blob_hash": sources[gid]["blob_hash"],
        }
        for gid in dict.fromkeys(refs)
    ]


def _linked(db, ctx, timeline_id):
    rows = db.execute(
        select(
            CreativeWork.id, CreativeWork.project_id, CreativeWork.title,
            WorkTimeline.document_revision,
        )
        .join(WorkTimeline, WorkTimeline.work_id == CreativeWork.id)
        .where(WorkTimeline.timeline_id == timeline_id)
        .order_by(CreativeWork.id)
    ).all()
    if any(row.project_id != ctx.project.id for row in rows):
        raise NotFound(msg("engineering.theWorkDoesNotExist"))
    return {
        "linked_count": len(rows),
        "linked_names": [row.title for row in rows[:8]],
        "linked_digest": fingerprint([
            [str(row.id), row.title, row.document_revision] for row in rows
        ]),
    }


class TimelineUpdate(Change):
    permission = "timeline.edit"
    timeline_id: uuid.UUID
    revision: int = Field(ge=0)
    edits: list[Operation] = Field(min_length=1, max_length=24)
    _prepared: editing.Prepared | None = PrivateAttr(default=None)

    def preview(self, db, ctx, context, *, lock):
        check_scope(context, set())
        current, _ = timeline_tools.capture(db, ctx, context, self, lock=lock)
        before = current.document
        draft = copy.deepcopy(before)
        target, seen = [], set()
        signature = fingerprint(self.model_dump(mode="json"))
        for i, op in enumerate(self.edits):
            key = str(op.id or uuid.uuid5(self.timeline_id, f"{signature}:{i}"))
            if (op.track, key) in seen:
                raise CapabilityUnsupported(msg("timelineTools.oneChange"))
            seen.add((op.track, key))
            target.append((op, key))
            _apply_patch(draft[op.track], key, op)
        draft["subtitles"].sort(key=lambda s: (s["start_ms"], s["end_ms"]))
        try:
            dto = TimelineDocumentIn.model_validate(draft)
            edit = editing.prepare_edit(db, ctx, current, dto, allow_probe=False)
            old_duration = duration(before["items"])
        except (ValidationError, ValueError) as exc:
            raise CapabilityUnsupported(msg("timelineTools.invalidEdit")) from exc
        # Saving in the editor resolves a shot fallback to its selected take.
        # Surface that extra effect even on a subtitle-only proposal.
        auto_pinned = [
            {"position": n, "id": str(item.id), "generation_id": str(source.id)}
            for n, (item, source) in enumerate(zip(edit.data.items, edit.sources, strict=True), 1)
            if not item.generation_id and source
        ]
        recipe = _sources(db, ctx, edit)
        if lock:
            self._prepared = edit
        after = edit.data.model_dump(mode="json")
        after["subtitles"] = edit.cues
        changes = _diff(before, after, target)
        return {
            "parent": ref("timeline", current.timeline),
            "original": fingerprint(before),
            "modified": fingerprint(after),
            "sources": fingerprint(recipe),
            "media": _media(recipe, changes, auto_pinned),
            "auto_pinned": auto_pinned,
            "duration_before_ms": old_duration,
            "duration_after_ms": duration(after["items"]),
            "changes": changes,
            **_linked(db, ctx, self.timeline_id),
        }

    def apply(self, db, ctx, context, snapshot):
        if not self._prepared:
            raise Conflict(msg("projectTools.changed"))
        editing.save_locked(db, ctx, self._prepared)
        return [ref("timeline", self._prepared.current.timeline)]
