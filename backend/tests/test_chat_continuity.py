"""Chat acceptance: restart workers between turns, use real DB and mock providers only."""
# ruff: noqa: F811

import uuid

import pytest
from sqlalchemy import select

from app.adapters import public_web
from app.core.errors import CapabilityUnsupported, Conflict
from app.models.conversation import Conversation, ConversationMessage
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.modules.harness import kernel, service, turn_intent, web_tools
from tests.test_agent_authoring import Author
from tests.test_agent_media_plan import batch, load
from tests.test_harness_conversation import start
from tests.test_media_workflow import studio  # noqa: F401


def follow(author, action, text, ordinal=4):
    with author.sessions.begin() as db:
        run = db.get(ProductionRun, author.run_id)
        chat = db.get(Conversation, run.conversation_id)
        msg, side, _ = start(
            db,
            author.ids,
            chat,
            content=text,
            ordinal=ordinal,
            production={"run_id": run.id, "expected_revision": run.revision, "action": action},
        )
        return side.id, msg.id


def test_progress_does_not_consume_a_pending_question(studio, monkeypatch):
    author = Author(studio, monkeypatch)
    task_id = author.action(kind="question", message="选蓝色还是红色？")
    with author.sessions() as db:
        before = db.get(ProductionRun, author.run_id)
        assert db.get(ProductionTask, task_id).status == "waiting_input"
    same, msg = follow(author, "respond", "现在跑得怎么样了？")
    with author.sessions() as db:
        after = db.get(ProductionRun, same)
        assert same == before.id and (before.revision, before.event_sequence) == (
            after.revision,
            after.event_sequence,
        )
        assert db.get(ProductionTask, task_id).status == "waiting_input"
        result = db.get(ConversationMessage, msg)
        assert (
            result.status == "completed" and "蓝色" in result.content and "积分" in result.content
        )


def test_query_preserves_actual_settings_and_cannot_steer(studio, monkeypatch):
    author = Author(studio, monkeypatch, agent_options={"use_memory": False, "allow_web": True})
    waiting = author.action(kind="question", message="哪个角度？")
    main = author.run_id
    side, _ = follow(author, "ask", "俯视和仰视各有什么优点？")
    with author.sessions() as db:
        followup = db.get(ProductionRun, side)
        assert followup.context.get("allow_web") and not followup.context.get("use_memory")
        assert not followup.context.get("can_route")
        assert followup.policy["effects"] == ["read"]
    author.run_id = side
    author.action(kind="followup", operation="reply")
    with author.sessions() as db:
        assert db.get(ProductionTask, waiting).status == "waiting_input"
        assert db.get(ProductionRun, main).status == "needs_attention"


@pytest.mark.parametrize("options", [{"auto_memory": True}, {"use_history": False}])
def test_followup_echoes_the_live_settings_without_changing_the_run(studio, monkeypatch, options):
    from app.modules.conversation import service as chats
    from app.modules.conversation.schemas import AgentOptions

    author = Author(studio, monkeypatch, agent_options=options)
    with author.sessions.begin() as db:
        main = db.get(ProductionRun, author.run_id)
        chat = db.get(Conversation, main.conversation_id)
        view = chats.conversation_detail(db, chat)["messages"][-1]["context"]["production"]
        # Match the running composer: it echoes all locked fields from the
        # lightweight DB projection, not the user's current account defaults.
        echo = {key: view[key] for key in AgentOptions.model_fields}
        assert AgentOptions(**echo) == AgentOptions(**options)
        guidance = {
            "run_id": main.id, "expected_revision": view["revision"],
            "expected_event_sequence": view["event_sequence"], "action": "interact",
            "start_if_completed": True,
        }
        before = main.status, main.revision, main.event_sequence
        with pytest.raises(Conflict):
            start(db, author.ids, chat, ordinal=4, content="现在好了吗",
                  agent_options={**echo, "allow_sandbox": True}, production=guidance)
        _, side, _ = start(db, author.ids, chat, ordinal=4, content="现在好了吗",
                           agent_options=echo, production=guidance)
        assert side.context["side_for"] == str(main.id)
        assert side.policy["effects"] == ["read"]
        assert not side.context["auto_memory"]
        assert side.context["use_history"] == echo["use_history"]
        assert (main.status, main.revision, main.event_sequence) == before


