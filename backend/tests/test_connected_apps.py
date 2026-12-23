"""Conversation ownership, authorization and worker handoff with no external accounts."""

# ruff: noqa: F811
import asyncio
import io
import os
import uuid
from datetime import timedelta
from urllib.parse import parse_qs, urlsplit

import pytest
from PIL import Image
from sqlalchemy import select

from app.core.config import settings
from app.models.cloud_drive import DriveGrant, DriveIntegration
from app.models.conversation import ConversationMessage
from app.models.harness import ProductionEvent, ProductionRun, ProductionTask
from app.modules.cloud_drive import files, grants, mcp_client, providers
from app.modules.conversation import service as conversations
from app.modules.conversation.schemas import Send
from app.modules.harness import kernel, schemas, service
from tests.test_agent_authoring import Author
from tests.test_cloud_drives import (
    BASE,
    REFRESH,
    SECRET,
    TEXT,
    _connect,
    _finish,
    enabled,  # noqa: F401
)
from tests.test_harness_context import context
from tests.test_harness_conversation import conversation
from tests.test_media_workflow import studio  # noqa: F401

pytestmark = pytest.mark.usefixtures("enabled")


def chat(enabled, monkeypatch, *, provider="google", create=True, query="剧本", discover=True):
    client, sessions, ids = enabled
    if create:
        _connect(client, monkeypatch, provider)
        response = client.put(f"{BASE}/{provider}/assistant", json={"assistant": True})
        assert response.status_code == 204, response.text
    with sessions.begin() as db:
        ctx = context(db, ids)
        thread = conversation(db, ids)
        conversations.send(
            db,
            ctx,
            thread.id,
            Send(
                content=f"去{provider}里找最新的{query}，帮我分析",
                mode="test",
                request_key=uuid.uuid4(),
            ),
        )
        msg = db.scalar(
            select(ConversationMessage).where(
                ConversationMessage.conversation_id == thread.id,
                ConversationMessage.role == "assistant",
            )
        )
        author = Author.__new__(Author)
        author.sessions, author.run_id, author.packets, author.monkeypatch = (
            sessions,
            msg.execution_id,
            [],
            monkeypatch,
        )
        author.message_id = msg.id
    if not discover:
        return author
    author.action(
        kind="tool",
        tool="capabilities.discover",
        arguments={"names": ["cloud.search", "cloud.open"]},
    )
    view = kernel.prepare_cloud_prompt(author.packets[0]).view
    assert view["connected_apps"][provider] == ("ready" if create else "connect")
    assert SECRET not in str(view)
    return author


def step(author, name, **args):
    tid = author.action(kind="tool", tool="cloud." + name, arguments=args)
    with author.sessions() as db:
        task = db.get(ProductionTask, tid)
        assert task.status == "queued", (
            task.status,
            task.error,
            task.state.get("decision_feedback"),
        )
        receipt = task.state["steps"][-1]["receipt"]
        assert receipt["tool"] == "cloud." + name and receipt["status"] == "succeeded", receipt
        return receipt["data"]


def waiting(author, provider="google"):
    tid = author.action(
        kind="tool", tool="cloud.search", arguments={"provider": provider, "query": "剧本"}
    )
    with author.sessions() as db:
        task = db.get(ProductionTask, tid)
        assert task.status == "waiting_input", (task.status, task.error, task.state)
        msg = db.get(ConversationMessage, author.message_id)
        run = msg.context["production"]
        assert run["status"] == "needs_attention"
        (question,) = run["questions"]
        assert question["connection"]["provider"] == provider
        assert question["connection"]["query"] == "剧本"
        assert not service.claim(db, author.run_id)
        return dict(
            run_id=str(author.run_id),
            task_id=str(tid),
            request_id=question["connection"]["request_id"],
        )


def link(client, target, provider="google"):
    resp = client.post(
        f"{BASE}/{provider}/authorize", json={"continuation": target, "assistant": True}
    )
    assert resp.status_code == 200, resp.text
    state = parse_qs(urlsplit(resp.json()["url"]).query)["state"][0]
    return state, resp.cookies.get("__Host-inspiration-drive-" + provider)


