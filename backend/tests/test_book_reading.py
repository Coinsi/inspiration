"""A real chat, task claims, interruption and index reuse. No provider calls."""

# ruff: noqa: F811
import json
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import event, func, select

from app.core.config import settings
from app.core.errors import Conflict
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask
from app.models.narrative import Chapter, ChapterReading, Novel, NovelReading
from app.modules.harness import book_reading as reading
from app.modules.harness import kernel, project_tools, runtime, service
from app.modules.harness.prompt_budget import MAX_BYTES
from tests.test_harness_context import context
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def book(studio, count, length=6):
    _, sessions, ids = studio
    with sessions() as db:
        n = Novel(project_id=ids["project"], title="归途", code="NOVEL-1")
        db.add(n)
        db.flush()
        chapters = [
            Chapter(
                novel_id=n.id,
                ordinal=i,
                title=f"第{i}章",
                content=(
                    f"位置{i}。林秋决定追寻旧船的秘密。"
                    + "打捞队沿着河岸走去。" * length
                    + f"最后抵达第{i}座码头。"
                ),
            )
            for i in range(1, count + 1)
        ]
        if count > 40:
            chapters[0].title, chapters[0].content = "第一卷", ""
            chapters[count // 2].title, chapters[count // 2].content = "第二卷", ""
        db.add_all(chapters)
        db.commit()
        return {"kind": "novel", "id": str(n.id), "expected_updated_at": n.updated_at.isoformat()}


def ask(studio, monkeypatch, ref):
    client, _, ids = studio
    monkeypatch.setattr(settings, "production_harness_enabled", True)
    base = f"/api/v1/projects/{ids['project']}/conversations"
    url = base + "/" + post_ok(client, base, {})["id"]
    body = dict(
        content="你看这本小说讲了什么",
        project_files=[ref],
        mode="test",
        request_key=str(uuid.uuid4()),
    )
    user, reply = post_ok(client, url + "/messages", body)["messages"]
    (pin,) = user["context"]["project_files"]
    seen = []

    def decide(config, packet, media):
        seen.append(packet)
        return {"kind": "finish", "message": "根据所提供的资料概括。"}

    monkeypatch.setitem(kernel._KERNELS, "mock", decide)
    return uuid.UUID(reply["task_id"]), url, pin, seen


def turn(sessions, run_id, orchestrator="local"):
    with sessions() as db:
        ticket = service.claim(db, run_id, orchestrator=orchestrator)
        assert ticket, db.get(ProductionRun, run_id).status
        db.commit()
    runtime.execute(ticket, sessions)
    with sessions() as db:
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert task.status in ("queued", "succeeded"), (task.status, task.error)
        return task.status


@pytest.mark.parametrize("scheduler", ["local", "temporal"])
def test_index_resume_and_versioned_reuse(studio, monkeypatch, scheduler):
    client, sessions, ids = studio
    ref = book(studio, 83, length=73)
    with monkeypatch.context() as config:
        config.setattr(settings, "production_orchestrator", scheduler)
        rid, url, pin, seen = ask(studio, monkeypatch, ref)
    assert pin["entries"] == 83 and pin["edition"]
    monkeypatch.setattr(reading, "BATCH_SIZE", 30)
    monkeypatch.setattr(reading, "MAX_BATCHES", 1)
    assert turn(sessions, rid, scheduler) == "queued" and not seen
    progress = client.get(url).json()["messages"][-1]["context"]["production"]["book_reading"]
    assert progress[0]["indexed"] == 30 and progress[0]["mode"] == "indexing"
    # Another worker is interrupted after claiming and before finishing its next batch.
    with sessions() as db:
        ticket = service.claim(db, rid, orchestrator=scheduler)
        db.commit()
        assert runtime.prepare(db, ticket)["book_index"]
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        task.lease_expires_at = datetime.now(UTC) - timedelta(days=3)
        db.commit()
    with sessions() as db:
        # The local scheduler records the expired lease first. Temporal
        # performs both checks in a single workflow inspection.
        run, _ = service.maintain(db, rid, orchestrator=scheduler)
        assert run.status == ("needs_attention" if scheduler == "local" else "running")
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert task.status == ("uncertain" if scheduler == "local" else "queued")
        db.commit()
    for _ in range(6):
        if turn(sessions, rid, scheduler) == "succeeded":
            break
    (packet,) = seen
    (report,) = packet["book_reading"]
    assert report["indexed"] == 83 and report["with_text"] == 81 and report["mode"] == "excerpts"
    refs = report["sources"]
    assert {s["volume"] for s in refs} == {"第一卷", "第二卷"}
    assert refs[0]["title"] == "第2章" and refs[-1]["title"] == "第83章"
    assert "第83座码头" in refs[-1]["excerpt"]
    prompt = kernel.prepare_cloud_prompt(packet)
    assert len((prompt.system + json.dumps(prompt.view, ensure_ascii=False)).encode()) <= MAX_BYTES
    assert "不能声称通读" in prompt.system
    assert prompt.view["book_reading"] == packet["book_reading"]
    msg = client.get(url).json()["messages"][-1]
    assert msg["status"] == "completed", msg
    assert msg["context"]["production"]["book_reading"][0]["sources"] == len(refs)
    visible = msg["context"]["production"]["book_reading"][0]
    assert visible["samples"][-1]["id"] == refs[-1]["source_id"]
    assert "excerpt" not in visible["samples"][-1]
    with sessions() as db:
        assert db.get(ProductionAttempt, uuid.UUID(ticket["attempt_id"])).status == "reconciled"
        assert db.scalar(select(func.count()).select_from(ChapterReading)) == 83
        page = reading.page(db, uuid.UUID(pin["id"]), 12, 6000)
        assert page["chapter_index"][0]["ordinal"] == 13 and page["next_offset"] == 24
    # No duplicate indexing on a new question.
    again, _, _, same = ask(studio, monkeypatch, ref)
    with monkeypatch.context() as cached:
        cached.setattr(reading, "_sections", lambda *_: pytest.fail("repeated full selection"))
        assert turn(sessions, again) == "succeeded" and len(same) == 1
    assert same[0]["book_reading"] == packet["book_reading"]
    with sessions() as db:
        saved = db.get(NovelReading, uuid.UUID(pin["id"]))
        assert saved.edition == pin["edition"] and "excerpt" not in saved.sections[0]
    with sessions() as db:
        db.scalar(select(Chapter).where(Chapter.ordinal == 12)).content = "新结局。"
        db.commit()
        with pytest.raises(Conflict):
            reading._status(db, ids["project"], [pin])
    updated, _, new_pin, updated_packets = ask(studio, monkeypatch, ref)
    assert new_pin["edition"] != pin["edition"]
    changed = []
    extract = reading._extract
    monkeypatch.setattr(reading, "_extract", lambda r: changed.append(r.id) or extract(r))
    assert turn(sessions, updated) == "queued"
    assert turn(sessions, updated) == "succeeded" and len(changed) == 1 and updated_packets
    with sessions() as db:
        assert db.get(NovelReading, uuid.UUID(pin["id"])).edition == new_pin["edition"]


@pytest.mark.parametrize("count", [0, 3])
def test_short_book_complete_or_explicitly_empty(studio, monkeypatch, count):
    _, sessions, ids = studio
    ref = book(studio, count)
    rid, _, pin, packets = ask(studio, monkeypatch, ref)
    assert pin["entries"] == count
    if count:
        assert turn(sessions, rid) == "queued" and not packets
    assert turn(sessions, rid) == "succeeded"
    (report,) = packets[0]["book_reading"]
    assert report["mode"] == ("full" if count else "empty")
    assert len(report["sources"]) == count
    if count:
        assert "第3座码头" in report["sources"][-1]["text"]
        with sessions() as db:
            chapter = db.scalar(select(Chapter).where(Chapter.ordinal == 1))
            ctx = context(db, ids)
            queries = []
            event.listen(db.connection(), "before_cursor_execute", lambda *a: queries.append(a[2]))
            files = project_tools.bind_files(
                db,
                ctx,
                [
                    project_tools.FileReference.model_validate(ref),
                    project_tools.FileReference(
                        kind="chapter", id=chapter.id, expected_updated_at=chapter.updated_at
                    ),
                ],
            )
            assert len(queries) == 1
            assert files[1]["parent_name"] == "归途" and files[1]["characters"] == len(
                chapter.content
            )
            queries.clear()
            item = project_tools.read(
                db, ctx, None, project_tools.Read(kind="chapter", id=chapter.id)
            )["item"]
            assert item["previous"] is None and item["next"]["name"] == "第2章"
            assert len(queries) == 1
            following = project_tools.read(
                db,
                ctx,
                None,
                project_tools.Read(
                    kind="chapter",
                    id=item["next"]["id"],
                    expected_updated_at=item["next"]["expected_updated_at"],
                ),
            )["item"]
            assert following["previous"]["id"] == str(chapter.id)
            assert following["next"]["name"] == "第3章"


def test_large_directory_coverage_and_budget(studio, monkeypatch):
    _, sessions, _ = studio
    ref = book(studio, 4223, length=365)
    rid, _, _, packets = ask(studio, monkeypatch, ref)
    for _ in range(9):
        if turn(sessions, rid) == "succeeded":
            break
    (packet,) = packets
    (report,) = packet["book_reading"]
    assert report["entries"] == report["indexed"] == 4223
    assert report["sources"][-1]["title"] == "第4223章"
    assert len(json.dumps(report, ensure_ascii=False).encode()) < 36000
    with sessions() as db:
        task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == rid))
        assert task.attempts < 10 and task.status == "succeeded"


def test_unsplit_import_never_masquerades_as_full_text(studio, monkeypatch):
    _, sessions, _ = studio
    ref = book(studio, 1)
    manuscript = (
        "为了回家，林秋登上渡轮。"
        + "夜色笼罩江面。" * 5200
        + "终于发现了父亲留下的秘密。"
        + "渡轮停靠港口。" * 5200
        + "原来故乡就在这里。"
    )
    with sessions() as db:
        db.scalar(select(Chapter)).content = manuscript
        db.commit()
    rid, _, _, packets = ask(studio, monkeypatch, ref)
    assert turn(sessions, rid) == "queued"
    assert turn(sessions, rid) == "succeeded"
    (report,) = packets[0]["book_reading"]
    assert report["characters"] == len(manuscript) and report["mode"] == "excerpts"
    (source,) = report["sources"]
    assert all(text in source["excerpt"] for text in ("回家", "秘密", "故乡"))
    assert "text" not in source
