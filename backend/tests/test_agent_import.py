"""Private chat upload -> reviewed public version -> async probe -> local ASR."""

# ruff: noqa: F811
import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import func, select

from app.core.config import settings
from app.core.errors import Conflict, Forbidden
from app.models.attachment import Attachment
from app.models.conversation import Conversation, ConversationMessage
from app.models.harness import ProductionRun, ProductionTask, ProductionWake
from app.models.library import LibraryMedia, MediaVersion
from app.models.transcription import TranscriptionRun
from app.modules.harness import scheduler, service, wake
from app.modules.harness.library_import import IMPORT, ImportAttachment
from app.modules.harness.plan_contracts import task_context
from app.modules.library import worker
from app.modules.transcription import worker as transcription_worker
from tests.test_agent_authoring import Author
from tests.test_conversation_attachments import save, upload
from tests.test_harness_context import context
from tests.test_harness_conversation import start
from tests.test_harness_editing_tools import sound
from tests.test_harness_runtime import command
from tests.test_harness_transcription_tools import register, simulated_protocol  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401


@pytest.fixture
def original(studio, tmp_path, monkeypatch):
    client, sessions, ids = studio
    monkeypatch.setattr(settings, "library_worker_enabled", True)
    monkeypatch.setattr(settings, "library_staging_dir", str(tmp_path / "staging"))
    monkeypatch.setattr(settings, "library_staging_reserve_bytes", 0)
    monkeypatch.setattr(worker, "SessionLocal", sessions)
    item = upload(client, ids, sound(1), "未公开采访.wav")
    assert item["status"] == "ready"
    ident = uuid.UUID(item["id"])
    with sessions.begin() as db:
        save(db, ids, [ident])
        row = db.get(Attachment, ident)
        row.tags, row.description = ["private"], "personal notes"
    history = {
        "messages": [], "history_truncated": False,
        "current_attachments": [{**item, "source_type": "attachment", "role": "reference"}],
    }
    args = {
        "attachment_id": str(ident), "expected_blob_hash": item["blob_hash"], "name": "访谈原声"
    }
    return history, args


def decide(author, review, action="approve_tool"):
    with author.sessions.begin() as db:
        command(db, author.ids, author.run_id, action, **review)


def test_chat_confirmation_uses_prior_grant_before_retiring_current_inputs(
    studio, original, monkeypatch
):
    history, args = original
    author = Author(studio, monkeypatch, history=history)
    review = author.propose(IMPORT, **args)
    with author.sessions.begin() as db:
        run = db.get(ProductionRun, author.run_id)
        chat = db.get(Conversation, run.conversation_id)
        request_key = review.pop("request_key")
        _, resumed, _ = start(
            db, author.ids, chat, ordinal=4, content="确认共享", request_key=request_key,
            production={"run_id": run.id, "action": "approve_tool", **review},
        )
        assert resumed.id == run.id and not resumed.context["current_attachments"]
        task, = service.tasks(db, run)
        assert task.status == "waiting_import"
        assert db.scalar(select(func.count()).select_from(MediaVersion)) == 1


def test_approved_private_audio_waits_for_ready_original_then_transcribes(
    studio, original, monkeypatch
):
    history, args = original
    author = Author(studio, monkeypatch, history=history)
    review = author.propose(IMPORT, **args)
    tid, = review["task_ids"]
    with author.sessions() as db:
        assert not db.scalar(select(LibraryMedia))
        message = db.get(ConversationMessage, author.message_id)
        card, = message.context["production"]["reviews"]
        preview = card["proposal"]
        assert preview["source"]["filename"] == "未公开采访.wav"
        assert preview["content"] == "whole_original" and preview["visibility"] == "project_members"
        assert not preview["existing_version_id"]
    decide(author, review)
    decide(author, review)  # Lost HTTP acknowledgement.
    with author.sessions.begin() as db:
        task = db.get(ProductionTask, tid)
        assert task.status == "waiting_import" and not task.state.get("saved_resources")
        version_id = uuid.UUID(task.state["waiting_import_id"])
        version = db.get(MediaVersion, version_id)
        assert version.status == "queued" and version.original_hash == args["expected_blob_hash"]
        assert version.filename == "source.wav" and version.uploaded_bytes == version.size_bytes
        item = db.get(LibraryMedia, version.media_id)
        assert item.name == args["name"] and item.tags == [] and item.description == ""
        assert not worker.staging_path(version_id).exists()
        assert db.scalar(select(func.count()).select_from(MediaVersion)) == 1
        assert not db.scalar(select(TranscriptionRun))
        run = db.get(ProductionRun, author.run_id)
        sequence = run.event_sequence
        assert run.status == "running"
        assert scheduler.candidates(db) == []
        assert service.claim(db, run.id) is None and run.event_sequence == sequence
        version.status = "processing"  # A previous worker died before deriving the proxy.
    worker.process(version_id)
    with author.sessions() as db:
        ready = db.get(MediaVersion, version_id)
        assert ready.status == "ready" and ready.proxy_hash, ready.error
        assert scheduler.candidates(db) == [author.run_id]
    author.action(
        kind="tool", tool="capabilities.discover", arguments={"names": ["media.transcribe"]}
    )
    packet = author.packets[-1]
    resource, = packet["saved_resources"]
    assert packet["review_decision"]["applied"]["resources"] == [resource]
    assert resource["status"] == "ready" and resource["id"] == str(version_id)
    assert packet["steps"][-1]["receipt"]["data"] == resource
    task_id = author.action(
        kind="tool", tool="media.transcribe",
        arguments={
            "version_id": resource["id"], "language": "zh",
            "expected_blob_hash": resource["expected_blob_hash"],
        },
    )
    with author.sessions() as db:
        task = db.get(ProductionTask, task_id)
        assert task.status == "waiting_transcription", (task.error, task.state["steps"][-1])
        trans_id = uuid.UUID(task.state["waiting_transcription_id"])
    calls = simulated_protocol(monkeypatch, author.sessions, author.run_id)
    transcription_worker.process(trans_id)
    assert calls == ["health", 1000]
    author.action(kind="finish", message="原声已入库，转写草稿待审核。")
    with author.sessions() as db:
        assert db.get(ProductionRun, author.run_id).status == "succeeded"
        assert db.get(TranscriptionRun, trans_id).published_revision is None
    again = Author(studio, monkeypatch, history=history)
    reuse = again.propose(IMPORT, **{**args, "name": "不要重命名"})
    with author.sessions() as db:
        card, = db.get(ConversationMessage, again.message_id).context["production"]["reviews"]
        assert card["proposal"]["existing_version_id"] == str(version_id)
        assert card["proposal"]["name"] == args["name"]
    decide(again, reuse)
    again.action(kind="finish", message="复用已确认的项目素材")
    with author.sessions() as db:
        assert db.scalar(select(func.count()).select_from(MediaVersion)) == 1
        assert db.scalar(select(func.count()).select_from(LibraryMedia)) == 1


