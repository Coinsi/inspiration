"""Versioned caption edits and a separate confirmation for publication to search."""

import hashlib
import json
import uuid
from typing import Literal

from pydantic import Field, PrivateAttr, ValidationError, model_validator
from sqlalchemy import func, select

from app.core.errors import CapabilityUnsupported, Conflict
from app.core.localization import display, msg
from app.models.library import LibraryMedia, MediaVersion
from app.models.media_index import MediaAnnotation
from app.models.transcription import TranscriptionRun
from app.modules.harness.authoring import Change, Model, check_scope
from app.modules.harness.project_changes import _pin
from app.modules.tools.registry import fingerprint
from app.modules.transcription import schemas, service


def cue_digest(cues):
    """Stable UTF-8 encoding shared by the review page and the locked writer."""
    fields = [[c["id"], c["start_ms"], c["end_ms"], c["text"]] for c in cues]
    payload = json.dumps(fields, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(payload.encode()).hexdigest()


class CueEdit(Model):
    action: Literal["update", "remove", "insert"] = "update"
    id: uuid.UUID | None = None
    text: str | None = Field(default=None, min_length=1, max_length=4000)
    start_ms: int | None = Field(default=None, ge=0, strict=True)
    end_ms: int | None = Field(default=None, gt=0, strict=True)

    @model_validator(mode="after")
    def validate_action(self):
        values = (self.text, self.start_ms, self.end_ms)
        if self.action == "insert":
            valid = self.id is None and None not in values
        else:
            empty = all(v is None for v in values)
            valid = self.id is not None and (empty == (self.action == "remove"))
        if not valid:
            raise ValueError(display("transcription.invalidEdit"))
        return self


class TranscriptChange(Change):
    permission = "asset.edit"
    transcription_id: uuid.UUID
    revision: int = Field(ge=0, strict=True)
    _locked: TranscriptionRun | None = PrivateAttr(default=None)

    def target(self, db, ctx, context, lock):
        check_scope(context, set())
        r = service.get(db, ctx, self.transcription_id, lock)
        _pin(context, "transcription", r)
        if r.status != "ready" or r.revision != self.revision or r.completed != r.total:
            raise Conflict(msg("transcription.theSubtitlesDraftHasBeenUpdatedPleaseReloadThe"))
        media, v = LibraryMedia, MediaVersion
        source = db.execute(
            select(media.name, v.duration_ms, v.original_hash, v.ordinal)
            .select_from(v).join(media, media.id == v.media_id)
            .where(
                v.id == r.version_id, v.status == "ready", media.project_id == ctx.project.id,
                media.deleted_at.is_(None),
            )
        ).one_or_none()
        if not source or not source.original_hash or not source.duration_ms:
            raise Conflict(msg("projectTools.changed"))
        if lock:
            self._locked = r
        return r, {
            "parent": {
                "kind": "transcription", "id": str(r.id), "name": source.name,
                "version_id": str(r.version_id), "revision": r.revision,
                "published_revision": r.published_revision, "cue_count": len(r.cues),
            },
            "source_hash": source.original_hash, "duration_ms": source.duration_ms,
            "source_ordinal": source.ordinal, "original": cue_digest(r.cues),
        }


class EditTranscript(TranscriptChange):
    edits: list[CueEdit] = Field(min_length=1, max_length=20)
    _validated: schemas.Save | None = PrivateAttr(default=None)

    def preview(self, db, ctx, context, *, lock):
        run, target = self.target(db, ctx, context, lock)
        cues = {cue["id"]: cue for cue in run.cues}
        seen, changes = set(), []
        for index, edit in enumerate(self.edits):
            values = edit.model_dump(mode="json", exclude_none=True, exclude={"action", "id"})
            if edit.action == "insert":
                # Deterministic across proposal/commit, without accepting a client-chosen ID.
                key = str(uuid.uuid5(run.id, f"{run.revision}/{index}/{fingerprint(values)}"))
                if key in cues:
                    raise Conflict(msg("projectTools.changed"))
                before, after = None, {"id": key, **values}
            else:
                key = str(edit.id)
                before = cues.get(key)
                if not before or key in seen:
                    raise Conflict(msg("projectTools.changed"))
                after = None if edit.action == "remove" else {**before, **values}
            seen.add(key)
            if after is None:
                del cues[key]
            else:
                cues[key] = after
            if before != after:
                changes.append({"before": before, "after": after})
        if not changes:
            raise CapabilityUnsupported(msg("authoring.noChanges"))
        if len(json.dumps(changes, ensure_ascii=False)) > 32000:
            raise CapabilityUnsupported(msg("transcription.splitEdits"))
        try:
            data = schemas.Save(revision=self.revision, cues=list(cues.values()))
        except ValidationError as exc:
            raise CapabilityUnsupported(msg("transcription.invalidCaption")) from exc
        service.validate_edit(run, data, target["duration_ms"])
        if lock:
            self._validated = data
        return {**target, "cue_changes": changes, "new_count": len(cues)}

    def apply(self, db, ctx, context, snapshot):
        if self._locked is None or self._validated is None:
            raise Conflict(msg("authoring.chatOnly"))
        saved = service.save_locked(
            db, ctx, self._locked, self._validated, snapshot["duration_ms"]
        )
        return [{
            **snapshot["parent"], "revision": saved["revision"], "cue_count": saved["cue_count"],
        }]


class PublishTranscript(TranscriptChange):
    def preview(self, db, ctx, context, *, lock):
        run, target = self.target(db, ctx, context, lock)
        if run.revision == run.published_revision:
            raise Conflict(msg("authoring.noChanges"))
        if not run.cues:
            raise CapabilityUnsupported(msg("transcription.emptyPublication"))
        # The root covers every run on this recording. A different draft can
        # replace the publication without changing the proposed draft itself.
        t, a = TranscriptionRun, MediaAnnotation
        prior = db.execute(
            select(t.id, t.published_revision).where(
                t.version_id == run.version_id, t.published_revision.is_not(None)
            ).limit(2)
        ).all()
        if len(prior) > 1:
            raise Conflict(msg("projectTools.changed"))
        count = db.scalar(select(func.count()).select_from(a).where(
            a.version_id == run.version_id, a.source["transcription_id"].astext.is_not(None),
        ))
        if count and not prior:
            raise Conflict(msg("projectTools.changed"))
        previous = (
            {"id": str(prior[0].id), "revision": prior[0].published_revision, "count": count}
            if prior else None
        )
        return {**target, "previous": previous, "publish_to": "project_search"}

    def apply(self, db, ctx, context, snapshot):
        if self._locked is None:
            raise Conflict(msg("authoring.chatOnly"))
        service.publish_locked(db, ctx, self._locked, self.revision)
        return [{**snapshot["parent"], "published_revision": self.revision}]


TRANSCRIPT_TOOLS = {
    "project.update_transcription": EditTranscript,
    "project.publish_transcription": PublishTranscript,
}