def fake_drive(monkeypatch, *, image=False):
    calls = []

    def api(method, url, **kw):
        assert kw["headers"]["Authorization"] == "Bearer " + SECRET
        calls.append(kw["params"]["q"])
        return {
            "files": [
                {
                    "id": "never_emit_remote_id",
                    "name": "人物.png" if image else "剧本.txt",
                    "modifiedTime": "2026-11-18T12:00:00Z",
                }
            ]
        }

    def transfer(provider, token, entry, dest):
        calls.append(entry["name"])
        assert token == SECRET
        if image:
            buf = io.BytesIO()
            Image.new("RGB", (124, 140), "#112233").save(buf, "PNG")
            dest.write(buf.getvalue())
        else:
            dest.write(TEXT.encode())

    monkeypatch.setattr(providers, "api", api)
    monkeypatch.setattr(files, "transfer", transfer)
    monkeypatch.setattr(
        providers,
        "exchange",
        lambda *a, **kw: (
            {"access": SECRET, "refresh": REFRESH},
            3600,
        ),
    )
    return calls


def test_first_use_authorizes_and_replays_only_one_search(enabled, monkeypatch):
    client, sessions, ids = enabled
    calls = fake_drive(monkeypatch)
    author = chat(enabled, monkeypatch, create=False)
    target = waiting(author)
    assert not calls
    assert client.post(BASE + "/google/authorize", json={"continuation": target}).status_code == 403
    assert client.put(BASE + "/google/assistant", json={}).status_code == 422
    assert (
        client.post(
            BASE + "/baidu/authorize", json={"continuation": target, "assistant": True}
        ).status_code
        == 409
    )
    state, browser = link(client, target)
    response = _finish(client, state, browser)
    assert "workbench?view=chat" in response.text and SECRET not in response.text
    assert 'postMessage("failed")' in _finish(client, state, browser).text
    with sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        assert run.status in ("queued", "running")
        assert (
            len(
                list(
                    db.scalars(
                        select(ProductionEvent).where(
                            ProductionEvent.run_id == run.id,
                            ProductionEvent.kind == "user.app_connected",
                        )
                    )
                )
            )
            == 1
        )
        assert db.get(DriveGrant, (ids["user"], "google")).assistant_epoch
        assert not db.get(ConversationMessage, author.message_id).context["production"]["questions"]
    before = len(author.packets)
    data = step(author, "search")  # stored action, no second model call
    assert before == len(author.packets)
    assert len(calls) == 1 and "剧本" in calls[0]
    (result,) = data["items"]
    assert "never_emit_remote_id" not in str(data) and result["modified_at"]
    doc = step(author, "open", ref=result["ref"], query="灯塔")
    assert "灯塔之下" in str(doc["matches"]) and len(calls) == 2
    action = author.action(kind="finish", message="从云端的剧本查到了灯塔。")
    with sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        row = db.get(ProductionTask, action)
        assert run.status == "succeeded", (
            row.status,
            row.error,
            row.state.get("decision_feedback"),
            row.state.keys(),
            row.result.keys(),
            len(author.packets),
        )
        assert not run.context["allow_web"] and not run.context["allow_sandbox"]
        assert "drive_handles" not in str(service.out(db, run))
        projection = db.get(ConversationMessage, author.message_id).context["production"]
        assert projection["document_reads"][0]["read_chars"] > 0
        assert projection["connected_sources"][0]["name"] == "剧本.txt"
        assert not any(
            s in str(author.packets)
            for s in (
                "drive_handles",
                SECRET,
                REFRESH,
                "never_emit_remote_id",
            )
        )


def test_already_connected_media_is_pinned(enabled, monkeypatch):
    author = chat(enabled, monkeypatch, query="人物")
    calls = fake_drive(monkeypatch, image=True)
    (row,) = step(author, "search", provider="google", query="人物")["items"]
    result = step(author, "open", ref=row["ref"])
    key = result["input"]["attachment_id"]
    assert step(author, "open", ref=row["ref"])["input"]["attachment_id"] == key
    assert len(calls) == 2
    with author.sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        (pin,) = run.context["references"]
        assert pin["id"] == key and pin["expected_blob_hash"]
        assert run.context["current_attachments"][0]["blob_hash"] == pin["expected_blob_hash"]