def test_live_producer_survives_more_than_one_page_of_followups(studio, monkeypatch):
    import json

    from fastapi.security import HTTPAuthorizationCredentials

    from app.modules.conversation import live
    from app.modules.conversation import service as chats

    client, sessions, _ = studio
    monkeypatch.setattr(live, "SessionLocal", sessions)
    monkeypatch.setattr(chats, "PAGE_SIZE", 2)
    author = Author(studio, monkeypatch, automation=CONSENT)
    author.action(kind="question", message="哪个角度？")
    for n in (4, 6, 8):
        follow(author, "progress", "进度", n)
    with sessions() as db:
        main = db.get(ProductionRun, author.run_id)
        cid, pid = main.conversation_id, main.project_id
        chat = db.get(Conversation, cid)
        detail = chats.conversation_detail(db, chat)
        assert detail["live_anchor"] == author.message_id
        assert [m["ordinal"] for m in detail["messages"]] == [2, 6, 8]
        assert str(CONSENT["budget_points"]) in detail["messages"][-1]["content"]
        older = chats.conversation_detail(db, chat, before=6)
        assert [m["ordinal"] for m in older["messages"]] == [2, 4]
    credentials = HTTPAuthorizationCredentials(
        scheme="Bearer", credentials=client.headers["Authorization"].split(" ", 1)[1]
    )
    state = live.StreamState(updates=True)
    first = json.loads(live.snapshot(credentials, pid, cid, state))
    assert first["live_anchor"] == str(author.message_id)
    live.snapshot(credentials, pid, cid, state)
    assert live.snapshot(credentials, pid, cid, state) is None
    with sessions.begin() as db:
        db.get(ConversationMessage, author.message_id).progress = [{"step": "new"}]
    delta = json.loads(live.snapshot(credentials, pid, cid, state))
    assert [m["id"] for m in delta["messages"]] == [str(author.message_id)]
    # A terminal update must still be discoverable after a reconnect. A failed
    # check can leave a perfectly readable output on the original message.
    with sessions.begin() as db:
        main = db.get(ProductionRun, author.run_id)
        main.status = "failed"
        reply = db.get(ConversationMessage, author.message_id)
        reply.status = "failed"
        reply.context = {**reply.context, "production": {
            **reply.context["production"], "status": "failed",
        }, "outputs": [{"type": "video", "id": "retained"}]}
    reloaded = json.loads(live.snapshot(credentials, pid, cid, live.StreamState(updates=True)))
    assert reloaded["live_anchor"] == str(author.message_id)
    assert [m["ordinal"] for m in reloaded["messages"]] == [2, 6, 8]
    assert reloaded["messages"][0]["context"]["outputs"][0]["id"] == "retained"


def test_next_turn_sees_retained_video_instead_of_trusting_old_progress(studio, monkeypatch):
    from app.core.config import settings
    from app.modules.conversation import service as chats
    from app.modules.conversation.schemas import Send
    from tests.test_harness_context import context

    monkeypatch.setattr(settings, "production_harness_enabled", True)
    monkeypatch.setattr(chats, "PAGE_SIZE", 2)
    author = Author(studio, monkeypatch)
    author.action(kind="question", message="确认方案吗？")
    for n in (4, 6):
        follow(author, "progress", "现在进度呢", n)
    with author.sessions.begin() as db:
        main = db.get(ProductionRun, author.run_id)
        job = GenerationJob(
            project_id=main.project_id, created_by=main.created_by, target_type="creation",
            target_id=uuid.uuid4(), provider="mock", request_type="video", actual_cost=10,
            status="succeeded",
        )
        db.add(job)
        db.flush()
        main.status = "failed"
        original = db.get(ConversationMessage, author.message_id)
        original.status = "failed"
        original.progress = [{"status": "failed", "error": {"code": "TECHNICAL_VALIDATION_FAILED"}}]
        original.context = {
            **original.context,
            "production": {**original.context["production"], "status": "failed"},
            "outputs": [{"type": "video", "duration_ms": 12250, "job_id": str(job.id),
                         "id": str(uuid.uuid4()), "blob_hash": "private"}],
        }
        db.flush()
        result = chats.send(db, context(db, author.ids), main.conversation_id, Send(
            mode="test", content="现在好了吗", request_key=uuid.uuid4(),
        ))
        author.run_id = uuid.UUID(result["messages"][-1]["context"]["production"]["run_id"])
        assert main.status == "failed" and author.run_id != main.id
    author.action(kind="finish", message="已有一条视频。")
    prompt = kernel.prepare_cloud_prompt(author.packets[-1])
    item = prompt.view["context"]["history"][-1]
    assert item["task_update"] == {
        "status": "failed", "available": {"video": 1}, "duration_ms": 12250,
        "failed_check": True, "generation_points": "10",
    }
    assert "task_update" in prompt.system
    assert "private" not in str(item) and item["trust"] == "quoted_history"
    with author.sessions() as db:
        assert len(db.scalars(select(GenerationJob)).all()) == 1


