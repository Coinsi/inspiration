"""An explicit, versioned grant for one owner-bound chat original.

Approval creates at most one project version. The existing library queue probes
the immutable bytes and derives previews. A task can use the public reference
only when the version is ready. No attachment metadata is copied to the library.
"""

import uuid
from pathlib import Path

from pydantic import Field
from sqlalchemy import select

from app.core.config import settings
from app.core.errors import CapabilityUnsupported, Conflict, Forbidden
from app.core.localization import msg
from app.core.permissions import can
from app.models.attachment import Attachment
from app.models.library import LibraryMedia, MediaVersion
from app.models.storage import Blob
from app.modules.harness.authoring import Change, Title, check_scope
from app.modules.harness.error_copy import error_fields
from app.modules.library import schemas, service

IMPORT = "project.import_attachment"
PENDING = ("queued", "processing")


class ImportAttachment(Change):
    permission = "asset.edit"
    attachment_id: uuid.UUID
    expected_blob_hash: str = Field(pattern=r"^[a-f0-9]{64}$")
    name: Title

    def root(self):
        # Converge retries, duplicate browser requests and independent turns
        # for this exact attachment. Never deduplicate against another owner.
        return uuid.uuid5(self.attachment_id, "library-share:" + self.expected_blob_hash)

    def upload(self, source):
        return schemas.UploadIn(
            filename="source" + source["suffix"], size_bytes=source["size_bytes"],
            fingerprint=self.expected_blob_hash,
        )

    def preview(self, db, ctx, context, *, lock):
        check_scope(context, set())
        pins = context.input_context.get("shareable_attachments", {})
        if pins.get(str(self.attachment_id)) != self.expected_blob_hash:
            raise Forbidden(msg("importAttachment.notSelected"))
        query = (
            select(
                Attachment.filename, Attachment.kind, Attachment.metadata_revision,
                Attachment.size_bytes, Attachment.duration_ms, Attachment.width, Attachment.height,
                Blob.mime,
            )
            .join(Blob, Blob.hash == Attachment.blob_hash)
            .where(
                Attachment.id == self.attachment_id,
                Attachment.project_id == ctx.project.id,
                Attachment.created_by == ctx.user.id,
                Attachment.saved_at.is_not(None), Attachment.hidden_at.is_(None),
                Attachment.status == "ready", Attachment.blob_hash == self.expected_blob_hash,
                Attachment.size_bytes == Blob.size_bytes,
            )
        )
        if lock:
            query = query.with_for_update(of=Attachment)
        item = db.execute(query).one_or_none()
        if item is None or not item.mime.startswith(f"{item.kind}/"):
            raise Conflict(msg("importAttachment.unavailable"))
        source = {
            "id": str(self.attachment_id), "expected_blob_hash": self.expected_blob_hash,
            "filename": item.filename, "suffix": Path(item.filename).suffix.lower(),
            "media_type": item.kind, "size_bytes": item.size_bytes,
            "duration_ms": item.duration_ms, "width": item.width, "height": item.height,
            "metadata_revision": item.metadata_revision,
        }
        if service.validate_upload(self.upload(source)) != item.kind:
            raise Conflict(msg("importAttachment.unavailable"))
        # Query after locking the source. Another transaction may have just
        # approved a proposal. Never restore a trashed root or reuse new bytes.
        prior = (
            select(
                LibraryMedia.name, LibraryMedia.deleted_at, MediaVersion.id,
                MediaVersion.original_hash, MediaVersion.status,
            )
            .join(MediaVersion, MediaVersion.media_id == LibraryMedia.id)
            .where(
                LibraryMedia.id == self.root(), LibraryMedia.project_id == ctx.project.id,
                MediaVersion.ordinal == 1,
            )
        )
        if lock:
            prior = prior.with_for_update(of=LibraryMedia)
        existing = db.execute(prior).one_or_none()
        if existing and (
            existing.deleted_at or existing.original_hash != self.expected_blob_hash
            or existing.status not in (*PENDING, "ready")
        ):
            raise Conflict(msg("importAttachment.repair"))
        if not settings.library_worker_enabled and not (existing and existing.status == "ready"):
            raise CapabilityUnsupported(msg("importAttachment.disabled"))
        return {
            "source": source, "project_id": str(ctx.project.id), "project_name": ctx.project.name,
            "name": existing.name if existing else self.name,
            "existing_version_id": str(existing.id) if existing else None,
            "visibility": "project_members", "content": "whole_original",
        }

    def apply(self, db, ctx, context, snapshot):
        version_id = snapshot.get("existing_version_id")
        if not version_id:
            version = service.queue_verified_original(
                db, ctx, self.upload(snapshot["source"]), media_id=self.root(), name=self.name,
                original_hash=self.expected_blob_hash,
            )
            version_id = str(version.id)
        return [{
            "kind": "media_version", "id": version_id, "media_id": str(self.root()),
            "expected_blob_hash": self.expected_blob_hash, "name": snapshot["name"],
            "media_type": snapshot["source"]["media_type"], "status": "pending",
        }]


