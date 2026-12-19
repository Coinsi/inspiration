"""Chat selections through live interruptions, price review and H3 transport (offline)."""
# ruff: noqa: F811

import uuid
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.adapters.contracts import GenerationResult, Output
from app.adapters.generation.minimax_h3 import MiniMaxH3VideoProvider
from app.core.config import settings
from app.models.conversation import ConversationMessage
from app.models.generation import GenerationJob
from app.models.harness import ProductionEvent, ProductionRun, ProductionTask
from app.modules.conversation import during_run
from app.modules.generation import jobs
from app.modules.harness import kernel, plan_quotes, runtime
from tests.test_agent_authoring import Author
from tests.test_agent_media_plan import batch, load
from tests.test_chat_continuity import CONSENT, follow
from tests.test_chat_media_continuity import drawings, enable_video, message
from tests.test_conversations import message as send
from tests.test_generation_context import compiler, create_run  # noqa: F401
from tests.test_harness_credit_retry import claim
from tests.test_media_workflow import changing_video, studio  # noqa: F401
from tests.test_model_channels import add, setup
from tests.test_run_automation import put


@pytest.mark.parametrize("mode", ["corrected", "restore", "explicit_text", "preserved"])
def test_reference_through_followups_and_approval(studio, monkeypatch, changing_video, mode):
    c, s, ids = studio
    monkeypatch.setattr(settings, "production_harness_enabled", True)
    monkeypatch.setattr(settings, "generation_reference_public_base_url", "https://example.test")
    sent = []

    def capture(provider, method, path, **kwargs):
        assert method == "POST" and path == "/video_generation"
        sent.append(kwargs["json"])
        return {"task_id": "no-network"}

    monkeypatch.setattr(MiniMaxH3VideoProvider, "_request", capture)
    monkeypatch.setattr(
        MiniMaxH3VideoProvider,
        "poll",
        lambda *a: GenerationResult(
            status="succeeded", outputs=[Output(type="video", data=changing_video)]
        ),
    )
    root, channel = setup(c, ids["project"], endpoint="https://api.minimax.cn/v1")
    model = add(
        c,
        root,
        channel,
        name="H3",
        model="MiniMax-H3",
        protocol="minimax_h3_video",
        modality="video",
        max_reference_images=2,
    )
    history, (_, second) = drawings(studio)
    history["messages"] += [
        message(5, "user", "先写方案"),
        message(6, "assistant", "将第二版横图作为首帧和唯一外观参考。", draft_reply=True),
    ]
    author = Author(
        studio, monkeypatch, ordinal=8, history=history, content="帮我生成视频吧,我看看效果"
    )
    main = author.run_id
    coord = author.action(kind="question", message="请提供图片。")
    with s.begin() as db:
        run = db.get(ProductionRun, main)
        assert len(run.context["references"]) == 2
        assert run.status == "needs_attention", run.error
        assert not run.context["current_attachments"]

        url = f"/api/v1/projects/{run.project_id}/conversations/{run.conversation_id}/messages"
    demand = "就用你刚刚生成的第二版横图呀，你到底在干什么"
    sid, mid = follow(author, "interact", demand, 10)
    author.run_id = sid
    # A text-only answer that fails to classify the turn gets one opportunity
    # to route. Neither the user's words nor a synthetic reply grant spending.
    author.action(kind="finish", message="这里有一张横图。")
    assert author.packets[-1]["main_task"]["image_context"] == {"count": 1, "basis": "recent"}
    with s() as db:
        assert db.get(ProductionTask, coord).status == "waiting_input"
    author.action(kind="followup", operation="reply")
    assert author.packets[-1]["decision_feedback"]
    with s() as db:
        assert db.get(ProductionRun, sid).status == "succeeded"
        assert db.get(ConversationMessage, mid).context["production"]["followup_route"] == "reply"
        assert db.get(ProductionTask, coord).state["answer"] == demand
    author.run_id = main
    author.action(kind="question", message="保留水墨风格吗？")
    sid, _ = follow(author, "interact", "保留，按这个方案生成", 12)
    author.run_id = sid
    author.action(kind="followup", operation="reply")
    author.run_id = main
    load(author)
    assert author.packets[-1]["prior_answers"] == [demand]
    assert author.packets[-1]["answer"] == "保留，按这个方案生成"
    request = batch("用水墨山河描绘一位原创人物。")
    entry = request["items"][0]
    entry["provider"] = model["provider_name"]
    entry["provider_params"] = {"duration": 12, "resolution": "768P", "aspect_ratio": "16:9"}

    def plan(reuse=None):
        return author.action(
            kind="tool", tool="media.plan", arguments=request, intent="video", reuse_image_as=reuse
        )

    if mode != "preserved":
        plan()
        with s() as db:
            assert db.get(ProductionTask, coord).status == "queued"
            assert not db.scalar(
                select(GenerationJob.id).where(GenerationJob.request_type == "video")
            )
    role = {
        "preserved": "first_frame",
        "corrected": "reference",
        "restore": "first_frame",
        "explicit_text": None,
    }[mode]
    if mode == "preserved":
        entry["references"] = [{"generation_id": second["id"], "role": role}]
        entry["provider_params"].pop("aspect_ratio")
    parent = plan(role if mode == "corrected" else None)
    packet = author.packets[-1]
    prompt = kernel.prepare_cloud_prompt(packet, [])
    assert [r["input"] for r in prompt.view["chat_media"] if r.get("focus")] == [
        {"generation_id": second["id"]}
    ]
    assert prompt.view["prior_answers"] == [demand]
    if mode != "preserved":
        assert "chat_media" in packet["decision_feedback"]
    with s() as db:
        run = db.get(ProductionRun, main)
        p = db.get(ProductionTask, parent)
        assert run.status == "needs_plan_approval", (
            run.status,
            p.error,
            p.state.get("decision_feedback"),
        )
        estimate = p.state["pending_plan_estimate"]
        revision = run.revision
        assert bool(estimate.get("input_review")) == (mode in {"restore", "explicit_text"})
        assert not db.scalar(select(GenerationJob.id).where(GenerationJob.request_type == "video"))
    result = put(c, author, CONSENT, include_pending=True)
    if mode in {"restore", "explicit_text"}:
        assert result["status"] == "needs_plan_approval"
        assert estimate["input_review"]["restore"]["blob_hash"] == second["blob_hash"]

        def command(action, **extra):
            return send(
                "核对图片",
                production={
                    "action": action,
                    "run_id": str(main),
                    "expected_revision": revision,
                    **extra,
                },
            )

        old = command("approve_plan", budget_points=100)
        assert c.post(url, json=old).status_code == 409
        if mode == "restore":
            choice = command("restore_image", restore_role="first_frame")
            for _ in range(2):
                response = c.post(url, json=choice)
                assert response.status_code == 200, response.text
                projection = response.json()["messages"][-1]["context"]["production"]
                assert projection["status"] == "needs_plan_approval"
                updated = projection["plan_estimate"]
                assert "input_review" not in updated and "inputs" in updated["changes"]
                assert updated["items"][0]["media_inputs"] == [
                    {"kind": "image", "role": "first_frame", "blob_hash": second["blob_hash"]}
                ]
            assert c.post(url, json=old).status_code == 409
            revision = projection["revision"]
        with s() as db:
            assert not db.get(ProductionRun, main).context.get("plan_grants")
            assert not db.scalar(
                select(GenerationJob.id).where(GenerationJob.request_type == "video")
            )
        confirm = command(
            "approve_plan", budget_points=100, accept_input_change=mode == "explicit_text"
        )
        for _ in range(2):
            approved = c.post(url, json=confirm)
            assert approved.status_code == 200, approved.text
    else:
        with s() as db:
            assert db.scalar(
                select(ProductionEvent.id).filter_by(run_id=main, kind="plan.auto_approved")
            )
    n = int(role is not None)
    dispatch = []
    monkeypatch.setattr(jobs, "dispatch", lambda db, job: dispatch.append(job.id))
    ticket = claim(s, main)
    runtime.execute(ticket, s)
    with s() as db:
        child = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert len(child.specification["arguments"]["references"]) == n
        video = db.scalar(select(GenerationJob).filter_by(request_type="video"))
        assert video, (child.status, child.error)
        assert dispatch == [video.id]
        snap = video.input_snapshot
        assert len(snap["reference_sources"]) == len(snap["references"]) == n
        assert child.specification["contract"]["preflight"]["approval"] == plan_quotes.pins(
            video.provider, snap
        )
        if n:
            assert snap["references"][0]["blob_hash"] == second["blob_hash"]
        jobs.execute(db, video.id)
        db.expire_all()
        assert len(sent) == 1, (video.status, video.error)
        parts = [(p["type"], p.get("role")) for p in sent[0]["content"]]
        assert len(parts) == n + 1
        assert parts[0] == ("text", None)
        if n:
            assert parts[1] == (
                "image_url",
                "first_frame" if role == "first_frame" else "reference_image",
            )

        receipt = during_run.snapshot(db, db.get(ProductionRun, main))
        expected = {} if not role else {"first_frame" if role == "first_frame" else "image": 1}
        assert receipt["job_inputs"][0]["references"] == expected
        assert not receipt.get("plan_inputs")
        assert len(db.get(ProductionRun, main).context["plan_grants"]) == 1


