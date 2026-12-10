"""Durable book imports with a private preview and atomic chapter publication."""

import logging
import threading
import time
from datetime import UTC, datetime, timedelta

from sqlalchemy import case, delete, func, insert, literal, select

from app.adapters.contracts import parser_registry
from app.core import audit
from app.core.database import SessionLocal
from app.core.deps import ProjectContext
from app.core.errors import AppError, Forbidden
from app.core.localization import msg
from app.core.permissions import require
from app.models.identity import Membership, Project, User
from app.models.narrative import Chapter, Novel, NovelImport, NovelImportChapter
from app.models.storage import Blob
from app.modules.narrative import book_imports, book_publication, service
from app.platform import coding
from app.storage import cas

log = logging.getLogger(__name__)
BATCH = 256


class Interrupted(Exception):
    pass


def context(db, row):
    project, user = db.get(Project, row.project_id), db.get(User, row.user_id)
    membership = db.scalar(
        select(Membership).where(
            Membership.project_id == row.project_id, Membership.user_id == row.user_id
        )
    )
    if not project or project.deleted_at or not user or not user.is_active or not membership:
        raise Forbidden(msg('narrative.accountOrProjectPermissionsHaveChanged'))
    require(membership.role, "narrative.edit")
    return ProjectContext(project, membership, user)


