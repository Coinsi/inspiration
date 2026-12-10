"""Receive a book once and track its atomic publication into the project library."""

import shutil
import tempfile
import uuid
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.deps import ProjectContext, require_action
from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.models.narrative import Chapter, NovelImport, NovelImportChapter
from app.modules.narrative import service
from app.storage import cas

router = APIRouter(prefix="/projects/{project_id}/novel-imports", tags=["narrative"])
Editor = Annotated[ProjectContext, Depends(require_action("narrative.edit"))]
Database = Annotated[Session, Depends(get_db, scope="function")]
PARSING = ("queued", "reading", "preparing")
AUTOMATIC = ("auto_queued", "auto_writing")
FINISHED = ("done", "existing")


def owned(db, ctx, job_id, *, lock=False):
    query = select(NovelImport).where(
        NovelImport.id == job_id,
        NovelImport.project_id == ctx.project.id,
        NovelImport.user_id == ctx.user.id,
    )
    row = db.scalar(query.with_for_update() if lock else query)
    if not row:
        raise NotFound(msg('narrative.noFileWasFoundForThisImportPleaseSelect'))
    return row


def set_existing(db, row, novel):
    row.phase, row.novel_id, row.title = "existing", novel.id, novel.title
    row.chapter_count = db.scalar(
        select(func.count()).select_from(Chapter).where(Chapter.novel_id == novel.id)
    )
    row.completed = row.total = row.chapter_count


def clear_preview(db, job_id):
    db.execute(delete(NovelImportChapter).where(NovelImportChapter.import_id == job_id))


def receipt(db, row):
    result = {
        key: getattr(row, key)
        for key in (
            "id",
            "filename",
            "phase",
            "completed",
            "total",
            "title",
            "chapter_count",
            "novel_id",
            "error",
        )
    }
    result["chapters"] = []
    if row.phase == "ready":
        result["chapters"] = [
            dict(ch)
            for ch in db.execute(
                select(
                    NovelImportChapter.ordinal,
                    NovelImportChapter.title,
                    func.left(NovelImportChapter.content, 160).label("excerpt"),
                )
                .where(NovelImportChapter.import_id == row.id)
                .order_by(NovelImportChapter.ordinal)
                .limit(40)
            ).mappings()
        ]
    return result


def ticket_for_file(db, ctx, job_id, name, fmt, digest, *, uploaded, automatic=False):
    db.execute(
        select(func.pg_advisory_xact_lock(int.from_bytes(job_id.bytes[:8], "big", signed=True)))
    )
    row = db.get(NovelImport, job_id)
    if row:
        if row.project_id != ctx.project.id or row.user_id != ctx.user.id:
            raise NotFound(msg('narrative.noImportFound'))
        if row.phase == "canceled" and row.source_hash is None:
            return receipt(db, row)
        if row.source_hash != digest or row.source_format != fmt:
            raise Conflict(msg('narrative.thisImportHasAlreadyUsedAnotherFilePleaseSelect'))
        return receipt(db, row)
    # Never look up unowned files in the global content store.
    novel = service.existing_novel(db, ctx.project.id, digest, fmt)
    if not novel:
        active = db.scalar(
            select(NovelImport)
            .where(
                NovelImport.project_id == ctx.project.id,
                NovelImport.user_id == ctx.user.id,
                NovelImport.source_hash == digest,
                NovelImport.source_format == fmt,
                NovelImport.phase.in_(
                    (*AUTOMATIC, "auto_failed")
                    if automatic
                    else (*PARSING, "ready", "saving", "save_failed")
                ),
            )
            .order_by(NovelImport.created_at)
            .limit(1)
        )
        if active:
            return receipt(db, active)
        if not uploaded:
            return None
    row = NovelImport(
        id=job_id,
        project_id=ctx.project.id,
        user_id=ctx.user.id,
        filename=name,
        source_format=fmt,
        source_hash=digest,
        phase="auto_queued" if automatic else "queued",
    )
    if novel:
        set_existing(db, row, novel)
    db.add(row)
    db.flush()
    return receipt(db, row)