@pytest.mark.parametrize("choice", [True, False, None])
def test_direct_video_distinguishes_deliberate_text_from_a_missing_choice(
    studio, compiler, monkeypatch, choice
):
    from app.modules.harness import schemas, service

    _, sessions, ids = studio
    calls, response = compiler
    enable_video(monkeypatch)
    history, (_, second) = drawings(studio)
    response["reuse_focused_image"] = choice
    rid, _, ticket = create_run(
        sessions,
        ids,
        history["messages"],
        content="按刚才的要求生成视频",
        request_type="video",
    )
    runtime.execute(ticket, sessions)
    assert calls[0]["packet"]["image_context"]["keys"] == ["generation:" + second["id"]]
    if choice is None:
        with sessions.begin() as db:
            run = db.get(ProductionRun, rid)
            (task,) = service.tasks(db, run)
            assert task.status == "waiting_input", task.error
            assert not db.scalar(select(GenerationJob.id).filter_by(request_type="video"))
        author = SimpleNamespace(sessions=sessions, ids=ids, run_id=rid)
        for ordinal, op in [(4, "append"), (6, "reply")]:
            side_id, _ = follow(author, "interact", "沿用最后那张", ordinal)
            assert side_id != rid
            with sessions() as db:
                side = db.get(ProductionRun, side_id)
                assert side.context["can_route"] and side.context["main_snapshot"]["reply_only"]
            decision = schemas.FollowupAction(kind="followup", operation=op)
            with monkeypatch.context() as scoped:
                scoped.setattr(
                    kernel, "decide_with_usage", lambda *a, act=decision, **kw: (act, {})
                )
                runtime.execute(claim(sessions, side_id), sessions)
            with sessions() as db:
                (task,) = service.tasks(db, db.get(ProductionRun, rid))
                assert task.status == ("queued" if op == "reply" else "waiting_input")
                assert not db.scalar(select(GenerationJob.id).filter_by(request_type="video"))
        response["reuse_focused_image"] = True
        runtime.execute(claim(sessions, rid), sessions)
        assert calls[-1]["packet"]["answer"] == "沿用最后那张"
    with sessions() as db:
        (task,) = service.tasks(db, db.get(ProductionRun, rid))
        assert task.status == "waiting_job", task.error
        (job,) = db.scalars(select(GenerationJob).filter_by(request_type="video"))
        expected = [] if choice is False else [second["blob_hash"]]
        assert [ref["blob_hash"] for ref in job.input_snapshot["references"]] == expected


