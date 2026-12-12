"""Deduplicate confirmed writes, including retries after an ambiguous HTTP result."""

import hashlib
import json

from sqlalchemy import text

from app.core.errors import Conflict
from app.core.localization import msg
from app.models.transcription import TranscriptionRequest
from app.modules.transcription import service


class Command:
    def __init__(self, ctx, action, data, run_id=None):
        self.project_id = ctx.project.id
        self.user_id = ctx.user.id
        self.action = action
        self.key = data.request_key
        if self.key is not None:
            body = data.model_dump(mode="json", exclude={"request_key"})
            encoded = json.dumps([action, str(run_id), body], sort_keys=True, ensure_ascii=False)
            self.fingerprint = hashlib.sha256(encoded.encode()).hexdigest()

    def replay(self, db, ctx):
        """Serialize only this actor's key and hold it until the HTTP transaction commits.

        When a health probe is necessary the caller releases the entire read
        transaction, then calls replay again before applying any state change.
        """
        if self.key is None:
            return None
        identity = (self.project_id, self.user_id, self.key)
        db.execute(
            text("SELECT pg_advisory_xact_lock(91361, hashtext(:scope))"),
            {"scope": ":".join(map(str, identity))},
        )
        record = db.get(TranscriptionRequest, identity)
        if not record:
            return None
        if record.fingerprint != self.fingerprint:
            raise Conflict(msg("transcription.requestChanged"))
        # Recheck live visibility. Never resurrect a trashed recording, rewind a
        # later edit, or displace a publication that superseded the original one.
        run = service.get(db, ctx, record.run_id)
        if self.action in {"save", "publish"} and run.revision != record.revision:
            raise Conflict(msg("transcription.theSubtitlesDraftHasBeenUpdatedPleaseReloadThe"))
        if self.action == "publish":
            if run.published_revision != record.revision:
                raise Conflict(msg("transcription.publicationReplaced"))
            return {"published": len(run.cues), "revision": record.revision}
        return service.out(run)

    def acknowledge(self, db, result, run_id=None):
        if self.key is not None:
            db.add(TranscriptionRequest(
                project_id=self.project_id, created_by=self.user_id, request_key=self.key,
                fingerprint=self.fingerprint, run_id=run_id or result["id"],
                revision=result["revision"],
            ))
        return result
