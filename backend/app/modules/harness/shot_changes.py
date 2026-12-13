"""Propose a single, reviewable edit to an ordered group of existing shots."""

import json
import uuid
from typing import Annotated, Literal

from pydantic import AwareDatetime, Field, PrivateAttr
from sqlalchemy import column, func, values
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import load_only
from sqlalchemy.orm.attributes import set_committed_value

from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.models.narrative import Scene, Script
from app.models.shot import Shot
from app.modules.harness import file_pins, project_tools, shot_bindings
from app.modules.harness.authoring import Change, Model, check_scope, ref, writable
from app.modules.shot import schemas, service
from app.modules.tools.registry import fingerprint

TOOL = "story.update_shots"
Text = Annotated[str, Field(max_length=3000)]
Seconds = Annotated[float, Field(strict=True, gt=0, le=1800)]


class Specifications(Model):
    """Only storyboard fields the editor can change. Empty string clears a field."""

    duration_sec: Seconds | Literal[""] | None = None
    shot_size: Literal[
        "", "extreme_long", "long", "full", "medium", "medium_close", "close_up", "extreme_close_up"
    ] | None = None
    camera_angle: Literal[
        "", "eye_level", "high", "low", "birds_eye", "over_shoulder"
    ] | None = None
    camera_move: Literal[
        "", "static", "push_in", "pull_out", "pan", "tilt", "tracking", "crane", "handheld"
    ] | None = None
    transition: Literal["", "cut", "fade_in", "fade_out", "dissolve", "wipe", "push"] | None = None
    aspect_ratio: Literal["", "16:9", "2.35:1", "4:3", "1:1", "9:16"] | None = None
    pacing: Literal["", "slow", "normal", "fast"] | None = None
    dialogue: Text | None = None
    audio: Text | None = None
    notes: Text | None = None
    still_prompt: Text | None = None
    motion_prompt: Text | None = None


class Edit(Model):
    shot_id: uuid.UUID
    expected_updated_at: AwareDatetime
    title: str | None = Field(default=None, min_length=1, max_length=255)
    description: Text | None = None
    prompt_override: Text | None = None
    storyboard: Specifications | None = None
    references: list[shot_bindings.Binding] = Field(default_factory=list, max_length=12)

    def fields(self, shot):
        payload = self.model_dump(
            include={"title", "description", "prompt_override", "storyboard"}, exclude_none=True,
        )
        values = service.changed_fields(shot, schemas.ShotUpdate(**payload))
        diff = []
        for key, value in values.items():
            before = getattr(shot, key)
            if key != "storyboard":
                diff.append({"field": key, "before": before, "after": value})
                continue
            for field in payload["storyboard"]:
                if before.get(field) != value.get(field):
                    diff.append({
                        "field": field, "before": before.get(field), "after": value.get(field),
                    })
        requested = set(payload) - {"storyboard"} | set(payload.get("storyboard", {}))
        return values, diff, sorted(requested - {row["field"] for row in diff})


def _load(db, project_id, edits, lock):
    query = project_tools._visible(project_id, project_tools.RESOURCES["shot"]).where(
        Shot.id.in_(edits)
    )
    if lock:
        # Same parent order as screenplay edits. Shared locks permit writers of
        # distinct shots to proceed while preventing parent moves and archives.
        locked = []
        for model in (Script, Scene):
            keys = query.with_only_columns(model.id).order_by(model.id)
            locked.append(set(db.scalars(keys.with_for_update(read=True, of=model))))
        query = query.with_for_update(of=Shot)
    query = query.with_only_columns(
        Shot, Scene.script_id, Scene.status, Script.status,
    ).options(load_only(
        Shot.id, Shot.project_id, Shot.title, Shot.code, Shot.scene_id, Shot.ordinal, Shot.status,
        Shot.updated_at, Shot.description, Shot.storyboard, Shot.prompt_override,
    )).order_by(Shot.ordinal, Shot.id)
    rows = {}
    for shot, script, scene_status, script_status in db.execute(
        query.execution_options(populate_existing=True)
    ):
        if lock and (script not in locked[0] or shot.scene_id not in locked[1]):
            raise Conflict(msg("projectTools.changed"))
        for status in (shot.status, scene_status, script_status):
            writable({"status": status})
        rows[shot.id] = shot, script
    if len(rows) != len(edits):
        raise NotFound(msg("projectTools.notFound"))
    return rows