def test_focus_never_resolves_a_guess_or_a_replaced_photo():
    from app.modules.harness import chat_inputs, schemas

    row = {"id": str(uuid.uuid4()), "type": "image", "blob_hash": "c" * 64}
    run = SimpleNamespace(
        context={
            "history": [message(1, "assistant", "横图", media_outputs=[row])],
            "references": [
                {"kind": "generation", "id": row["id"], "expected_blob_hash": row["blob_hash"]}
            ],
        }
    )
    task = SimpleNamespace(key="coordinator", parent_id=None)
    attempt = SimpleNamespace(operation={"chat_images": {row["id"]: row["blob_hash"]}})
    action = schemas.ToolAction(
        kind="tool", tool="media.plan", arguments=batch("渡口起雾"), reuse_image_as="reference"
    )
    assert chat_inputs.bind_one(run, task, attempt, action).arguments["items"][0]["references"]
    assert not action.arguments["items"][0].get("references")
    run.context["history"][0]["media_outputs"].append({**row, "id": str(uuid.uuid4())})
    assert not chat_inputs.bind_one(run, task, attempt, action)
    run.context["history"][0]["media_outputs"].pop()
    attempt.operation["chat_images"][row["id"]] = "b" * 64
    assert not chat_inputs.bind_one(run, task, attempt, action)
    attempt.operation["chat_images"][row["id"]] = row["blob_hash"]
    run.context["references"][0]["region"] = {"x": 0, "y": 0, "width": 50, "height": 50}
    assert not chat_inputs.bind_one(run, task, attempt, action)


