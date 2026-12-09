"""A preview never publishes partial chapters, including after retries and interruptions."""

import hashlib
import io
import uuid
from datetime import timedelta
from zipfile import ZIP_DEFLATED, ZipFile

from sqlalchemy import event, func, inspect, select, text

from alembic import command
from app.models.narrative import Chapter, NovelImport, NovelImportChapter
from app.modules.narrative import book_import_worker as worker
from tests.test_library_migrations import library_migration_schema  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401


def epub(count):
    out = io.BytesIO()
    with ZipFile(out, "w", ZIP_DEFLATED) as book:
        book.writestr(
            "META-INF/container.xml",
            '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
        )
        book.writestr(
            "book.opf",
            "<package><metadata><title>渡口</title></metadata><manifest>"
            + "".join(
                f'<item id="c{i}" href="c{i}.xhtml" media-type="application/xhtml+xml"/>'
                for i in range(count)
            )
            + "</manifest><spine>"
            + "".join(f'<itemref idref="c{i}"/>' for i in range(count))
            + "</spine></package>",
        )
        for i in range(count):
            book.writestr(
                f"c{i}.xhtml", f"<html><body><h1>第{i + 1}章</h1><p>渡口 {i + 1}</p></body></html>"
            )
    return out.getvalue()


def submit(client, root, body, job_id=None):
    path = root + "/novel-imports/" + str(job_id or uuid.uuid4())
    response = client.post(
        path + "/file", files={"file": ("长篇.epub", body, "application/epub+zip")}
    )
    assert response.status_code == 202, response.text
    return path, response.json()


def test_confirm_reuses_all_prepared_chapters_and_the_original(studio, monkeypatch):  # noqa: F811
    client, sessions, ids = studio
    root = "/api/v1/projects/" + ids["project"]
    calls = []
    parse = worker.service.parse_book_file

    def tracked(*args, **kwargs):
        calls.append(True)
        return parse(*args, **kwargs)

    monkeypatch.setattr(worker.service, "parse_book_file", tracked)
    data = epub(531)
    lookup = {
        "id": str(uuid.uuid4()),
        "sha256": hashlib.sha256(data).hexdigest(),
        "filename": "长篇.epub",
        "mime": "application/epub+zip",
    }
    assert client.post(root + "/novel-imports/lookup", json=lookup).json() is None
    path, receipt = submit(client, root, data)
    assert receipt["phase"] == "queued"
    assert client.post(root + "/novel-imports/lookup", json=lookup).json()["id"] == receipt["id"]
    assert client.post(path + "/confirm").status_code == 409
    assert worker.run_once(sessions)
    preview = client.get(path).json()
    assert preview["phase"] == "ready" and preview["chapter_count"] == 531
    assert len(preview["chapters"]) == 40 and preview["chapters"][-1]["title"] == "第40章"
    assert client.get(root + "/novels").json() == []
    assert client.post(path + "/confirm").json()["phase"] == "saving"
    assert client.post(path + "/confirm").json()["phase"] == "saving"
    assert worker.run_once(sessions)
    done = client.get(path).json()
    assert done["phase"] == "done" and done["completed"] == done["total"] == 531
    assert client.post(path + "/confirm").json()["novel_id"] == done["novel_id"]
    directory = client.get(root + "/novels/" + done["novel_id"] + "/directory").json()["chapters"]
    assert [ch["ordinal"] for ch in directory] == list(range(1, 532))
    assert client.get(root + "/chapters/" + directory[-1]["id"]).json()["content"] == "渡口 531"
    assert (
        client.post(root + "/novel-imports/lookup", json=lookup).json()["novel_id"]
        == done["novel_id"]
    )
    assert submit(client, root, data)[1]["phase"] == "existing"
    assert len(client.get(root + "/novels").json()) == len(calls) == 1
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(NovelImportChapter)) == 0