def test_manual_grant_requires_explicit_upgrade_and_skip_is_scoped(enabled, monkeypatch):
    client, sessions, ids = enabled
    _connect(client, monkeypatch)
    author = chat(enabled, monkeypatch, create=False)
    target = waiting(author)
    assert (
        client.put(
            BASE + "/google/assistant",
            json={
                "assistant": False,
                "continuation": target,
            },
        ).status_code
        == 204
    )
    assert (
        client.put(
            BASE + "/google/assistant",
            json={
                "assistant": True,
                "continuation": target,
            },
        ).status_code
        == 409
    )
    with sessions() as db:
        assert not db.get(DriveGrant, (ids["user"], "google")).assistant_epoch
        assert "google" not in db.get(ProductionRun, author.run_id).context["drive_access"]
    author.action(kind="finish", message="本次已跳过连接，可以提供节选。", basis="insufficient")
    with sessions() as db:
        assert db.get(ProductionRun, author.run_id).status == "succeeded"


def test_skip_while_exchanging_cannot_save_access_or_resume(enabled, monkeypatch):
    client, sessions, ids = enabled
    author = chat(enabled, monkeypatch, create=False)
    target = waiting(author)
    state, browser = link(client, target)

    def exchange(*args, **kwargs):
        response = client.put(
            BASE + "/google/assistant", json={"assistant": False, "continuation": target}
        )
        assert response.status_code == 204, response.text
        return {"access": SECRET, "refresh": REFRESH}, 3600

    monkeypatch.setattr(providers, "exchange", exchange)
    result = _finish(client, state, browser)
    assert 'postMessage("failed")' in result.text
    with sessions() as db:
        row = db.get(DriveGrant, (ids["user"], "google"))
        assert not (row.epoch or row.assistant_epoch or row.credentials)
        assert list(
            db.scalars(
                select(ProductionEvent.kind).where(
                    ProductionEvent.run_id == author.run_id,
                    ProductionEvent.kind.in_(("user.app_skipped", "user.app_connected")),
                )
            )
        ) == ["user.app_skipped"]


def test_manual_grant_upgrade_and_renew_permission(enabled, monkeypatch):
    client, sessions, ids = enabled
    _connect(client, monkeypatch)
    author = chat(enabled, monkeypatch, create=False)
    target = waiting(author)
    calls = fake_drive(monkeypatch)
    assert (
        client.put(
            BASE + "/google/assistant",
            json={
                "assistant": True,
                "continuation": target,
            },
        ).status_code
        == 204
    )
    result = step(author, "search")
    assert result["items"][0]["ref"] and len(calls) == 1
    assert client.put(BASE + "/google/assistant", json={"assistant": False}).status_code == 204
    # Re-enabling later must not revalidate a snapshot held by an older worker.
    assert client.put(BASE + "/google/assistant", json={"assistant": True}).status_code == 204
    target = waiting(author)
    assert len(calls) == 1
    with sessions() as db:
        request = db.get(ProductionTask, uuid.UUID(target["task_id"])).state["connection_request"]
        assert request["reconnect"]
    state, browser = link(client, target)
    assert 'postMessage("linked")' in _finish(client, state, browser).text
    assert step(author, "search")["items"][0]["name"] == "剧本.txt"
    assert len(calls) == 2


def test_revoked_during_search_never_reaches_model(enabled, monkeypatch):
    client, sessions, ids = enabled
    author = chat(enabled, monkeypatch)

    def api(*args, **kwargs):
        assert client.put(BASE + "/google/assistant", json={"assistant": False}).status_code == 204
        return {"files": [{"id": "private", "name": "must-stay-private.txt"}]}

    monkeypatch.setattr(providers, "api", api)
    waiting(author)
    with sessions() as db:
        task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == author.run_id))
        assert "must-stay-private" not in str(task.state)
        assert not task.state.get("drive_handles")
        assert "must-stay-private" not in str(author.packets)
        row = db.get(DriveGrant, (ids["user"], "google"))
        assert row.epoch and not row.assistant_epoch