@pytest.mark.parametrize("strategy", ["smart", "continuous"])
def test_second_batch_can_run_only_within_first_grant(studio, monkeypatch, strategy):
    from tests.test_agent_plan_quotes import approve

    author = Author(studio, monkeypatch, automation={**CONSENT, "mode": strategy})
    load(author)
    for index, prompt in enumerate(["从港口出发", "行到水面", "驶入大海"]):
        parent = author.action(kind="tool", tool="media.plan", arguments=batch(prompt))
        with author.sessions.begin() as db:
            run = db.get(ProductionRun, author.run_id)
            task = db.get(ProductionTask, parent)
            if not index and strategy == "smart":
                assert run.status == "needs_plan_approval"
                approve(author, db, uuid.uuid4(), run.revision, budget=500)
            if index == 2:
                assert run.status == "needs_plan_approval"
                assert run.context["automation"]["used"] == 2
                break
            assert task.status == "waiting_children", (
                task.status,
                task.error,
                task.state.get("decision_feedback"),
            )
            assert run.context["automation"]["used"] == index + 1
            assert len(task.state["approved_media_plans"]) == index + 1
            # Simulate delivery of the previous child, then let the actual scheduler
            # reconcile the parent and the model propose the next batch.
            for child in service.tasks(db, run):
                if child.parent_id == task.id and child.status == "queued":
                    child.status = "succeeded"
                    child.result = {"message": "完成"}
            assert not db.scalar(select(GenerationJob.id))


@pytest.mark.parametrize("operation", ["question", "reply", "append"])
def test_semantic_followup_and_append(studio, monkeypatch, operation):
    author = Author(studio, monkeypatch)
    root = author.action(kind="question", message="选择哪种天气？")
    text = {
        "question": "要是换成下午会怎样？",
        "reply": "改成下午晴天",
        "append": "做完再给我海报文案",
    }[operation]
    main_id = author.run_id
    side_id, _ = follow(author, "interact", text)
    assert side_id != main_id
    author.run_id = side_id
    if operation == "question":
        author.action(kind="finish", message="可能需要重设光线。")
    else:
        author.action(kind="followup", operation=operation)
    assert author.packets[-1]["main_task"]["pending"][0]["question"] == "选择哪种天气？"
    with author.sessions() as db:
        side = db.get(ProductionRun, side_id)
        assert side.status == "succeeded", [
            (r.status, r.error, r.state.get("decision_feedback")) for r in service.tasks(db, side)
        ]
        prior = db.get(ProductionTask, root)
        assert prior.status == ("queued" if operation == "reply" else "waiting_input")
        rows = service.tasks(db, db.get(ProductionRun, main_id))
        assert len(rows) == (2 if operation == "append" else 1)
        if operation == "append":
            assert rows[-1].goal == text and rows[-1].dependencies == [str(root)]


CONSENT = {"mode": "continuous", "media": ["video"], "budget_points": 500, "max_outputs": 2}


@pytest.mark.parametrize("setting", ["normal", "smart", "limited", "kind", "revoke", "price"])
def test_cap_auto_confirm_and_revocation(studio, monkeypatch, setting):
    consent = {
        **CONSENT,
        **{
            "smart": {"mode": "smart"},
            "limited": {"max_outputs": 1},
            "kind": {"media": ["image"]},
        }.get(setting, {}),
    }
    author = Author(studio, monkeypatch, automation=consent)
    load(author)
    if setting == "price":
        from app.modules.harness import plan_quotes

        monkeypatch.setattr(plan_quotes, "recheck", lambda *a: None)
    if setting == "revoke":
        follow(author, "revoke_automation", "本轮后续改为逐次确认")
    parent = author.action(kind="tool", tool="media.plan", arguments=batch("渡轮抵达", "渡轮离港"))
    with author.sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        root = db.get(ProductionTask, parent)
        assert not db.scalar(select(GenerationJob.id))
        if setting == "normal":
            assert run.status in {"queued", "running"}, (
                root.error,
                root.state.get("decision_feedback"),
                run.context.get("automation_revoked"),
            )
            assert root.status == "waiting_children" and run.policy["budget_points"] == 500
            assert run.context["automation"]["used"] == 2
            assert len(service.tasks(db, run)) == 3
        else:
            assert run.status == "needs_plan_approval", root.error
            assert not run.policy["budget_points"]
            assert not run.context.get("plan_grants")