@pytest.mark.parametrize("change", ["decline", "hide", "rename", "scope", "source", "concurrent"])
def test_no_implicit_sharing_or_duplicate_publication(studio, original, change, monkeypatch):
    history, args = original
    author = Author(studio, monkeypatch, history=history)
    review = author.propose(IMPORT, **args)
    if change == "decline":
        decide(author, review, "reject_tool")
        author.action(kind="finish", message="保留私有原件。")
    elif change == "concurrent":
        second = Author(studio, monkeypatch, history=history)
        decide(second, second.propose(IMPORT, **args))
        with pytest.raises(Conflict):
            decide(author, review)
    else:
        with author.sessions.begin() as db:
            source = db.get(Attachment, uuid.UUID(args["attachment_id"]))
            if change == "hide":
                source.hidden_at = datetime.now(UTC)
            elif change == "rename":
                source.metadata_revision += 1
            elif change == "source":
                source.blob_hash = None
            else:
                run = db.get(ProductionRun, author.run_id)
                run.context = {**run.context, "current_attachments": []}
        with pytest.raises((Conflict, Forbidden)):
            decide(author, review)
    with author.sessions() as db:
        count = int(change == "concurrent")
        assert db.scalar(select(func.count()).select_from(LibraryMedia)) == count
        assert db.scalar(select(func.count()).select_from(MediaVersion)) == count
        assert not db.scalar(select(TranscriptionRun))


def test_private_crop_other_turn_and_foreign_owner_are_not_grants(studio, original, monkeypatch):
    history, args = original
    author = Author(studio, monkeypatch, history=history)
    change = ImportAttachment(summary="导入", **args)
    with author.sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        task, = service.tasks(db, run)
        ctx = context(db, author.ids)
        ref, = run.context["references"]
        crop = {**ref, "start_ms": 0, "end_ms": 600}
        task.specification = {**task.specification, "references": [crop]}
        with pytest.raises(Forbidden):
            change.preview(db, ctx, task_context(run, task), lock=False)
        run.context = {**run.context, "current_attachments": [{"reference": crop}]}
        with pytest.raises(Forbidden):
            change.preview(db, ctx, task_context(run, task), lock=False)
        run.context = {**run.context, "current_attachments": history["current_attachments"]}
        task.specification = {**task.specification, "references": [ref]}
        db.get(Attachment, change.attachment_id).created_by = uuid.uuid4()
        db.flush()
        with pytest.raises(Conflict):
            change.preview(db, ctx, task_context(run, task), lock=False)


@pytest.mark.parametrize("broken", [True, False])
def test_library_terminal_event_signals_exact_temporal_wait_and_fences_failure(
    studio, original, monkeypatch, broken
):
    history, args = original
    author = Author(studio, monkeypatch, history=history)
    review = author.propose(IMPORT, **args)
    decide(author, review)
    with author.sessions.begin() as db:
        run = db.get(ProductionRun, author.run_id)
        run.orchestrator, run.temporal_target = "temporal", settings.temporal_target
        wake.enqueue(db, run)
        ticket = db.get(ProductionWake, run.id).token
        version = db.scalar(select(MediaVersion))
        vid = version.id
        wake.import_finished(db, uuid.uuid4())
        assert db.get(ProductionWake, run.id, populate_existing=True).token == ticket
        if broken:
            version.size_bytes += 1
    worker.process(vid)
    with author.sessions.begin() as db:
        assert db.get(ProductionWake, author.run_id).token != ticket
        run, rows = service.maintain(db, author.run_id, orchestrator="temporal")
        task, = rows
        if broken:
            assert task.status == run.status == "failed"
            assert task.error["code"] == "IMPORT_UNAVAILABLE"
            assert "saved_resources" not in task.state
        else:
            assert task.status == "queued" and task.state["saved_resources"][0]["id"] == str(vid)
        assert db.scalar(select(func.count()).select_from(MediaVersion)) == 1