def test_feishu_scope_paging_open_then_continue_reading(enabled, monkeypatch):
    client, sessions, ids = enabled
    with sessions.begin() as db:
        db.add(
            DriveIntegration(provider="feishu", enabled=True, transport="mcp", client_id="client")
        )
    author = chat(enabled, monkeypatch, provider="feishu", create=False)
    target = waiting(author, "feishu")
    assert kernel.prepare_cloud_prompt(author.packets[0]).view["drive_documents_only"] == ["feishu"]
    channel = str(uuid.uuid4())
    response = client.post(
        BASE + "/feishu/authorize",
        json={
            "continuation": target,
            "channel": channel,
            "assistant": True,
        },
    )
    args = parse_qs(urlsplit(response.json()["url"]).query)
    assert args["resource"] == [providers.FEISHU_MCP]
    assert "create" not in args["scope"][0]
    browser = response.cookies.get("__Host-inspiration-drive-feishu")
    monkeypatch.setattr(
        providers,
        "exchange",
        lambda *args, **kwargs: (
            {"access": SECRET, "refresh": REFRESH},
            3600,
        ),
    )
    linked = _finish(client, args["state"][0], browser, "feishu")
    assert "inspiration-drive-" + channel in linked.text and 'postMessage("linked")' in linked.text
    calls = []

    def call(remote, token, action, arguments):
        assert remote == mcp_client.FEISHU and token == SECRET
        calls.append(action)
        if action == "search-doc":
            args = arguments(
                {"properties": {"query": {}, "page_token": {}, "page_size": {"maximum": 10}}}
            )
            assert args["query"] == "剧本" and args["page_size"] == 10
            if "page_token" not in args:
                return {
                    "data": {
                        "items": [{"title": "剧本旧稿", "doc_id": "old"}],
                        "next_page_token": "privateCursor",
                    }
                }
            assert args["page_token"] == "privateCursor"
            return {
                "items": [
                    {
                        "url": "https://foo.feishu.cn/docx/privateIdentifier",
                        "title": "剧本新版",
                        "update_time": 1735100000000,
                    }
                ]
            }
        assert action == "fetch-doc"
        args = arguments({"properties": {"doc_id": {}, "offset": {}, "limit": {"maximum": 10000}}})
        assert args["doc_id"] == "privateIdentifier" and args["limit"] == 10000
        if "offset" not in args:
            return {"markdown": TEXT[:6000], "has_more": True, "next_offset": 6000}
        assert args["offset"] == 6000
        return {"markdown": TEXT[6000:]}

    monkeypatch.setattr(mcp_client, "call", call)
    result = step(author, "search")
    assert "privateCursor" not in str(result)
    (latest,) = step(author, "search", provider="feishu", cursor=result["cursor"])["items"]
    assert latest["name"] == "剧本新版" and latest["modified_at"].startswith("2024")
    doc = step(author, "open", ref=latest["ref"])
    assert doc["next_offset"] == 6800
    author.action(kind="tool", tool="capabilities.discover", arguments={"names": ["cloud.read"]})
    part = step(author, "read", document_id=doc["document_id"], offset=doc["next_offset"])
    assert "灯塔" in part["excerpt"]
    author.action(kind="finish", message="飞书里的《剧本新版》最后写到了灯塔。")
    assert calls == ["search-doc", "search-doc", "fetch-doc", "fetch-doc"]
    assert not any(
        secret in str(author.packets) for secret in (SECRET, "privateIdentifier", "privateCursor")
    )
    with sessions() as db:
        assert db.get(ProductionRun, author.run_id).status == "succeeded"
        summary = db.get(ConversationMessage, author.message_id).context["production"]
        assert summary["document_reads"][0]["read_chars"] == len(TEXT)


def test_app_status_cost_is_constant_and_no_credentials_loaded(enabled, monkeypatch):
    from sqlalchemy import event

    client, sessions, ids = enabled
    for provider in providers.SERVICES:
        _connect(client, monkeypatch, provider)
    calls = []
    with sessions.begin() as db:
        event.listen(
            db.connection(),
            "before_cursor_execute",
            lambda conn, cursor, statement, *a: calls.append(statement),
        )
        users, docs = grants.assistant_clients(db, ids["user"])
        assert len(calls) == 1 and "drive_grant.credentials" not in calls[0]
        assert users == dict.fromkeys(providers.SERVICES) and not docs
        for name in providers.SERVICES:
            row = db.get(DriveGrant, (ids["user"], name))
            row.assistant_epoch = uuid.uuid4()
        db.flush()
        calls.clear()
        users, docs = grants.assistant_clients(db, ids["user"])
        assert len(calls) == 1 and all(users.values())
        assert not any(grants.assistant_clients(db, uuid.uuid4())[0].values())