def test_web_read_sources_and_cached_find_survive_restarts(studio, monkeypatch):
    author = Author(studio, monkeypatch, agent_options={"allow_web": True})
    url = "https://www.python.org/"
    calls = []

    def read(link):
        calls.append(link)
        return {"url": link, "title": "A source", "text": "Hello 中文", "truncated": False}

    monkeypatch.setattr(public_web, "read", read)
    monkeypatch.setattr(public_web, "search", lambda *a: ("test", [{"url": url, "title": "site"}]))
    author.action(
        kind="tool",
        goals=[{"outcome": "核实", "proof": "source"}],
        search={"web": 1},
        tool="capabilities.discover",
        arguments={"names": ["web.search", "web.read", "web.find"]},
    )
    for tool, args in (
        ("web.search", {"query": "Python", "read_top": 0}),
        ("web.read", {"url": url}),
        ("web.find", {"text": "中文"}),
    ):
        task_id = author.action(kind="tool", tool=tool, arguments=args)
        with author.sessions() as db:
            task = db.get(ProductionTask, task_id)
            assert task.state.get("web_sources"), (
                task.status,
                task.error,
                task.state.get("steps", [])[-1:],
                task.state.get("decision_feedback"),
            )
    author.action(kind="finish", message="已核实 [资料](https://www.python.org/)")
    prompt = kernel.prepare_cloud_prompt(author.packets[0])
    assert prompt.view["allow_web"] and web_tools.INSTRUCTIONS in prompt.system
    with author.sessions() as db:
        assert db.get(ProductionRun, author.run_id).status == "succeeded"
        assert calls == [url]
        prod = db.get(ConversationMessage, author.message_id).context["production"]
        assert prod["web_sources"][0]["read"] and prod["web_sources"][0]["url"] == url


@pytest.mark.parametrize("enabled,provider", [(False, True), (True, True), (True, False)])
def test_empty_web_result_withholds_unsupported_draft(studio, monkeypatch, enabled, provider):
    monkeypatch.setattr(public_web.settings, "web_research_enabled", provider)
    author = Author(studio, monkeypatch, agent_options={"allow_web": enabled})
    goals = [{"outcome": "查证", "proof": "source"}]
    if enabled and provider:
        monkeypatch.setattr(public_web, "search", lambda *a: ("test", []))
        author.action(
            kind="tool",
            tool="capabilities.discover",
            goals=goals,
            search={"web": 1},
            arguments={"names": ["web.search"]},
        )
        author.action(kind="tool", tool="web.search", arguments={"query": "example"})
    task_id = author.action(
        kind="finish", message="invented fact", goals=goals, basis="insufficient"
    )
    prompt = kernel.prepare_cloud_prompt(author.packets[0])
    assert bool(prompt.view.get("allow_web")) == (enabled and provider)
    assert (web_tools.INSTRUCTIONS in prompt.system) == (enabled and provider)
    with author.sessions() as db:
        task = db.get(ProductionTask, task_id)
        assert task.status == "succeeded", (task.error, task.state.get("decision_feedback"))
        assert task.result["message"] and "invented" not in task.result["message"]
        assert not task.state.get("web_sources") and not db.scalar(select(GenerationJob.id))


def test_wrong_first_finish_cannot_shed_a_multi_goal_contract(studio, monkeypatch):
    author = Author(studio, monkeypatch)
    task_id = author.action(
        kind="finish",
        message="done",
        goals=[
            {"outcome": "海报", "proof": "image", "count": 2},
            {"outcome": "短片", "proof": "video"},
        ],
    )
    author.action(kind="finish", message="just text")
    with author.sessions() as db:
        task = db.get(ProductionTask, task_id)
        assert task.status != "succeeded"
        assert task.state["goals"][0]["count"] == 2
        assert task.state["goals"][1]["proof"] == "video"
        assert not db.scalar(select(GenerationJob.id))


