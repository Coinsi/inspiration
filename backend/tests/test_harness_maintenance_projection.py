"""Scheduler transitions must reach durable chat history without a browser refresh."""

# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import event, select

from app.core.config import settings
from app.models.conversation import ConversationMessage
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.models.identity import Membership
from app.modules.harness import runtime, schemas
from app.modules.harness.temporal_activities import inspect_run
from tests.test_harness_conversation import conversation
from tests.test_harness_job_wait import prepared
from tests.test_media_workflow import studio  # noqa: F401


def attach(studio, scheduler):
    sessions, ids, rid, tid, jid, _ = prepared(studio, status="running")
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        run.policy = schemas.Policy().model_dump()
        run.orchestrator = scheduler
        if scheduler == "temporal":
            run.temporal_target = settings.temporal_target
        run.conversation_id = conversation(db, ids).id
        message = ConversationMessage(
            conversation_id=run.conversation_id, ordinal=2, role="assistant",
            execution_kind="production", execution_id=rid, status="running",
            request_key=uuid.uuid4(), content="",
        )
        db.add(message)
        db.flush()
        mid = message.id
    return sessions, rid, tid, jid, mid


def maintain(sessions, scheduler, rid):
    if scheduler == "temporal":
        inspect_run(sessions, rid)
    else:
        assert runtime._schedule(sessions, rid, allow_dispatch=False) is None


@pytest.mark.parametrize("scheduler", ["local", "temporal"])
def test_scheduler_publishes_one_changed_receipt_and_skips_stable_checks(studio, scheduler):
    sessions, rid, tid, jid, mid = attach(studio, scheduler)
    maintain(sessions, scheduler, rid)
    with sessions() as db:
        message = db.get(ConversationMessage, mid)
        assert message.progress and message.progress[0]["id"] == str(tid)
        seq = message.context["production"]["event_sequence"]
        assert seq == db.get(ProductionRun, rid).event_sequence > 0

    statements = []
    engine = sessions.kw["bind"]

    def count(_conn, _cursor, sql, *_):
        statements.append(sql)

    event.listen(engine, "before_cursor_execute", count)
    try:
        for _ in range(3):
            maintain(sessions, scheduler, rid)
    finally:
        event.remove(engine, "before_cursor_execute", count)
    assert not any("conversation_message" in sql for sql in statements)
    assert not any(sql.startswith(("UPDATE", "INSERT")) for sql in statements)

    with sessions.begin() as db:
        db.get(GenerationJob, jid).status = "failed"
    maintain(sessions, scheduler, rid)
    with sessions() as db:
        message = db.get(ConversationMessage, mid)
        assert message.status == db.get(ProductionRun, rid).status == "failed"
        assert message.progress[0]["status"] == db.get(ProductionTask, tid).status == "failed"
        assert message.context["production"]["event_sequence"] > seq


@pytest.mark.parametrize("scheduler", ["local", "temporal"])
@pytest.mark.parametrize("reason", ["PERMISSION_REVOKED", "FORMAT_VERSION_UNSUPPORTED"])
def test_auth_or_format_pause_is_durable_even_before_claim(studio, scheduler, reason):
    sessions, rid, _, _, mid = attach(studio, scheduler)
    with sessions.begin() as db:
        if reason == "PERMISSION_REVOKED":
            db.delete(db.scalars(select(Membership)).one())
        else:
            db.get(ProductionRun, rid).context = {"format_version": 2}
    for _ in range(2):
        assert not runtime._schedule(sessions, rid, allow_dispatch=True, orchestrator=scheduler)
        maintain(sessions, scheduler, rid)
    with sessions() as db:
        message = db.get(ConversationMessage, mid)
        run = db.get(ProductionRun, rid)
        assert message.status == run.status == "paused"
        assert message.context["production"]["pause_code"] == reason
        assert message.context["production"]["event_sequence"] == run.event_sequence == 1
