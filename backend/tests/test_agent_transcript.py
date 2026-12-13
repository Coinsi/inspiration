"""Only visible, immutable references to reviewed ASR drafts cross chat boundaries."""

# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import event, select

from app.core.errors import CapabilityUnsupported, Conflict, Forbidden
from app.models.harness import ProductionRun, ProductionTask
from app.models.library import LibraryMedia
from app.models.media_index import MediaAnnotation
from app.models.transcription import TranscriptionRun
from app.modules.harness import project_tools, transcription_tools, transcription_wait
from app.modules.harness.transcript_changes import TRANSCRIPT_TOOLS, EditTranscript
from app.modules.transcription import service, worker
from tests import test_harness_transcription_tools as protocol
from tests.test_agent_authoring import Author
from tests.test_harness_editing_tools import ctx
from tests.test_harness_runtime import command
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


def test_edit_and_publish_from_chat_have_separate_replayable_reviews(studio, monkeypatch):
    sessions, _, _, _, _, _, ident = draft(studio, monkeypatch)
    with sessions() as db:
        row = db.get(TranscriptionRun, ident)
        cue, = row.cues
        files = project_tools.bind_files(db, ctx(db, studio[2]), [
            project_tools.FileReference(
                kind="transcription", id=ident, expected_updated_at=row.updated_at
            ),
        ])
    author = Author(
        studio, monkeypatch,
        history={"messages": [], "history_truncated": False, "project_files": files},
    )
    edited, = author.save(
        "project.update_transcription", transcription_id=str(ident), revision=0, edits=[
            {"id": cue["id"], "text": "甲板", "end_ms": 500},
            {"action": "insert", "text": "海浪", "start_ms": 500, "end_ms": 999},
        ],
    )
    assert edited["kind"] == "transcription" and edited["revision"] == 1
    with sessions() as db:
        row = db.get(TranscriptionRun, ident)
        assert row.cues[0]["text"] == "甲板" and row.cues[1]["text"] == "海浪"
        assert row.published_revision is None and not db.scalar(select(MediaAnnotation))
        assert row.raw_cues[0]["text"] == "模拟识别协议结果"

    published, = author.save(
        "project.publish_transcription", transcription_id=str(ident), revision=1
    )
    assert published["published_revision"] == 1 and published["cue_count"] == 2
    assert author.packets[-1]["project_files"][0] != files[0]
    assert author.called == TRANSCRIPT_TOOLS.keys()
    edited, = author.save(
        "project.update_transcription", transcription_id=str(ident), revision=1,
        edits=[{"action": "remove", "id": cue["id"]}],
    )
    assert edited["cue_count"] == 1 and edited["published_revision"] == 1
    author.action(kind="finish", message="第二版尚未发布。")
    with sessions() as db:
        row = db.get(TranscriptionRun, ident)
        assert row.revision == 2 and row.cues[0]["text"] == "海浪"
        assert row.published_revision == 1
        annotations = db.scalars(select(MediaAnnotation).order_by(MediaAnnotation.start_ms)).all()
        assert [a.text for a in annotations] == ["甲板", "海浪"]
        assert all(a.source["reviewed"] for a in annotations)


def test_neither_an_edit_nor_a_publication_can_replace_a_changed_source(studio, monkeypatch):
    sessions, ids, _, _, _, _, ident = draft(studio, monkeypatch)
    with sessions() as db:
        cue, = db.get(TranscriptionRun, ident).cues
    author = Author(studio, monkeypatch)
    proposal = author.propose(
        "project.update_transcription", transcription_id=str(ident), revision=0,
        edits=[{"id": cue["id"], "text": "甲板"}],
    )
    with sessions.begin() as db:
        pending = db.get(ProductionTask, proposal["task_ids"][0])
        changes = pending.state["review"]["review"]["result"]["cue_changes"]
        assert changes == [{"before": cue, "after": {**cue, "text": "甲板"}}]
        # A corrupted import even with an unchanged revision cannot pass as reviewed.
        db.get(TranscriptionRun, ident).cues = [{**cue, "text": "其他版本"}]
    with sessions() as db, pytest.raises(Conflict):
        command(db, ids, author.run_id, "approve_tool", **proposal)
    with sessions.begin() as db:
        command(db, ids, author.run_id, "reject_tool", **proposal)
    publish = author.propose(
        "project.publish_transcription", transcription_id=str(ident), revision=0,
    )
    with sessions.begin() as db:
        row = db.get(TranscriptionRun, ident)
        assert row.cues[0]["text"] == "其他版本"
        other = TranscriptionRun(
            project_id=row.project_id, version_id=row.version_id, created_by=row.created_by,
            model_key="other", total=1, completed=1, status="ready",
            cues=[{**cue, "text": "团队新发布"}],
        )
        db.add(other)
        db.flush()
        service.publish(db, ctx(db, ids), other.id, 0)
    with sessions() as db, pytest.raises(Conflict):
        command(db, ids, author.run_id, "approve_tool", **publish)
    with sessions() as db:
        assert db.scalars(select(MediaAnnotation)).one().text == "团队新发布"
        assert db.get(TranscriptionRun, ident).published_revision is None


def test_updates_reject_ambiguous_cues_time_overruns_and_narrower_grants(studio, monkeypatch):
    sessions, ids, _, _, grant, _, ident = draft(studio, monkeypatch)
    with sessions() as db:
        cue, = db.get(TranscriptionRun, ident).cues
        context = ctx(db, ids)

        def preview(*patches):
            return EditTranscript(
                summary="字幕", transcription_id=ident, revision=0, edits=list(patches),
            ).preview(db, context, grant, lock=False)

        edit = {"id": cue["id"], "text": "校对"}
        with pytest.raises(Conflict):
            preview(edit, edit)
        with pytest.raises(Conflict):
            preview({"action": "remove", "id": uuid.uuid4()})
        with pytest.raises(CapabilityUnsupported):
            preview({**edit, "end_ms": 1500})
        with pytest.raises(CapabilityUnsupported):
            preview({**edit, "start_ms": 999})
        grant.input_context["narrowed_scope"] = True
        with pytest.raises(Forbidden):
            preview(edit)