def test_research_quote_and_create_can_be_combined_without_granting_spend(studio, monkeypatch):
    author = Author(studio, monkeypatch, agent_options={"allow_web": True})
    monkeypatch.setattr(
        public_web,
        "search",
        lambda *a: ("test", [{"url": "https://www.python.org/", "title": "example"}]),
    )
    monkeypatch.setattr(
        public_web, "read",
        lambda url: {"url": url, "title": "example", "text": "Ferry timetable", "truncated": False},
    )
    task_id = author.action(
        kind="tool",
        tool="capabilities.discover",
        search={"web": 1},
        goals=[
            {"outcome": "查资料", "proof": "source"},
            {"outcome": "先报价", "proof": "quote"},
            {"outcome": "再制作", "proof": "video"},
        ],
        arguments={"names": ["web.search", "media.models", "media.quote", "media.plan"]},
    )
    author.action(kind="tool", tool="web.search", arguments={"query": "ferry"})
    author.action(kind="tool", tool="media.models", arguments={"modality": "video"})
    plan = batch("渡轮")
    author.action(kind="tool", tool="media.quote", arguments={"items": plan["items"]})
    author.action(kind="tool", tool="media.plan", arguments=plan)
    with author.sessions() as db:
        task = db.get(ProductionTask, task_id)
        run = db.get(ProductionRun, author.run_id)
        assert task.status == "waiting_plan", (task.error, task.state.get("decision_feedback"))
        assert task.state["media_quote"] and task.state["web_sources"]
        assert not run.context.get("quote_only") and not run.context.get("plan_grants")
        assert not db.scalar(select(GenerationJob.id))


def test_mixed_output_proofs_ignore_deferred():
    state = {
        "goals": [
            {"proof": "video", "count": 1},
            {"proof": "image", "count": 2},
            {"proof": "audio", "count": 1, "deferred": True},
        ]
    }
    outputs = [{"kind": kind} for kind in ["video", "image", "image"]]
    assert turn_intent.missing_proof(state, outputs[:-1]) == "harness.mediaProofRequired"
    assert not turn_intent.missing_proof(state, outputs)


@pytest.mark.parametrize(
    "raw",
    [
        "http://example.org/",
        "https://127.0.0.1/",
        "https://a.local/",
        "https://example.org/?token=secret",
        "https://example.org/?access_token=secret",
        "https://example.org/?api_key%253Dsecret",
        "https://example.org/?X-Goog-Signature=abcdef",
        "https://a@b.com",
        "https://[::1]/",
    ],
)
def test_disallow_local_or_sensitive_urls(raw):
    with pytest.raises(ValueError):
        public_web.public_url(raw)


def test_search_outage_only_uses_fallback_for_bundled_service(monkeypatch):
    def offline(*a):
        raise OSError

    def alternative(query, images, limit):
        assert query == "ferry"
        return [{"url": "https://en.wikipedia.org/wiki/Ferry", "title": "Ferry"}]

    monkeypatch.setattr(public_web.settings, "web_brave_api_key", "")
    monkeypatch.setattr(public_web, "_json", offline)
    monkeypatch.setattr(public_web, "_wiki", alternative)
    monkeypatch.setattr(public_web.settings, "web_search_endpoint", "http://search:8080/search")
    provider, hits = public_web.search("ferry", False, 1)
    assert provider == "Wikimedia" and hits[0]["title"] == "Ferry"
    with pytest.raises(CapabilityUnsupported):
        public_web.search("api_key=private", False, 1)
    monkeypatch.setattr(public_web.settings, "web_search_endpoint", "https://search.example.org")
    with pytest.raises(CapabilityUnsupported):
        public_web.search("ferry", False, 1)


def test_image_results_prefer_secure_source_links():
    results = public_web._results(
        [
            {"url": "http://localhost/internal", "img_src": "https://photos.example.com/v.jpg"},
            {"url": "http://example.com/?api_key=abc", "img_src": "https://example.com/p"},
            {"url": "http://example.com/reference", "img_src": "https://photos.example.com/p.jpg"},
        ],
        5,
        True,
    )
    assert [r["url"] for r in results] == ["https://example.com/reference"]


def test_reject_mixed_private_dns(monkeypatch):
    import socket

    monkeypatch.setattr(
        socket,
        "getaddrinfo",
        lambda *a, **kw: [
            (None, None, None, None, ("8.8.8.8", 443)),
            (None, None, None, None, ("10.0.1.2", 443)),
        ],
    )
    with pytest.raises(CapabilityUnsupported):
        public_web.read("https://www.python.org/")