def locked(db, job_id, phases):
    row = db.scalar(
        select(NovelImport)
        .where(NovelImport.id == job_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if not row or row.phase not in phases:
        raise Interrupted()
    return row


def prepare(job_id, sessions, stopped):
    with sessions() as db:
        row = locked(db, job_id, book_imports.PARSING)
        context(db, row)
        blob = db.get(Blob, row.source_hash)
        db.expunge(blob)
        name, fmt = row.filename, row.source_format
        book_imports.clear_preview(db, job_id)
        row.phase, row.completed, row.total, row.chapter_count = "reading", 0, 0, 0
        db.commit()
    last_report = 0.0

    def report(done, total):
        nonlocal last_report
        if stopped():
            raise Interrupted()
        now = time.monotonic()
        if now - last_report >= 0.5:
            with sessions() as db:
                row = locked(db, job_id, ("reading",))
                row.completed, row.total = done, total
                db.commit()
            last_report = now

    with cas.local_file(blob) as path, path.open("rb") as file:
        _, doc = service.parse_book_file(parser_registry.create(fmt), name, file, report)
    total = len(doc.chapters)
    for start in range(0, total, BATCH):
        if stopped():
            raise Interrupted()
        batch = doc.chapters[start : start + BATCH]
        with sessions() as db:
            row = locked(db, job_id, ("reading", "preparing"))
            db.execute(
                insert(NovelImportChapter.__table__),
                [
                    {
                        "import_id": job_id,
                        "ordinal": ch.ordinal,
                        "title": ch.title,
                        "content": ch.content,
                    }
                    for ch in batch
                ],
            )
            row.title, row.total, row.chapter_count = doc.title, total, total
            row.completed = start + len(batch)
            row.phase = "ready" if row.completed == total else "preparing"
            db.commit()


def publish(job_id, sessions, stopped):
    with sessions() as progress:
        status = locked(progress, job_id, ("saving",))
        status.completed = 0
        progress.commit()
    with sessions() as db:
        row = db.get(NovelImport, job_id)
        ctx = context(db, row)
        total = row.chapter_count
        # Serialize checks across tabs/users importing this exact book into one project.
        db.execute(select(Project.id).where(Project.id == row.project_id).with_for_update())
        existing = service.existing_novel(db, row.project_id, row.source_hash, row.source_format)
        if existing:
            book_imports.set_existing(db, row, existing)
        else:
            novel = Novel(
                project_id=ctx.project.id,
                code=coding.next_code(db, ctx.project, "novel"),
                title=row.title,
                source_format=row.source_format,
                original_blob_hash=row.source_hash,
                created_by=ctx.user.id,
            )
            db.add(novel)
            db.flush()
            staged = NovelImportChapter
            last_report = 0.0
            for start in range(0, total, BATCH):
                if stopped():
                    raise Interrupted()
                end = min(start + BATCH, total)
                rows = select(
                    func.gen_random_uuid(),
                    literal(novel.id),
                    staged.ordinal,
                    staged.title,
                    staged.content,
                ).where(staged.import_id == job_id, staged.ordinal > start, staged.ordinal <= end)
                statement = (
                    insert(Chapter.__table__)
                    .from_select(["id", "novel_id", "ordinal", "title", "content"], rows)
                    .returning(Chapter.ordinal)
                )
                written = db.scalars(statement).all()
                if len(written) != end - start:
                    raise ValueError("Incomplete prepared chapter range")
                now = time.monotonic()
                if end < total and now - last_report >= 0.5:
                    with sessions() as progress:
                        status = locked(progress, job_id, ("saving",))
                        status.completed = end
                        progress.commit()
                    last_report = now
            audit.record(
                db,
                action="novel.import",
                user_id=ctx.user.id,
                project_id=ctx.project.id,
                target_type="novel",
                target_id=novel.id,
                detail={"chapters": total},
            )
            row.novel_id, row.phase, row.completed = novel.id, "done", total
        book_imports.clear_preview(db, job_id)
        db.commit()


def import_direct(job_id, sessions, stopped):
    with sessions() as db:
        row = locked(db, job_id, book_imports.AUTOMATIC)
        context(db, row)
        blob = db.get(Blob, row.source_hash)
        db.expunge(blob)
        fmt, filename = row.source_format, row.filename
        row.phase, row.completed, row.total = "auto_writing", 0, 0
        db.commit()

    last_report = time.monotonic()

    def progress(count):
        nonlocal last_report
        if stopped():
            raise Interrupted()
        now = time.monotonic()
        if now - last_report >= 0.5:
            with sessions() as update:
                status = locked(update, job_id, ("auto_writing",))
                status.completed = count
                update.commit()
            last_report = now

    with cas.local_file(blob) as path, path.open("rb") as file, sessions() as db:
        row = db.get(NovelImport, job_id)
        ctx = context(db, row)
        # Same serialization point as legacy publication. NO KEY UPDATE permits
        # unrelated foreign-key inserts into this project while the copy runs.
        db.execute(
            select(Project.id).where(Project.id == row.project_id).with_for_update(key_share=True)
        )
        existing = service.existing_novel(db, row.project_id, row.source_hash, fmt)
        if existing:
            status = locked(db, job_id, ("auto_writing",))
            book_imports.set_existing(db, status, existing)
        else:
            with book_publication.read_book(fmt, filename, file) as (title, rows):
                novel = Novel(
                    project_id=ctx.project.id,
                    code=coding.next_code(db, ctx.project, "novel"),
                    title=title,
                    source_format=fmt,
                    original_blob_hash=row.source_hash,
                    created_by=ctx.user.id,
                )
                db.add(novel)
                db.flush()
                count = book_publication.write_chapters(db, novel.id, rows, progress)
            if stopped():
                raise Interrupted()
            # A concurrent cancel or a revoked membership must roll back the entire book.
            db.expire_all()
            status = locked(db, job_id, ("auto_writing",))
            context(db, status)
            status.novel_id, status.phase, status.title = novel.id, "done", title
            status.completed = status.total = status.chapter_count = count
            audit.record(
                db,
                action="novel.import",
                user_id=ctx.user.id,
                project_id=ctx.project.id,
                target_type="novel",
                target_id=novel.id,
                detail={"chapters": count},
            )
        db.commit()


def run_once(sessions=None, stopped=lambda: False):
    sessions = sessions or SessionLocal
    active = (*book_imports.PARSING, *book_imports.AUTOMATIC, "saving")
    with sessions() as db:
        candidates = db.scalars(
            select(NovelImport.id)
            .where(NovelImport.phase.in_(active))
            .order_by(case((NovelImport.phase == "saving", 0), else_=1), NovelImport.created_at)
            .limit(32)
        ).all()
    for job_id in candidates:
        with sessions() as owner:
            # One book per worker. Other workers can claim different books or recover a dead owner.
            key = int.from_bytes(job_id.bytes[8:], "big", signed=True)
            if not owner.scalar(select(func.pg_try_advisory_xact_lock(key))):
                continue
            phase = owner.scalar(select(NovelImport.phase).where(NovelImport.id == job_id))
            if phase not in active:
                continue
            try:
                if phase in book_imports.AUTOMATIC:
                    import_direct(job_id, sessions, stopped)
                elif phase == "saving":
                    publish(job_id, sessions, stopped)
                else:
                    prepare(job_id, sessions, stopped)
            except Interrupted:
                pass  # Cancellation is durable. A stopped process leaves recoverable work.
            except Exception as exc:
                log.exception("Book import %s failed during %s", job_id, phase)
                with sessions() as db:
                    row = db.get(NovelImport, job_id, with_for_update=True)
                    if row and row.phase in active:
                        row.phase = (
                            "auto_failed"
                            if phase in book_imports.AUTOMATIC
                            else "save_failed"
                            if phase == "saving"
                            else "parse_failed"
                        )
                        row.error = (
                            exc.message
                            if isinstance(exc, AppError)
                            else "书稿处理失败，可以重试本步骤"
                        )
                        db.commit()
            return True
    return False


def expire(sessions):
    with sessions() as db:
        old = (
            select(NovelImport.id)
            .where(
                NovelImport.phase.in_(
                    (
                        "ready",
                        "canceled",
                        "parse_failed",
                        "save_failed",
                        "auto_failed",
                        *book_imports.FINISHED,
                    )
                ),
                NovelImport.updated_at < datetime.now(UTC) - timedelta(days=2),
            )
            .limit(20)
            .with_for_update(skip_locked=True)
        )
        db.execute(delete(NovelImport).where(NovelImport.id.in_(old)))
        db.commit()


def start():
    stopping = threading.Event()

    def work():
        last_cleanup = 0.0
        while not stopping.is_set():
            try:
                if time.monotonic() - last_cleanup > 600:
                    expire(SessionLocal)
                    last_cleanup = time.monotonic()
                if run_once(stopped=stopping.is_set):
                    continue
            except Exception:
                log.exception("Book import queue unavailable")
            stopping.wait(1)

    thread = threading.Thread(target=work, name="novel-imports", daemon=True)
    thread.start()

    def shutdown():
        stopping.set()
        thread.join(timeout=5)

    shutdown.is_alive = thread.is_alive
    return shutdown
