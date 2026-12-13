"""A price question cannot open a grant or charge the wallet."""

# ruff: noqa: F811
import uuid
from decimal import Decimal

import pytest
from pydantic import ValidationError
from sqlalchemy import select

from app.models.conversation import ConversationMessage
from app.models.creation import Creation
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.modules.generation import jobs
from app.modules.harness import kernel, media_plan, media_quote, plan_contracts, runtime
from app.modules.tools.contracts import ToolContext
from tests.test_agent_authoring import Author
from tests.test_agent_media_plan import batch, load
from tests.test_agent_plan_quotes import approve
from tests.test_creative_models import group
from tests.test_harness_context import context
from tests.test_harness_credit_retry import claim
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_model_channels import add, setup
from tests.test_production_scaling import queries


@pytest.mark.parametrize(
    "question",
    [
        "生成两段视频要多少钱，只询价不要执行。",
        "帮我生成两个视频需要多少积分？",
        "只估价，制作一张海报和一条视频，不要提交。",
        "带旁白的视频要多少积分？",
        "制作一张写着早餐的海报，只询价。",
        "How much would it cost to generate two videos?",
        "Estimate the cost to generate a video. Do not submit.",
    ],
)
def test_pricing_questions_do_not_require_an_artifact(question):
    assert media_quote.enquiry(question)
    assert plan_contracts.initial_output(question) == {}


@pytest.mark.parametrize(
    "order",
    [
        "生成两段视频，先估价，确认后提交。",
        "生成两段视频，报价多少？等我确认。",
        "请估价，确认后生成一段视频",
        "Generate a video after my approval. How much would it cost?",
        "请导出一段视频",
        "生成一张标着多少钱的海报，然后保存到项目。",
        "制作一张写着多少钱的海报。",
        "制作一个视频，台词是这个多少钱。",
        "做一张「只询价，多少钱」的海报。",
        'Generate a poster saying "how much is this?".',
    ],
)
def test_order_and_approval_intents_remain_available(order):
    assert not media_quote.enquiry(order)
    assert plan_contracts.initial_output(order)["expected_output"] == "artifact"


def quote_session(studio, monkeypatch):
    author = Author(studio, monkeypatch, content="生成两段视频要多少钱，只询价不要执行。")
    task = author.action(
        kind="tool",
        tool="capabilities.discover",
        arguments={"names": ["media.models", "media.quote"]},
    )
    offered = author.packets[0]["tools"][0]["input_schema"]["properties"]["names"]
    assert "media.quote" in offered["items"]["enum"]
    assert "media.plan" not in offered["items"]["enum"]
    assert "media.generate" not in offered["items"]["enum"]
    with author.sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        assert run.context["quote_only"]
        assert db.get(ProductionTask, task).specification["expected_output"] == "reply"
    return author, task


def test_price_receipt_uses_real_batch_contract_and_has_no_submission(studio, monkeypatch):
    author, task = quote_session(studio, monkeypatch)
    author.action(kind="tool", tool="media.models", arguments={"modality": "video"})
    args = {"items": [{**batch("夜航")["items"][0], "copies": 2}]}
    author.action(kind="tool", tool="media.quote", arguments=args)
    with author.sessions() as db:
        state = db.get(ProductionTask, task).state
        latest = state["steps"][-1]["receipt"]
        assert latest["status"] == "succeeded", latest
        data = latest["data"]
        assert data == state["media_quote"]
        assert data["count"] == data["requests"] == 2
        assert Decimal(data["points"]) == 100
        assert data["items"][0]["count"] == 2 and not data["submitted"]
        assert data["items"][0]["label"] == "夜航"
    author.action(kind="finish", message="两个独立请求合计约 100 积分，尚未提交。")
    assert [kernel.system_for(packet) for packet in author.packets] == [
        kernel.QUOTE_ENTRY_SYSTEM,
        kernel.MODEL_MENU_SYSTEM,
        kernel.QUOTE_SYSTEM,
        kernel.QUOTE_RESULT_SYSTEM,
    ]
    with author.sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        assert run.status == "succeeded" and run.policy["budget_points"] == 0
        assert not run.context.get("plan_grants") and not run.context.get("budget_reservations")
        assert not db.scalar(select(GenerationJob.id)) and not db.scalar(select(Creation.id))
        chat = db.get(ConversationMessage, author.message_id).context["production"]
        assert chat["media_quote"] == data and chat["plan"] is None and chat["reviews"] == []


@pytest.mark.parametrize("action", ["plan", "delegate", "media.generate", "media.plan", "finish"])
def test_wrong_action_on_a_quote_only_task_is_corrected_without_approval(
    studio, monkeypatch, action
):
    author, task = quote_session(studio, monkeypatch)
    args = batch("风景")
    if action in {"plan", "delegate"}:
        author.action(
            kind=action,
            plan={
                "summary": "申请权限",
                "tasks": [
                    {
                        "key": "generate",
                        "goal": "提交",
                        "kind": "tool",
                        "tool": "media.generate",
                        "arguments": args["items"][0],
                    },
                ],
            },
        )
    elif action == "finish":
        author.action(kind="finish", message="没有工具回执，价格随口报成零。")
    else:
        author.action(kind="tool", tool=action, arguments=args)
    with author.sessions() as db:
        row = db.get(ProductionTask, task)
        assert row.status == "queued" and row.state["decision_feedback"], (row.status, row.error)
        assert not row.state.get("pending_plan")
        assert not db.scalar(select(GenerationJob.id)) and not db.scalar(select(Creation.id))