def _save_locked(db, project_id, prepared):
    """Use one UPDATE for disjoint column sets without resending unedited text."""
    changes = {}
    for shot, fields, bindings in prepared:
        patch = dict(fields)
        if bindings and bindings.board_patch:
            board = patch.get("storyboard", shot.storyboard)
            patch["storyboard"] = {**board, **bindings.board_patch}
        changes[shot.id] = patch

    table = Shot.__table__
    columns = sorted({key for patch in changes.values() for key in patch})
    # A missing field is SQL NULL and means preserve. The editor uses an empty
    # string for clearing text and a merged JSON document for storyboard clears.
    incoming = values(
        column("id", table.c.id.type),
        *(column(key, JSONB(none_as_null=True) if key == "storyboard" else table.c[key].type)
          for key in columns),
        name="shot_edits",
    ).data([
        (ident, *(patch.get(key) for key in columns)) for ident, patch in changes.items()
    ])
    updates = {key: func.coalesce(incoming.c[key], table.c[key]) for key in columns}
    result = db.execute(
        table.update()
        .where(
            table.c.id == incoming.c.id, table.c.project_id == project_id,
            table.c.deleted_at.is_(None),
        )
        .values(**updates, updated_at=func.statement_timestamp())
        .returning(table.c.id, table.c.updated_at)
    )
    stamps = {record.id: record.updated_at for record in result}
    if stamps.keys() != changes.keys():
        raise Conflict(msg("projectTools.changed"))
    for shot, _, bindings in prepared:
        for name, value in changes[shot.id].items():
            set_committed_value(shot, name, value)
        set_committed_value(shot, "updated_at", stamps[shot.id])
        if bindings:
            bindings.save(db, update_root=False)


class ShotUpdate(Change):
    target_kinds = ("shot",)
    permission = "shot.edit"
    edits: list[Edit] = Field(min_length=1, max_length=24)
    _prepared: list = PrivateAttr(default_factory=list)

    def preview(self, db, ctx, context, *, lock):
        self._prepared = []
        edits = {item.shot_id: item for item in self.edits}
        if len(edits) != len(self.edits):
            raise Conflict(msg("projectTools.duplicate"))
        check_scope(context, {("shot", str(ident)) for ident in edits})
        rows = _load(db, ctx.project.id, edits, lock)
        for key, (shot, _) in rows.items():
            file_pins.require_current(context, "shot", shot, editing=True)
            if shot.updated_at != edits[key].expected_updated_at:
                raise Conflict(msg("projectTools.changed"))
        references = shot_bindings.prepare(db, ctx, context, rows, edits, lock=lock)
        changes = []
        for key, edit in edits.items():
            shot, script = rows[key]
            fields, diff, unchanged = edit.fields(shot)
            bindings, assets, proof = references.get(key, (None, [], None))
            if not diff and not assets:
                raise CapabilityUnsupported(msg("tools.theProposalHasNotChangedAnything"))
            changes.append({
                "target": {
                    **ref("shot", shot), "scene_id": shot.scene_id, "script_id": script,
                    "ordinal": shot.ordinal, "updated_at": shot.updated_at,
                },
                "fields": diff, "unchanged": unchanged,
                "references": assets,
                "expected": fingerprint((shot.storyboard, shot.status, proof)),
            })
            if lock:
                self._prepared.append((shot, fields, bindings))
        # A decision must display every changed field, never a clipped excerpt.
        if len(json.dumps(changes, ensure_ascii=False, default=str)) > 64000:
            raise CapabilityUnsupported(msg("tools.theToolParametersAreTooLarge"))
        return {"changes": changes}

    def apply(self, db, ctx, context, snapshot):
        if len(self._prepared) != len(self.edits):
            raise Conflict(msg("projectTools.changed"))
        _save_locked(db, ctx.project.id, self._prepared)
        return [ref("shot", row) for row, _, _ in self._prepared]