def test_followup_selection_survives_text_and_history_compaction():
    from app.modules.conversation.inputs import merge_run_inputs
    from app.modules.harness import chat_inputs, chat_media

    def new_pin():
        return {
            "kind": "generation",
            "id": str(uuid.uuid4()),
            "expected_blob_hash": "b" * 64,
            "required": True,
        }

    old, selected, historical = new_pin(), new_pin(), new_pin()
    run = SimpleNamespace(
        conversation_id=uuid.uuid4(),
        context={
            "references": [selected, historical, old],
            "conversation_request": {},
            "current_attachments": [
                {
                    "kind": "image",
                    "source_type": "generation",
                    "id": selected["id"],
                    "blob_hash": selected["expected_blob_hash"],
                }
            ],
        },
    )
    task = SimpleNamespace(
        parent_id=None,
        kind="agent",
        key="coordinator",
        specification={"references": [old], "contract": {"references": [old]}},
    )
    chat_inputs.remember(run)
    for _ in range(3):
        merge_run_inputs(None, None, run, {})
    pins, allow = chat_media.planning_inputs(run, task)
    assert allow and pins == [selected, old]
    bundle = {"references": [{"reference": pin, "media_type": "image"} for pin in pins]}
    allowed = chat_media.bindings(run, bundle)
    chat_inputs.annotate(run, allowed)
    assert chat_media.image_pins({"chat_media": allowed, "context": bundle}) == {
        selected["id"]: selected["expected_blob_hash"]
    }
    assert allowed[0]["focus"] == "selection"
    run.context["references"][0]["required"] = False
    assert chat_media.planning_inputs(run, task) == ([old], True)


def test_legacy_receipts_are_scoped_and_batched(studio):
    from app.modules.conversation.production_view import legacy_video_inputs
    from tests.test_production_scaling import queries

    _, sessions, ids = studio
    owner = SimpleNamespace(project_id=ids["project"], created_by=ids["user"])
    with sessions.begin() as db:

        def job(**overrides):
            values = dict(
                project_id=ids["project"],
                created_by=ids["user"],
                target_type="creation",
                target_id=uuid.uuid4(),
                provider="mock",
                request_type="video",
                status="succeeded",
                input_snapshot={"references": []},
            )
            item = GenerationJob(**{**values, **overrides})
            db.add(item)
            return item

        visible = [job() for _ in range(24)]
        frame = job(input_snapshot={"references": [{"kind": "image", "role": "first_frame"}]})
        private = [
            job(project_id=ids["other"]),
            job(created_by=uuid.uuid4()),
            job(input_snapshot={}),
            job(request_type="image"),
            job(status="pending"),
        ]
        db.flush()
        rows = [{"type": "video", "job_id": str(item.id)} for item in [*visible, *private]]
        direct = {"type": "video"}
        messages = [
            SimpleNamespace(
                role="assistant", execution_kind="production", context={"outputs": rows}
            ),
            SimpleNamespace(
                role="assistant",
                execution_kind="generation",
                execution_id=frame.id,
                context={"outputs": [direct]},
            ),
        ]
        with queries(db) as statements:
            legacy_video_inputs(db, owner, messages)
        assert len(statements) == 1
        assert all(row["input_counts"] == {} for row in rows[: len(visible)])
        assert all("input_counts" not in row for row in rows[len(visible) :])
        assert direct["input_counts"] == {"first_frame": 1}
        del rows[len(visible) :]
        with queries(db) as statements:
            legacy_video_inputs(db, owner, messages)
        assert statements == []