def test_failed_requote_invalidates_old_amount(studio, monkeypatch):
    author, task = quote_session(studio, monkeypatch)
    author.action(kind="tool", tool="media.models", arguments={"modality": "video"})
    args = {"items": [batch("海港")["items"][0]]}
    author.action(kind="tool", tool="media.quote", arguments=args)
    with author.sessions() as db:
        assert db.get(ProductionTask, task).state["media_quote"]["points"]
    item = {**args["items"][0], "provider": "missing-after-an-edit"}
    author.action(kind="tool", tool="media.quote", arguments={"items": [item]})
    with author.sessions() as db:
        row = db.get(ProductionTask, task)
        assert row.state["steps"][-1]["receipt"]["status"] == "failed"
        assert not row.state.get("media_quote")
    author.action(kind="finish", message="仍然使用第一份估价")
    packet = author.packets[-1]
    assert kernel.system_for(packet) == kernel.QUOTE_SYSTEM
    view = kernel.decision_packet(packet, kernel.QUOTE_SYSTEM)
    assert [
        s["receipt"]["status"] for s in view["steps"] if s["receipt"]["tool"] == "media.quote"
    ] == ["failed"]
    with author.sessions() as db:
        row = db.get(ProductionTask, task)
        assert row.status == "queued" and row.state["decision_feedback"]
        assert not db.scalar(select(GenerationJob.id))


def test_quote_48_routed_inputs_is_one_live_price_pass(studio):
    client, sessions, ids = studio
    profiles = []
    for n in (1, 2):
        root, cid = setup(client, ids["project"], name=f"Channel {n}")
        profiles.append(
            add(
                client,
                root,
                cid,
                protocol="mock",
                modality="video",
                model=f"mock-{n}",
                price={"mode": "per_request", "amount": "1.25"},
            )
        )
    provider = group(client, root, profiles, modality="video")["provider_name"]
    args = media_quote.Request(
        items=[
            {
                "prompt": f"海岛 {n}",
                "request_type": "video",
                "provider": provider,
                "copies": 2 if n < 10 else 1,
            }
            for n in range(48)
        ]
    )
    with sessions() as db:
        ctx = context(db, ids)
        with queries(db) as statements:
            result = media_quote.quote(db, ctx, ToolContext(), args)
        print("48 routed price items / 58 requests SELECTs", len(statements))
        assert len(statements) <= 18
        assert Decimal(result["points"]) == Decimal("72.50")
        assert result["count"] == result["requests"] == 58
        assert all(r["provider"] == provider for r in result["items"])
        assert "mock-1" not in str(result) and "mock-2" not in str(result)
        assert not db.scalar(select(GenerationJob.id))


def test_explicit_duplicate_requests_are_distinct_but_each_claim_replays_once(studio, monkeypatch):
    author = Author(studio, monkeypatch)
    load(author)
    args = batch("海面远景")
    args["items"][0]["copies"] = 2
    author.action(kind="tool", tool="media.plan", arguments=args)
    with author.sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        assert run.status == "needs_plan_approval"
        revision = run.revision
        steps = run.plan["tasks"]
        assert len(steps) == 2 and steps[0]["key"] != steps[1]["key"]
        assert steps[0]["arguments"] == steps[1]["arguments"]
        assert steps[0]["arguments"]["count"] == 1 and "copies" not in steps[0]["arguments"]
        assert not db.scalar(select(GenerationJob.id))
    key = uuid.uuid4()
    for _ in range(2):
        with author.sessions.begin() as db:
            assert len(approve(author, db, key, revision)["tasks"]) == 3
    delivered = []
    monkeypatch.setattr(jobs, "dispatch", lambda db, job: delivered.append(job.id))
    for ticket in [claim(author.sessions, author.run_id) for _ in range(2)]:
        runtime.execute(ticket, author.sessions)
        runtime.execute(ticket, author.sessions)
    with author.sessions() as db:
        rows = list(db.scalars(select(GenerationJob)))
        assert len(rows) == len(set(delivered)) == len(delivered) == 2
        assert all(r.input_snapshot["original_prompt"] == "海面远景" for r in rows)


def test_price_card_describes_the_request_without_exposing_raw_parameters():
    label = "日出 海上灯塔" + "长" * 400
    quote = media_quote.single({
        "provider": "mock", "prompt": label.replace(" ", "  \n  "),
        "provider_params": {"style": "does-not-belong-on-card"},
    }, {"estimated_points": 1.25})
    assert quote["items"][0]["label"] == label[:43] + "…"
    assert "does-not-belong" not in str(quote)


def test_independent_copy_and_payload_limits():
    args = batch("第一镜", "第二镜")
    args["items"][0]["copies"] = 64
    with pytest.raises(ValidationError):
        media_plan.Request(**args)
    args["items"] = [{**args["items"][0], "prompt": "海" * 3000}]
    with pytest.raises(ValidationError):
        media_plan.Request(**args)
