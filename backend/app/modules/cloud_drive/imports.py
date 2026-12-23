"""Copy only a selected file into an account's private project attachments."""

import hashlib
import io
import os
import tempfile
import uuid
from pathlib import Path
from threading import BoundedSemaphore

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert

from app.core.config import settings
from app.core.deps import current_project_context
from app.core.errors import CapabilityUnsupported, Conflict, Forbidden
from app.core.localization import msg
from app.core.permissions import require
from app.models.attachment import Attachment
from app.models.cloud_drive import DriveDocument
from app.modules.attachments import service as attachments
from app.modules.attachments.schemas import UploadIn
from app.modules.cloud_drive import files, grants, providers
from app.modules.library import upload_budget

_TRANSFERS = BoundedSemaphore(2)


def describe(doc):
    return {"id": str(doc.id), "name": doc.name, "provider": doc.provider, "length": doc.length}


def _previous(db, user_id, project_id, key, fingerprint, document):
    if document:
        item = db.scalar(
            select(DriveDocument).where(
                DriveDocument.project_id == project_id,
                DriveDocument.user_id == user_id,
                DriveDocument.request_key == key,
            )
        )
    else:
        item = db.scalar(
            select(Attachment).where(
                Attachment.project_id == project_id,
                Attachment.created_by == user_id,
                Attachment.request_key == key,
            )
        )
    if item is None:
        return None
    if item.fingerprint != fingerprint:
        raise Conflict(msg("drive.changed"))
    if document:
        return {"document": describe(item)}
    if item.status != "ready":
        raise Conflict(msg("drive.changed"))
    return {"attachment": attachments.describe(item)}


def _document(db, ctx, provider, file, entry, key, fingerprint):
    try:
        text = file.read().decode("utf-8-sig").replace("\r\n", "\n")
    except UnicodeDecodeError:
        raise CapabilityUnsupported(msg("drive.encoding")) from None
    if not text.strip() or "\x00" in text:
        raise CapabilityUnsupported(msg("drive.encoding"))
    document_id = uuid.uuid4()
    db.execute(
        insert(DriveDocument)
        .values(
            id=document_id,
            project_id=ctx.project.id,
            user_id=ctx.user.id,
            name=entry["name"],
            request_key=key,
            length=len(text),
            provider=provider,
            fingerprint=fingerprint,
            content=grants.seal("text:" + str(document_id), ctx.user.id, text),
        )
        .on_conflict_do_nothing(constraint="uq_drive_document_request")
    )
    return _previous(db, ctx.user.id, ctx.project.id, key, fingerprint, True)


def _media(db, ctx, filename, path, key, fingerprint):
    # Use the normal upload quota, content validator, deduplication and rendition jobs.
    # Move the same-filesystem private staging file once instead of roundtripping its bytes.
    upload = attachments.begin(
        db,
        ctx,
        UploadIn(
            request_key=key,
            filename=filename,
            size_bytes=path.stat().st_size,
            fingerprint=fingerprint,
        ),
    )
    if upload["status"] == "ready":
        return {"attachment": upload}
    if upload["status"] != "uploading" or upload["uploaded_bytes"]:
        raise Conflict(msg("drive.changed"))
    attachment_id = uuid.UUID(upload["id"])
    target = attachments.staging_path(attachment_id)
    item = attachments.get(db, ctx, attachment_id, lock=True)
    os.replace(path, target)
    try:
        with target.open("rb") as stream:
            item.chunk_hashes = [
                hashlib.sha256(data).hexdigest()
                for data in iter(lambda: stream.read(attachments.CHUNK_SIZE), b"")
            ]
        item.uploaded_bytes = item.size_bytes
        db.flush()
        result = attachments.complete(db, ctx, attachment_id)
        if result["status"] != "ready":
            raise CapabilityUnsupported(msg("drive.unsupported"))
        db.commit()
        return {"attachment": result}
    finally:
        attachments.cleanup_staging(attachment_id)


def import_file(db, ctx, provider, data, *, assistant=None):
    client = providers.client_for(provider, db)
    user_id, project_id = ctx.user.id, ctx.project.id
    expected, entry = files.resolve(user_id, provider, data.ticket)
    fingerprint = files.fingerprint(provider, expected, entry)
    document = entry["kind"] == "text"
    if previous := _previous(db, user_id, project_id, data.request_key, fingerprint, document):
        if assistant:
            grants.check(db, user_id, provider, uuid.UUID(expected), assistant=assistant)
        return previous
    if not _TRANSFERS.acquire(blocking=False):
        raise Conflict(msg("drive.busy"))
    path = None
    try:
        access, epoch = grants.access(
            db, user_id, provider, expected=expected, assistant=assistant, client=client
        )
        limit = providers.MAX_DOCUMENT if document else providers.MAX_MEDIA
        upload_budget.check_space(min(entry.get("size_bytes") or limit, limit))
        # Text never needs plaintext staging. Keep media on the same filesystem as
        # the regular attachment upload so its publication is an atomic move.
        if document:
            output = io.BytesIO()
            files.transfer(provider, access, entry, output)
            output.seek(0)
        else:
            folder = Path(settings.library_staging_dir) / "drive-imports"
            folder.mkdir(mode=0o700, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=folder, suffix=".part", delete=False) as stream:
                path = Path(stream.name)
                files.transfer(provider, access, entry, stream)
        # Recheck the live grant and membership after I/O before publishing anything.
        grants.check(db, user_id, provider, epoch, assistant=assistant)
        live = current_project_context(db, project_id, user_id)
        if not live:
            raise Forbidden(msg("drive.expired"))
        require(live.role, "agent.run")
        if document:
            return _document(db, live, provider, output, entry, data.request_key, fingerprint)
        return _media(db, live, entry["name"], path, data.request_key, fingerprint)
    finally:
        _TRANSFERS.release()
        if path is not None:
            path.unlink(missing_ok=True)


def bind(db, ctx, message, ids):
    rows = list(
        db.scalars(
            select(DriveDocument)
            .where(
                DriveDocument.project_id == ctx.project.id,
                DriveDocument.user_id == ctx.user.id,
                DriveDocument.id.in_(ids),
            )
            .order_by(DriveDocument.id)
            .with_for_update()
        )
    )
    if len(rows) != len(ids):
        raise Forbidden(msg("drive.expired"))
    documents = {}
    for row in rows:
        if not row.message_id:
            row.message_id = message.id
        documents[row.id] = describe(row)
    return [documents[key] for key in ids]