def test_partial_preview_restart_and_atomic_publish_retry(studio, monkeypatch):  # noqa: F811
    client, sessions, ids = studio
    root = "/api/v1/projects/" + ids["project"]
    path, receipt = submit(client, root, epub(5))
    monkeypatch.setattr(worker, "BATCH", 2)

    def interrupt_after_batch():
        with sessions() as db:
            return db.get(NovelImport, uuid.UUID(receipt["id"])).phase == "preparing"

    assert worker.run_once(sessions, interrupt_after_batch)
    assert client.get(path).json()["completed"] == 2
    assert worker.run_once(sessions)
    assert client.get(path).json()["phase"] == "ready"
    client.post(path + "/confirm").raise_for_status()
    engine = sessions.kw["bind"]

    def interrupt_insert(conn, cursor, statement, parameters, context, executemany):
        if (
            context.compiled
            and getattr(context.compiled.statement, "is_insert", False)
            and context.compiled.statement.table is Chapter.__table__
        ):
            raise OSError("interrupted test write")

    event.listen(engine, "after_cursor_execute", interrupt_insert)
    try:
        assert worker.run_once(sessions)
    finally:
        event.remove(engine, "after_cursor_execute", interrupt_insert)
    assert client.get(path).json()["phase"] == "save_failed"
    assert client.get(root + "/novels").json() == []
    assert client.post(path + "/retry").json()["phase"] == "saving"
    assert worker.run_once(sessions)
    assert client.get(path).json()["phase"] == "done"
    assert len(client.get(root + "/novels").json()) == 1


def test_cancel_and_failure_do_not_publish_a_book(studio):  # noqa: F811
    client, sessions, ids = studio
    root = "/api/v1/projects/" + ids["project"]
    key = uuid.uuid4()
    data = epub(5)
    path, first = submit(client, root, data, key)
    assert submit(client, root, data, key)[1]["id"] == first["id"]
    assert (
        client.post(
            path + "/file", files={"file": ("another.epub", epub(2), "application/epub+zip")}
        ).status_code
        == 409
    )
    assert client.get(path.replace(ids["project"], str(ids["other"]))).status_code in (403, 404)
    assert worker.run_once(sessions)
    assert client.delete(path).status_code == 204
    assert client.get(path).json()["phase"] == "canceled"
    assert client.post(path + "/confirm").status_code == 409
    broken, _ = submit(client, root, b"invalid EPUB")
    assert worker.run_once(sessions)
    failure = client.get(broken).json()
    assert failure["phase"] == "parse_failed" and "书籍文件" in failure["error"]
    assert client.get(root + "/novels").json() == []
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(NovelImportChapter)) == 0


def test_workers_skip_owned_books_and_clean_only_expired_previews(studio):  # noqa: F811
    client, sessions, ids = studio
    root = "/api/v1/projects/" + ids["project"]
    first, first_receipt = submit(client, root, epub(5))
    second, second_receipt = submit(client, root, epub(2))
    job_id = uuid.UUID(first_receipt["id"])
    with sessions() as other_worker:
        key = int.from_bytes(job_id.bytes[8:], "big", signed=True)
        other_worker.execute(select(func.pg_advisory_xact_lock(key)))
        assert worker.run_once(sessions)
        assert client.get(second).json()["phase"] == "ready"
        assert client.get(first).json()["phase"] == "queued"
    assert worker.run_once(sessions)
    client.post(first + "/confirm").raise_for_status()
    assert worker.run_once(sessions)
    novel_id = client.get(first).json()["novel_id"]
    with sessions() as db:
        stale = db.get(NovelImport, uuid.UUID(second_receipt["id"]))
        stale.updated_at -= timedelta(days=3)
        db.commit()
    worker.expire(sessions)
    assert client.get(second).status_code == 404
    assert client.get(first).json()["novel_id"] == novel_id
    assert len(client.get(root + "/novels/" + novel_id + "/directory").json()["chapters"]) == 5
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(NovelImportChapter)) == 0


def test_staging_migration_and_storage_guards(library_migration_schema):  # noqa: F811
    conn, config, schema = library_migration_schema
    command.upgrade(config, "0076_novel_imports")
    assert {"novel_import", "novel_import_chapter"} <= set(
        inspect(conn).get_table_names(schema=schema)
    )
    triggers = conn.scalar(
        text("""SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=:schema
        AND c.relname IN ('novel_import','novel_import_chapter')
        AND t.tgname='guard_blob_reference'"""),
        {"schema": schema},
    )
    assert triggers == 2
    command.downgrade(config, "0075_script_model_provider")
    assert "novel_import" not in inspect(conn).get_table_names(schema=schema)
