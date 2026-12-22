"""Only verified, terminal chat batches may skip the final language request."""

# ruff: noqa: F811
import uuid
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.adapters.model_sdk import failure
from app.models.billing import CreditEntry
from app.models.conversation import ConversationMessage
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.modules.generation import jobs
from app.modules.harness import checkpoint, kernel, runtime
from tests.test_agent_authoring import Author
from tests.test_agent_plan_quotes import approve
from tests.test_generation_billing import account, configure
from tests.test_harness_credit_retry import claim
from tests.test_harness_kernel_control import switch_then_disconnect
from tests.test_media_workflow import studio  # noqa: F401


def generate(studio, monkeypatch, *, automatic=False, caption=False):
    provider = configure(studio, amount="1")["provider_name"]
    commands = []
    monkeypatch.setattr(jobs, "dispatch", lambda db, job: commands.append(job.id))
    request = "生成一张武侠风人像" + ("，再写一句海报文案" if caption else "")
    options = {"automation": {
        "mode": "continuous", "media": ["image"], "budget_points": 100, "max_outputs": 1,
    }} if automatic else {}
    author = Author(studio, monkeypatch, content=request, **options)
    goals = {"goals": [
        {"outcome": "武侠人像", "proof": "image"},
        {"outcome": "海报文案", "proof": "text"},
    ]} if caption else {"intent": "image"}
    root = author.action(
        kind="tool", tool="capabilities.discover",
        arguments={"names": ["media.models", "media.plan"]}, **goals,
    )
    author.action(kind="tool", tool="media.models", arguments={"modality": "image"})
    author.action(kind="tool", tool="media.plan", arguments={
        "summary": "武侠人像", "items": [
            {"provider": provider, "request_type": "image", "prompt": "持剑的侠客"},
        ],
    })
    sessions = author.sessions
    with sessions.begin() as db:
        run = db.get(ProductionRun, author.run_id)
        assert not db.scalar(select(GenerationJob.id))
        if not automatic:
            assert run.status == "needs_plan_approval"
            key, revision = uuid.uuid4(), run.revision
            for _ in range(2):
                approve(author, db, key, revision, budget=100)
        assert db.get(ProductionTask, root).status == "waiting_children"
    ticket = claim(sessions, author.run_id)
    for _ in range(2):
        runtime.execute(ticket, sessions)
    jid, = commands
    with sessions() as db:
        jobs.execute(db, jid)
        jobs.execute(db, jid)
    check = claim(sessions, author.run_id)
    runtime.execute(check, sessions)
    runtime.execute(check, sessions)
    with sessions() as db:
        child = db.get(ProductionTask, uuid.UUID(check["task_id"]))
        assert child.status == "succeeded", child.error
        assert child.state["technical_checks"][0]["coverage"]["full_decode"]
        assert db.get(ProductionTask, root).status == "queued"
    return author, root, jid


@pytest.mark.parametrize("automatic", [False, True])
def test_verified_image_survives_unavailable_writer_and_duplicate_activities(
    studio, monkeypatch, automatic,
):
    author, root, jid = generate(studio, monkeypatch, automatic=automatic)
    sessions = author.sessions
    with sessions() as db:
        parent = db.get(ProductionTask, root)
        assert checkpoint.pending_origin(parent.state) == "delivery"
        selected, = checkpoint.delivery_selection(parent.state)
        assert "outline" not in parent.state
    monkeypatch.setitem(kernel._KERNELS, "mock", lambda *_: pytest.fail("unexpected model call"))
    if not automatic:
        switch_then_disconnect(sessions, author.ids, author.run_id, monkeypatch)
    ticket = claim(sessions, author.run_id)
    runtime.execute(ticket, sessions)
    runtime.execute(ticket, sessions)
    with sessions() as db:
        parent = db.get(ProductionTask, root)
        # A matching fresh full decode is reusable. No second decode is scheduled.
        assert parent.status == "succeeded", (parent.status, parent.error)
        assert db.get(ProductionRun, author.run_id).status == "succeeded"
        assert parent.result["verified_outputs"][0]["reference"] == selected
        msg = db.get(ConversationMessage, author.message_id)
        assert msg.status == "completed" and not msg.error
        output, = msg.context["outputs"]
        assert output["id"] == selected["id"] and output["job_id"] == str(jid)
        expected = (
            "harness.batchPreview" if parent.state["delivered_batch"]["simulated"]
            else "conversation.imageReady"
        )
        assert msg.context["system_copy"][0]["key"] == expected
        assert list(db.scalars(select(GenerationJob.id))) == [jid]
        assert list(db.scalars(select(CreditEntry.reference_id).filter_by(
            kind="generation_settle"
        ))) == [jid]
    assert account(studio) == (900, 0)


def test_image_with_outstanding_copy_keeps_the_writer_and_its_receipt(studio, monkeypatch):
    author, root, jid = generate(studio, monkeypatch, caption=True)
    with author.sessions() as db:
        assert not checkpoint.pending_origin(db.get(ProductionTask, root).state)
    before = len(author.packets)
    caption = "一剑入江湖，风雪不问归途。"
    author.action(kind="finish", message=caption)
    assert len(author.packets) == before + 1
    prompt = kernel.prepare_cloud_prompt(author.packets[-1])
    assert "JSON" in prompt.system and prompt.view["goals"][-1]["proof"] == "text"
    with author.sessions() as db:
        msg = db.get(ConversationMessage, author.message_id)
        assert msg.status == "completed" and caption in msg.content
        output, = msg.context["outputs"]
        assert output["job_id"] == str(jid)
    assert account(studio) == (900, 0)


def test_writer_rejection_keeps_the_successful_child_visible_and_settled(studio, monkeypatch):
    author, root, jid = generate(studio, monkeypatch, caption=True)

    def reject(*_):
        raise failure(SimpleNamespace(status_code=400))

    monkeypatch.setitem(kernel._KERNELS, "mock", reject)
    runtime.execute(claim(author.sessions, author.run_id), author.sessions)
    with author.sessions() as db:
        msg = db.get(ConversationMessage, author.message_id)
        assert msg.status == "failed" and "400" in msg.error
        output, = msg.context["outputs"]
        assert output["job_id"] == str(jid)
        coordinator, child = msg.progress
        assert coordinator["id"] == str(root) and coordinator["role"] == "coordinator"
        assert coordinator["error"]["code"] == "PROVIDER_ERROR"
        assert child["status"] == "succeeded" and child["tool"] == "media.generate"
        assert child["job_id"] == output["job_id"] and child["parent_id"] == str(root)
        assert list(db.scalars(select(GenerationJob.id))) == [jid]
    assert account(studio) == (900, 0)