class FileLookup(BaseModel):
    id: uuid.UUID
    filename: str = Field(min_length=1, max_length=255)
    mime: str = Field(default="", max_length=128)
    automatic: bool = False
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


@router.post("/lookup")
def lookup(data: FileLookup, ctx: Editor, db: Database):
    parser = service._pick_parser(data.filename, data.mime)
    return ticket_for_file(
        db,
        ctx,
        data.id,
        data.filename,
        parser.name,
        data.sha256,
        uploaded=False,
        automatic=data.automatic,
    )


@router.post("/{job_id}/file", status_code=202)
def upload(
    job_id: uuid.UUID,
    file: UploadFile,
    ctx: Editor,
    db: Database,
    automatic: bool = False,
):
    name = Path((file.filename or "novel.txt").replace("\\", "/")).name[:255]
    mime = file.content_type or "application/octet-stream"
    parser = service._pick_parser(name, mime)
    if file.size == 0 or (file.size is not None and file.size > 260 * 1024**2):
        raise CapabilityUnsupported(msg('narrative.pleaseSelectAManuscriptThatIsLessThan260Mib'))
    with tempfile.TemporaryDirectory(prefix="novel-upload-") as tmp:
        path = Path(tmp) / "source"
        with path.open("wb") as output:
            shutil.copyfileobj(file.file, output, length=1024**2)
        blob = cas.put_file(db, path, mime[:128])
    return ticket_for_file(
        db, ctx, job_id, name, parser.name, blob.hash, uploaded=True, automatic=automatic
    )


@router.get("/{job_id}")
def status(job_id: uuid.UUID, ctx: Editor, db: Database):
    return receipt(db, owned(db, ctx, job_id))


@router.post("/{job_id}/confirm", status_code=202)
def confirm(job_id: uuid.UUID, ctx: Editor, db: Database):
    row = owned(db, ctx, job_id, lock=True)
    if row.phase in ("ready", "save_failed"):
        row.phase, row.completed, row.total, row.error = "saving", 0, row.chapter_count, None
    elif row.phase not in ("saving", *FINISHED):
        raise Conflict(msg('narrative.pleaseConfirmTheImportAfterTheChapterRecognitionIs'))
    return receipt(db, row)


@router.post("/{job_id}/retry", status_code=202)
def retry(job_id: uuid.UUID, ctx: Editor, db: Database):
    row = owned(db, ctx, job_id, lock=True)
    if row.phase == "auto_failed":
        row.phase, row.completed, row.total, row.error = "auto_queued", 0, 0, None
    elif row.phase == "parse_failed":
        row.phase, row.completed, row.total, row.error = "queued", 0, 0, None
    elif row.phase == "save_failed":
        row.phase, row.completed, row.total, row.error = "saving", 0, row.chapter_count, None
    return receipt(db, row)


@router.delete("/{job_id}", status_code=204)
def cancel(job_id: uuid.UUID, ctx: Editor, db: Database):
    # Cancellation can beat a multipart request to the server. Fence its id so
    # that a late upload receipt cannot enqueue a canceled book.
    db.execute(
        select(func.pg_advisory_xact_lock(int.from_bytes(job_id.bytes[:8], "big", signed=True)))
    )
    if db.get(NovelImport, job_id) is None:
        db.add(
            NovelImport(
                id=job_id,
                project_id=ctx.project.id,
                user_id=ctx.user.id,
                filename="",
                source_format="",
                source_hash=None,
                phase="canceled",
            )
        )
        return
    row = owned(db, ctx, job_id, lock=True)
    if row.phase == "saving" or row.phase in FINISHED:
        raise Conflict(msg('narrative.importConfirmedYouCanReturnToTheLibraryTo'))
    row.phase = "canceled"
    clear_preview(db, row.id)
