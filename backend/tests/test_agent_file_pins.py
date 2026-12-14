"""Follow approved files, retaining the initial selected version as immutable evidence."""

# ruff: noqa: F811
import uuid
from types import SimpleNamespace

import pytest
from sqlalchemy import event, select

from app.core.errors import Conflict
from app.models.harness import ProductionRun, ProductionTask
from app.models.narrative import Chapter
from app.models.shot import Shot
from app.models.timeline import Timeline
from app.modules.harness import file_pins, plan_contracts, project_tools, service, timeline_tools
from app.modules.harness.timeline_changes import TOOL
from app.modules.timeline import editing, schemas
from tests.test_agent_authoring import Author
from tests.test_agent_timeline_changes import document, operation
from tests.test_agent_timeline_exports import export_jobs, line
from tests.test_book_reading import book
from tests.test_harness_context import context
from tests.test_harness_editing_tools import work
from tests.test_harness_runtime import plan
from tests.test_media_workflow import studio  # noqa: F401


def pin(db, ctx, kind, row):
    return project_tools.bind_files(
        db,
        ctx,
        [
            project_tools.FileReference(kind=kind, id=row.id, expected_updated_at=row.updated_at),
        ],
    )[0]


def test_approved_chapter_pins_refresh_metadata_in_one_read(studio):
    _, sessions, ids = studio
    novel = book(studio, 3)
    with sessions() as db:
        ctx = context(db, ids)
        chapters = list(db.scalars(select(Chapter).where(
            Chapter.novel_id == uuid.UUID(novel["id"])
        ).order_by(Chapter.ordinal).with_for_update()))
        originals = [pin(db, ctx, "chapter", row) for row in chapters]
        run = SimpleNamespace(context={"project_files": originals})
        task = SimpleNamespace(state={})
        for row in chapters[:2]:
            row.content += "天光破晓。"
        db.flush()
        expected = [pin(db, ctx, "chapter", row) for row in chapters]
        updates = [{"kind": "chapter", "id": str(row.id)} for row in chapters[:2]]
        reads = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: reads.append(a[2]))
        file_pins._record_targets(db, ctx, run, task, updates)
        assert len(reads) == 1
        assert file_pins.effective(run, task) == expected
        assert expected[0]["characters"] == originals[0]["characters"] + 5
        assert expected[1]["parent_name"] == "归途"
        assert expected[2] == originals[2]


def selected(studio, monkeypatch):
    _, sessions, ids = studio
    args, _ = line(studio)
    tid = uuid.UUID(args["timeline_id"])
    with sessions() as db:
        ctx = context(db, ids)
        files = [
            pin(db, ctx, "timeline", db.get(Timeline, tid)),
            pin(db, ctx, "shot", db.get(Shot, uuid.UUID(ids["shot"]))),
        ]
        before = document(db, ids, args)
    author = Author(
        studio,
        monkeypatch,
        history={"messages": [], "history_truncated": False, "project_files": files},
    )
    # Explicit file selection may grant access to a different work's edit,
    # but never automatically to future external saves on that file.
    wid = uuid.UUID(str(work(studio)))
    with sessions.begin() as db:
        db.get(ProductionRun, author.run_id).work_id = wid
    author.save(TOOL, **args, edits=[operation(before, "subtitles", text="初见")])
    return author, files, before, tid


def test_same_agent_can_keep_editing_and_export_the_selected_file(studio, monkeypatch):
    author, files, before, tid = selected(studio, monkeypatch)
    sessions, ids = author.sessions, author.ids
    rev = before["revision"] + 1
    (saved,) = author.save(
        TOOL, timeline_id=str(tid), revision=rev, edits=[operation(before, "audio", gain_db=-7)]
    )
    assert author.packets[-1]["project_files"][0] != files[0]
    assert saved["revision"] == rev + 1
    args = {"timeline_id": str(tid), "revision": rev + 1}
    author.action(
        kind="tool",
        tool="capabilities.discover",
        arguments={"names": [timeline_tools.READ, timeline_tools.EXPORT]},
    )
    task_id = author.action(kind="tool", tool=timeline_tools.READ, arguments=args)
    with sessions() as db:
        task = db.get(ProductionTask, task_id)
        assert task.state["steps"][-1]["receipt"]["data"]["revision"] == rev + 1
        assert len(task.state[file_pins.KEY]) == 1
        assert db.get(ProductionRun, author.run_id).context["project_files"] == files
        current = pin(db, context(db, ids), "timeline", db.get(Timeline, tid))
        assert author.packets[-1]["project_files"] == [current, files[1]]
    author.action(kind="tool", tool=timeline_tools.EXPORT, arguments=args)
    with sessions() as db:
        task = db.get(ProductionTask, task_id)
        assert task.status == "waiting_job", (task.status, task.error, task.state.get("steps"))
        (job,) = db.scalars(export_jobs()).all()
        assert job.status == "succeeded", job.error
        assert job.input_snapshot["explicit_timeline"]
        assert job.input_snapshot["options"]["timeline_revision"] == rev + 1
        assert job.input_snapshot["options"]["audio"][0]["gain_db"] == -7
        assert job.input_snapshot["options"]["subtitles"][0]["text"] == "初见"


