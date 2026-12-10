"""Admission limits for retained upload files, independent of ML worker limits."""

import shutil
from pathlib import Path

from sqlalchemy import func, select, text

from app.core.config import settings
from app.core.errors import Conflict
from app.core.localization import msg
from app.models.attachment import Attachment
from app.models.library import MediaVersion

UPLOAD_BUDGET_LOCK = 726381913


def check_space(additional_bytes):
    folder = Path(settings.library_staging_dir).resolve()
    folder.mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(folder).free < additional_bytes + settings.library_staging_reserve_bytes:
        raise Conflict(msg('library.storageSpaceIsInsufficientTheUploadProgressHasBeen'))


def reserve(db, size_bytes):
    # A transaction-scoped lock makes simultaneous upload admission atomic.
    # Failed uploads retain their source for retries and still consume the budget.
    db.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": UPLOAD_BUDGET_LOCK})
    reserved, remaining = db.execute(
        select(
            func.coalesce(func.sum(MediaVersion.size_bytes), 0),
            func.coalesce(func.sum(MediaVersion.size_bytes - MediaVersion.uploaded_bytes), 0),
        ).where(MediaVersion.status.in_(("uploading", "queued", "processing", "failed")))
    ).one()
    attachment_reserved, attachment_remaining = db.execute(
        select(
            func.coalesce(func.sum(Attachment.size_bytes), 0),
            func.coalesce(func.sum(Attachment.size_bytes - Attachment.uploaded_bytes), 0),
        ).where(Attachment.status.in_(("uploading", "processing", "failed")))
    ).one()
    reserved += attachment_reserved
    remaining += attachment_remaining
    if reserved + size_bytes > settings.library_staging_max_bytes:
        raise Conflict(msg('library.theUploadQueueCapacityIsFullPleaseWaitForThe'))
    check_space(remaining + size_bytes)