def test_late_oauth_does_not_resume_cancelled_chat(enabled, monkeypatch):
    client, sessions, ids = enabled
    author = chat(enabled, monkeypatch, create=False)
    target = waiting(author)
    state, browser = link(client, target)
    fake_drive(monkeypatch)
    with sessions.begin() as db:
        run = db.get(ProductionRun, author.run_id)
        service.control(
            db,
            context(db, ids),
            run.id,
            schemas.Control(
                request_key=uuid.uuid4(),
                expected_revision=run.revision,
                action="cancel",
            ),
        )
    response = _finish(client, state, browser)
    assert "workbench?view=chat" not in response.text
    with sessions() as db:
        assert not db.get(DriveGrant, (ids["user"], "google")).assistant_epoch
        assert db.get(ProductionRun, author.run_id).status == "canceled"
        assert not service.claim(db, author.run_id)


@pytest.mark.asyncio
@pytest.mark.skipif(not os.getenv("TEMPORAL_TEST_CLI"), reason="Needs a local Temporal dev server")
async def test_offline_worker_oauth_wakeup_and_replay(enabled, monkeypatch, tmp_path):
    from temporalio.testing import WorkflowEnvironment

    from app.modules.harness.replay import replay_run
    from app.modules.harness.temporal_flow import ProductionFlow
    from app.modules.harness.temporal_worker import pump, workers, workflow_id

    http, sessions, ids = enabled
    calls = fake_drive(monkeypatch)
    async with await WorkflowEnvironment.start_local(
        dev_server_startup_timeout=timedelta(seconds=45),
        dev_server_existing_path=os.environ["TEMPORAL_TEST_CLI"],
        dev_server_database_filename=str(tmp_path / "connected.db"),
    ) as env:
        client = env.client
        monkeypatch.setattr(settings, "production_orchestrator", "temporal")
        monkeypatch.setattr(settings, "temporal_namespace", client.namespace)
        monkeypatch.setattr(settings, "temporal_task_queue", "connect-" + uuid.uuid4().hex)
        author = chat(enabled, monkeypatch, create=False, discover=False)
        decisions = []

        def decide(config, packet, media):
            decisions.append(True)
            if len(decisions) == 1:
                return {
                    "kind": "tool",
                    "tool": "capabilities.discover",
                    "arguments": {"names": ["cloud.search", "cloud.open"]},
                }
            if len(decisions) == 2:
                return {
                    "kind": "tool",
                    "tool": "cloud.search",
                    "arguments": {"provider": "google", "query": "剧本"},
                }
            if len(decisions) == 3:
                entry = packet["steps"][-1]["receipt"]["data"]["items"][0]
                return {
                    "kind": "tool",
                    "tool": "cloud.open",
                    "arguments": {"ref": entry["ref"], "query": "灯塔"},
                }
            return {"kind": "finish", "message": "我找到了灯塔之下的那一页。"}

        monkeypatch.setitem(kernel._KERNELS, "mock", decide)
        assert await pump(client, sessions) == 1
        handle = client.get_workflow_handle(workflow_id(author.run_id))
        async with workers(client, sessions, enable_relay=False):
            async with asyncio.timeout(60):
                while (await handle.query(ProductionFlow.progress))["status"] != "needs_attention":
                    await asyncio.sleep(0.15)
        with sessions() as db:
            run = db.get(ProductionRun, author.run_id)
            (question,) = db.get(ConversationMessage, author.message_id).context["production"][
                "questions"
            ]
            target = {
                "run_id": str(run.id),
                "task_id": question["task_id"],
                "request_id": question["connection"]["request_id"],
            }
        assert not calls and len(decisions) == 2
        state, browser = link(http, target)
        assert 'postMessage("linked")' in _finish(http, state, browser).text
        assert 'postMessage("failed")' in _finish(http, state, browser).text
        assert await pump(client, sessions) == 1
        assert not calls
        async with workers(client, sessions, enable_relay=False):
            assert await asyncio.wait_for(handle.result(), 60) == "succeeded"
        assert len(calls) == 2 and len(decisions) == 4
        with sessions() as db:
            message = db.get(ConversationMessage, author.message_id)
            assert message.status == "completed" and "灯塔" in message.content
            assert message.context["production"]["connected_sources"][0]["name"] == "剧本.txt"
        report = await replay_run(author.run_id, client=client)
        assert report["replayed"] >= 1 and len(calls) == 2
        history = (await handle.fetch_history()).to_json()
        assert all(
            s not in history
            for s in (SECRET, REFRESH, "剧本.txt", "never_emit_remote_id", state, browser)
        )