def reconcile(db, ctx, run, rows):
    """One project-scoped projection for all imports. Idle polls write nothing."""
    from app.modules.harness.service import event

    waiting = [t for t in rows if t.status == "waiting_import"]
    pointers = {}
    if can(ctx.role, ImportAttachment.permission):
        for task in waiting:
            try:
                pointers[task.id] = uuid.UUID(str(task.state.get("waiting_import_id")))
            except ValueError:
                continue
    versions = {
        v.id: v for v in db.execute(
            select(
                MediaVersion.id, MediaVersion.media_id, MediaVersion.original_hash,
                MediaVersion.status, MediaVersion.media_type, LibraryMedia.name,
            )
            .join(LibraryMedia, LibraryMedia.id == MediaVersion.media_id)
            .where(
                LibraryMedia.project_id == run.project_id, LibraryMedia.deleted_at.is_(None),
                MediaVersion.id.in_(set(pointers.values())), MediaVersion.ordinal == 1,
            )
        )
    } if pointers else {}
    for task in waiting:
        version = versions.get(pointers.get(task.id))
        decision = task.state.get("review_decision", {})
        applied = decision.get("applied", {})
        originals = applied.get("resources", [])
        ref = originals[0] if len(originals) == 1 and isinstance(originals[0], dict) else {}
        valid = (
            version and version.original_hash and ref.get("kind") == "media_version"
            and str(version.id) == ref.get("id") and str(version.media_id) == ref.get("media_id")
            and version.original_hash == ref.get("expected_blob_hash")
        )
        if valid and version.status in PENDING:
            continue
        state = {k: v for k, v in task.state.items() if k != "waiting_import_id"}
        if valid and version.status == "ready":
            ready = {**ref, "status": "ready", "name": version.name}
            from app.modules.harness import saved_resources

            state = saved_resources.record(db, run, task.id, state, [ready])
            result = {**decision, "applied": {**applied, "resources": [ready]}}
            state["review_decision"] = result
            receipt = {"tool": IMPORT, "status": "succeeded", "data": ready}
            state["steps"] = [*state.get("steps", []), {"receipt": receipt}][-20:]
            task.status = "succeeded" if task.kind == "tool" else "queued"
            task.result, task.error = result, {}
            if task.kind == "tool":
                task.result = {**task.result, **saved_resources.handoff(state)}
            event(
                db, run, "task.import_ready", {"task_id": str(task.id), "version_id": ready["id"]}
            )
        else:
            task.status = "failed"
            task.error = {
                "code": "IMPORT_UNAVAILABLE", **error_fields(msg("importAttachment.repair")),
                "retryable": False,
            }
            task.result = {"status": "failed", "error": task.error}
            event(db, run, "task.import_failed", {"task_id": str(task.id)})
        task.state = state
