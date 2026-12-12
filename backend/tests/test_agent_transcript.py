"""Only visible, immutable references to reviewed ASR drafts cross chat boundaries."""

# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import event, select

from app.core.errors import Conflict
from app.models.harness import ProductionRun, ProductionTask
from app.models.library import LibraryMedia
from app.models.transcription import TranscriptionRun
from app.modules.harness import project_tools, transcription_tools, transcription_wait
from app.modules.transcription import worker
from tests import test_harness_transcription_tools as protocol
from tests.test_harness_editing_tools import ctx
from tests.test_harness_transcription_tools import register  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401


def draft(studio, monkeypatch):
    sessions, ids, run_id, task_id, grant, args, ident = protocol.start(studio, monkeypatch)
    protocol.waiting(sessions, task_id, ident)
    protocol.simulated_protocol(monkeypatch, sessions, run_id)
    worker.process(ident)
    return sessions, ids, run_id, task_id, grant, args, ident


def test_read_finished_transcription_by_immutable_source_and_file_selection(studio, monkeypatch):
    client, _, _ = studio
    sessions, ids, run_id, task_id, grant, args, ident = draft(studio, monkeypatch)
    with sessions.begin() as db:
        run = db.get(ProductionRun, run_id)
        assert transcription_wait.poll_waiting(db, run)[0]["kind"] == "task.transcription_completed"
        ref, = db.get(ProductionTask, task_id).state["saved_resources"]
        assert ref["kind"] == "transcription" and ref["id"] == str(ident)
        assert ref["cue_count"] == 1 and ref["version_id"] == args["version_id"]
        assert "cues" not in ref and "raw_cues" not in ref
        source = db.scalars(select(LibraryMedia)).one()
        assert ref["name"] == source.name

    root = f"/api/v1/projects/{ids['project']}/production/resources"
    params = {"kind": "transcription", "search": ref["name"], "parent_id": args["version_id"]}
    result = client.get(root, params=params)
    assert result.status_code == 200, result.text
    row, = result.json()["items"]
    assert row["id"] == ref["id"] and row["parent_id"] == args["version_id"]
    path = root + "/transcription/" + str(ident)
    preview = client.get(path).json()["item"]
    assert preview["preview"][0]["text"] == "模拟识别协议结果"
    assert preview["transcript"]["revision"] == 0
    assert preview["transcript"]["tool"] == "media.transcription_status"
    assert "raw_cues" not in preview and "execution_snapshot" not in preview
    binding = project_tools.FileReference(
        kind="transcription", id=ident, expected_updated_at=row["updated_at"],
    )
    lookup = transcription_tools.StatusArgs(transcription_id=ident)
    with sessions.begin() as db:
        context = ctx(db, ids)
        statements = []
        event.listen(
            db.connection(), "before_cursor_execute", lambda *args: statements.append(args[2])
        )
        files = project_tools.bind_files(db, context, [binding])
        assert len(statements) == 1
        grant.input_context["project_files"] = files
        assert transcription_tools.status(db, context, grant, lookup)["draft_ready"]
        db.get(TranscriptionRun, ident).revision += 1
    with sessions.begin() as db:
        with pytest.raises(Conflict):
            transcription_tools.status(db, ctx(db, ids), grant, lookup)
        db.scalars(select(LibraryMedia)).one().project_id = ids["other"]
    assert not client.get(root, params=params).json()["items"]
    assert client.get(path).status_code == 404


def test_file_browse_pages_long_drafts_without_loading_segments(studio, monkeypatch):
    sessions, ids, _, _, _, args = protocol.setup(studio)
    with sessions.begin() as db:
        context = ctx(db, ids)
        rows = [
            TranscriptionRun(
                project_id=context.project.id, created_by=context.user.id,
                version_id=uuid.UUID(args["version_id"]), model_key="fixture",
                status="ready" if i < 60 else "failed", total=1, completed=1,
            ) for i in range(62)
        ]
        db.add_all(rows)
        db.flush()
        statements = []
        event.listen(
            db.connection(), "before_cursor_execute", lambda *args: statements.append(args[2])
        )
        found = set()
        after = None
        while True:
            page = project_tools.browse(db, context, None, project_tools.Browse(
                kind="transcription", parent_id=rows[0].version_id, limit=25, after=after,
            ))
            assert not found.intersection(x["id"] for x in page["items"])
            found.update(x["id"] for x in page["items"])
            after = page["next_after"]
            if not after:
                break
        assert found == {r.id for r in rows[:60]}
        assert len(statements) == 3 and all("cues" not in sql for sql in statements)