def test_original_file_is_still_stale_for_peers_and_another_writer_invalidates_own_save(
    studio, monkeypatch
):
    author, files, before, tid = selected(studio, monkeypatch)
    sessions, ids = author.sessions, author.ids
    args = timeline_tools.ExportTimeline(timeline_id=tid, revision=before["revision"] + 1)
    with sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        ctx = context(db, ids)
        task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == run.id))
        actual = pin(db, ctx, "timeline", db.get(Timeline, tid))
        peer = SimpleNamespace(state={}, specification=task.specification)
        assert file_pins.effective(run, peer) == files
        assert file_pins.effective(run, None) == files
        assert file_pins.effective(run, task) == [actual, files[1]]
        look = project_tools.Read(kind="timeline", id=tid)
        with pytest.raises(Conflict):
            project_tools.read(db, ctx, plan_contracts.task_context(run, peer), look)
        with pytest.raises(Conflict):
            timeline_tools.preflight(db, ctx, plan_contracts.task_context(run, peer), args)
        assert (
            project_tools.read(db, ctx, plan_contracts.task_context(run, task), look)["item"][
                "revision"
            ]
            == args.revision
        )
        with pytest.raises(Conflict):
            project_tools.read(
                db,
                ctx,
                plan_contracts.task_context(run, task),
                project_tools.Read(
                    kind="timeline", id=tid, expected_updated_at=files[0]["expected_updated_at"]
                ),
            )
    with sessions.begin() as db:
        update = schemas.TimelineDocumentIn.model_validate(
            document(db, ids, {"timeline_id": str(tid)})
        )
        update.items[1].note = "剪辑师的新版本"
        editing.save_document(db, context(db, ids), tid, update)
    with sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == run.id))
        ctx = context(db, ids)
        latest = pin(db, ctx, "timeline", db.get(Timeline, tid))
        with pytest.raises(Conflict):
            project_tools.read(db, ctx, plan_contracts.task_context(run, task), look)
        args.revision += 1
        with pytest.raises(Conflict):
            timeline_tools.preflight(db, ctx, plan_contracts.task_context(run, task), args)
        run.context = {**run.context, "project_files": [files[1], latest]}
        assert file_pins.effective(run, task) == [files[1], latest]
        assert timeline_tools.preflight(db, ctx, plan_contracts.task_context(run, task), args)
        run.context = {**run.context, "project_files": [files[1]]}
        assert file_pins.effective(run, task) == [files[1]]


def test_delegated_plan_validates_and_inherits_only_its_own_parent_save(studio, monkeypatch):
    author, files, before, tid = selected(studio, monkeypatch)
    draft = plan(
        (
            "export",
            {
                "kind": "tool",
                "tool": timeline_tools.EXPORT,
                "expected_output": "artifact",
                "arguments": {"timeline_id": str(tid), "revision": before["revision"] + 1},
            },
        )
    )
    with author.sessions.begin() as db:
        run = db.get(ProductionRun, author.run_id)
        parent = db.scalar(select(ProductionTask).where(ProductionTask.run_id == run.id))
        ctx = context(db, author.ids)
        contracts = plan_contracts.validate_plan(db, ctx, run, draft, parent=parent)
        (child,) = service._insert_plan(db, run, draft, parent, contracts, 1)
        assert child.state[file_pins.KEY] == parent.state[file_pins.KEY]
        assert file_pins.effective(run, child) == file_pins.effective(run, parent)
        assert run.context["project_files"] == files
