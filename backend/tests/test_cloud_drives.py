"""No personal accounts or external calls. Real FastAPI, PostgreSQL and attachment lifecycle."""
# ruff: noqa: F811

import io
import uuid
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest
from cryptography.fernet import Fernet
from PIL import Image
from sqlalchemy import func, inspect, select

from alembic import command
from app.core.config import settings
from app.core.errors import CapabilityUnsupported, Conflict, Forbidden
from app.models.attachment import Attachment
from app.models.cloud_drive import DriveDocument, DriveGrant
from app.models.conversation import ConversationMessage
from app.models.harness import ProductionRun, ProductionTask
from app.models.identity import User
from app.modules.cloud_drive import files, grants, providers
from app.modules.cloud_drive.router import Browse
from app.modules.conversation import service
from app.modules.conversation.schemas import Send
from app.modules.harness import cloud_tools, kernel
from tests.test_agent_authoring import Author
from tests.test_harness_context import context
from tests.test_harness_conversation import conversation
from tests.test_library_migrations import library_migration_schema  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401

BASE = "/api/v1/me/drives"
TEXT = "雨夜。\n" * 2000 + "灯塔之下，书页第一次出现。" + "后记" * 120
SECRET = "access-in-fixture"
REFRESH = "refresh-in-fixture"


def test_upgrade_from_still_motion(library_migration_schema):
    connection, config, schema = library_migration_schema
    for operation, version, present in (
        (command.upgrade, "0113_still_motion", False),
        (command.upgrade, "head", True),
        (command.downgrade, "0113_still_motion", False),
        (command.upgrade, "head", True),
    ):
        operation(config, version)
        for table in ("drive_grant", "drive_document"):
            assert inspect(connection).has_table(table, schema=schema) is present


@pytest.fixture
def enabled(studio, monkeypatch):
    client, sessions, ids = studio
    monkeypatch.setattr(settings, "cloud_drive_origin", "https://app.example.org")
    monkeypatch.setattr(settings, "credentials_fernet_key", Fernet.generate_key().decode())
    for name in providers.SERVICES:
        monkeypatch.setattr(settings, f"cloud_{name}_enabled", True)
        monkeypatch.setattr(settings, f"cloud_{name}_client_id", f"client-{name}")
        monkeypatch.setattr(settings, f"cloud_{name}_client_secret", f"secret-{name}")
    return client, sessions, ids


def _start(client, drive="google"):
    result = client.post(f"{BASE}/{drive}/authorize")
    assert result.status_code == 200, result.text
    assert "HttpOnly" in result.headers["set-cookie"] and "Secure" in result.headers["set-cookie"]
    parsed = urlsplit(result.json()["url"])
    args = parse_qs(parsed.query)
    assert args["redirect_uri"] == [f"https://app.example.org/api/v1/cloud/oauth/{drive}/callback"]
    assert ("code_challenge" in args) == (drive != "baidu")
    assert "secret-" not in result.text
    return args["state"][0], result.cookies.get("__Host-inspiration-drive-" + drive)


def _finish(client, state, browser, drive="google"):
    return client.get(
        f"/api/v1/cloud/oauth/{drive}/callback",
        params={"code": "short-lifetime", "state": state},
        headers={"Cookie": f"__Host-inspiration-drive-{drive}={browser}"},
    )


def _connect(client, monkeypatch, name="google"):
    def exchange(url, **kwargs):
        assert kwargs.get("verifier") and kwargs["code"] == "short-lifetime"
        return {"access": SECRET, "refresh": REFRESH}, 3600

    monkeypatch.setattr(providers, "exchange", exchange)
    state, browser = _start(client, name)
    response = _finish(client, state, browser, name)
    assert 'postMessage("linked")' in response.text, response.text
    assert "short-lifetime" not in response.text and SECRET not in response.text
    return state, browser


def test_disabled_even_with_login_or_missing_key(studio, monkeypatch):
    client, _, _ = studio
    for provider in providers.SERVICES:
        monkeypatch.setattr(settings, f"cloud_{provider}_enabled", False)
    assert not any(item["configured"] for item in client.get(BASE).json())
    for name in providers.SERVICES:
        assert client.post(f"{BASE}/{name}/authorize").status_code == 422
        assert client.post(f"{BASE}/{name}/files", json={}).status_code == 422
    monkeypatch.setattr(settings, "cloud_google_enabled", True)
    monkeypatch.setattr(settings, "cloud_google_client_id", "a")
    monkeypatch.setattr(settings, "cloud_google_client_secret", "b")
    monkeypatch.setattr(settings, "cloud_drive_origin", "https://app.example.org")
    for key in ("", "not-a-key"):
        monkeypatch.setattr(settings, "credentials_fernet_key", key)
        assert not providers.configured("google")
    monkeypatch.setattr(settings, "credentials_fernet_key", Fernet.generate_key().decode())
    for origin in ("http://app.example.org", "https://x@y.net", "https://app.example.org/cb"):
        monkeypatch.setattr(settings, "cloud_drive_origin", origin)
        assert not providers.configured("google")


@pytest.mark.parametrize("provider", ["google", "baidu", "feishu"])
def test_authorization_is_one_time_bound_to_browser_and_encrypted(enabled, monkeypatch, provider):
    client, sessions, ids = enabled
    state, browser = _start(client, provider)
    monkeypatch.setattr(providers, "exchange", lambda *a, **kw: pytest.fail("unexpected exchange"))
    assert 'postMessage("failed")' in _finish(client, state, "x" * 43, provider).text
    old_state, old_browser = state, browser
    state, browser = _connect(client, monkeypatch, provider)
    monkeypatch.setattr(providers, "exchange", lambda *a, **kw: pytest.fail("unexpected exchange"))
    assert 'postMessage("failed")' in _finish(client, state, browser, provider).text
    assert 'postMessage("failed")' in _finish(client, old_state, old_browser, provider).text
    status = client.get(BASE)
    assert not any(s in status.text for s in (SECRET, REFRESH, browser, state))
    assert [s["provider"] for s in status.json() if s["connected"]] == [provider]
    with sessions() as db:
        row = db.get(DriveGrant, (ids["user"], provider))
        assert SECRET.encode() not in row.credentials and REFRESH.encode() not in row.credentials
        with pytest.raises(Conflict):
            grants.unseal("grant", uuid.uuid4(), row.credentials)
    pending, verifier = _start(client, provider)
    assert client.delete(f"{BASE}/{provider}").status_code == 204
    assert 'postMessage("failed")' in _finish(client, pending, verifier, provider).text
    with sessions() as db:
        assert db.get(DriveGrant, (ids["user"], provider)) is None


def test_refresh_rotation_and_disconnect_during_provider_request(enabled, monkeypatch):
    client, sessions, ids = enabled
    _connect(client, monkeypatch)
    user_id = ids["user"]

    def expire():
        with sessions.begin() as db:
            db.get(DriveGrant, (user_id, "google")).expires_at = grants.now()

    expire()
    calls = []

    def rotate(*a, refresh):
        calls.append(refresh)
        with sessions() as other:
            with pytest.raises(Conflict):
                grants.access(other, user_id, "google")
        return {"access": "new-value", "refresh": "rotated"}, 3600

    monkeypatch.setattr(providers, "exchange", rotate)
    with sessions() as db:
        value, epoch = grants.access(db, user_id, "google")
        assert value == "new-value"
        assert grants.access(db, user_id, "google") == (value, epoch)
    assert calls == [REFRESH]
    expire()

    def revoked(*a, refresh):
        assert refresh == "rotated"
        with sessions.begin() as other:
            grants.disconnect(other, other.get(User, user_id), "google")
        return {"access": "late", "refresh": "too-late"}, 3600

    monkeypatch.setattr(providers, "exchange", revoked)
    with sessions() as db, pytest.raises(providers.Reconnect):
        grants.access(db, user_id, "google")
    assert not any(row["connected"] for row in client.get(BASE).json())


def test_provider_protocols_bind_paging_and_block_foreign_hosts(enabled, monkeypatch):
    client, sessions, ids = enabled
    for provider in providers.SERVICES:
        _connect(client, monkeypatch, provider)
    calls = []

    def api(method, url, **kwargs):
        calls.append((url, kwargs))
        if "feishu" in url:
            if method == "POST":
                assert kwargs["json"]["search_key"] == "小说"
                return {
                    "data": {
                        "docs_entities": [
                            {
                                "docs_token": "abc",
                                "docs_type": "docx",
                                "title": "小说",
                            }
                        ]
                    }
                }
            return {"data": {"files": [{"token": "folder1", "type": "folder", "name": "主目录"}]}}
        if "baidu" in url:
            assert kwargs["params"]["access_token"] == SECRET
            return {"list": [{"server_filename": "片段.mp4", "fs_id": 1234, "isdir": 0}]}
        assert kwargs["headers"] == {"Authorization": "Bearer " + SECRET}
        return {
            "files": [{"name": "海报.png", "id": "raw_provider_id"}],
            "nextPageToken": "internal",
        }

    monkeypatch.setattr(providers, "api", api)
    with sessions() as db:
        user = ids["user"]
        listing = files.listing(db, user, "google", Browse(query="O'Brien"))
        assert "O\\'Brien" in calls[-1][1]["params"]["q"]
        assert "raw_provider_id" not in str(listing) and "internal" not in str(listing)
        ticket = listing["items"][0]["ticket"]
        with pytest.raises(Conflict):
            files.resolve(uuid.uuid4(), "google", ticket)
        with pytest.raises(Conflict):
            files.resolve(user, "baidu", ticket)
        with pytest.raises(Conflict):
            files.listing(db, user, "google", Browse(query="different", cursor=listing["cursor"]))
        assert files.listing(db, user, "feishu", Browse())["items"][0]["kind"] == "folder"
        assert files.listing(db, user, "feishu", Browse(query="小说"))["items"][0]["kind"] == "text"
        assert files.listing(db, user, "baidu", Browse(query="片段"))["items"][0]["kind"] == "video"
        for url in (
            "http://pan.baidu.com/x",
            "https://pan.baidu.com.invalid/x",
            "https://127.0.0.1",
        ):
            with pytest.raises(CapabilityUnsupported):
                files._safe_download("baidu", url)


def test_private_text_search_and_media_import_idempotency(enabled, monkeypatch):
    client, sessions, ids = enabled
    _connect(client, monkeypatch)
    raw = io.BytesIO()
    Image.new("RGB", (120, 160), "#112233").save(raw, "PNG")
    monkeypatch.setattr(
        providers,
        "api",
        lambda *a, **kw: {
            "files": [
                {"name": "剧本.txt", "id": "file1", "size": len(TEXT.encode())},
                {"name": "封面.png", "id": "file2", "size": len(raw.getvalue())},
            ]
        },
    )
    calls = []

    def stream(provider, access, entry, dest):
        assert access == SECRET
        calls.append(entry["name"])
        dest.write(TEXT.encode() if entry["kind"] == "text" else raw.getvalue())

    monkeypatch.setattr(files, "transfer", stream)
    items = client.post(BASE + "/google/files", json={}).json()["items"]
    path = f"/api/v1/projects/{ids['project']}/drives/google/import"
    results = []
    for item in items:
        data = {"ticket": item["ticket"], "request_key": str(uuid.uuid4())}
        first = client.post(path, json=data)
        assert first.status_code == 200, first.text
        again = client.post(path, json=data)
        assert again.json() == first.json()
        assert item["ticket"] not in first.text and SECRET not in first.text
        results.append(first.json())
    assert len(calls) == 2
    assert results[1]["attachment"]["status"] == "ready"
    doc_id = uuid.UUID(results[0]["document"]["id"])
    with sessions.begin() as db:
        doc = db.get(DriveDocument, doc_id)
        assert "灯塔".encode() not in doc.content
        assert db.scalar(select(func.count()).select_from(Attachment)) == 1
        ctx = context(db, ids)
        chat = conversation(db, ids)
        request = Send(
            content="找到灯塔的段落",
            cloud_documents=[doc_id],
            mode="test",
            request_key=uuid.uuid4(),
        )
        service.send(db, ctx, chat.id, request)
        msg = db.scalar(
            select(ConversationMessage).where(
                ConversationMessage.conversation_id == chat.id,
                ConversationMessage.role == "assistant",
            )
        )
        run = db.get(ProductionRun, msg.execution_id)
        assert not run.context["allow_web"] and "灯塔之下" not in str(run.context)
        author = Author.__new__(Author)
        author.sessions, author.run_id, author.packets, author.monkeypatch = (
            sessions,
            run.id,
            [],
            monkeypatch,
        )
        forbidden = SimpleNamespace(
            input_context={"cloud_documents": [], "conversation_id": str(chat.id)}
        )
        with pytest.raises(Forbidden):
            cloud_tools.read(db, ctx, forbidden, cloud_tools.Read(document_id=doc_id))
    client.delete(BASE + "/google")
    author.action(kind="tool", tool="capabilities.discover", arguments={"names": ["cloud.read"]})
    assert kernel.prepare_cloud_prompt(author.packets[0]).view["cloud_documents"][0]["id"] == str(
        doc_id
    )
    task = author.action(kind="finish", message="只看标题的猜测")
    with sessions() as db:
        assert db.get(ProductionTask, task).status != "succeeded"
    task = author.action(
        kind="tool", tool="cloud.read", arguments={"document_id": str(doc_id), "query": "灯塔"}
    )
    with sessions() as db:
        row = db.get(ProductionTask, task)
        assert "灯塔之下" in str(row.state["steps"][-1]), row.state.get("decision_feedback")
        assert SECRET not in str(row.state) and REFRESH not in str(row.state)
    author.action(kind="finish", message="《剧本》末段写到灯塔之下。")
    with sessions() as db:
        row = db.get(ProductionTask, task)
        assert row.status == "succeeded", (row.error, row.state.get("decision_feedback"))
        value = db.scalar(
            select(ConversationMessage).where(
                ConversationMessage.execution_id == author.run_id,
                ConversationMessage.role == "assistant",
            )
        )
        (coverage,) = value.context["production"]["document_reads"]
        assert 0 < coverage["read_chars"] < coverage["length"] and "灯塔" not in str(coverage)
        assert coverage["read_chars"] == author.packets[-1]["cloud_documents"][0]["read_chars"]


def test_provider_credentials_only_go_to_fixed_hosts(monkeypatch):
    observed = []

    def api(method, url, **kw):
        observed.append((method, url, kw))
        return {"access_token": "access", "refresh_token": "next", "expires_in": 3600}

    monkeypatch.setattr(providers, "api", api)
    for name, config in providers.SERVICES.items():
        client = providers.Client(name, "app", "secret", "https://app.example.org/callback")
        providers.exchange(client, code="code", verifier="verifier")
        method, url, params = observed.pop()
        assert method == "POST" and url == config.token and "secret" not in url
        assert ("code_verifier" in params["data"]) == config.pkce
        providers.exchange(client, refresh="old")
        assert observed.pop()[2]["data"]["refresh_token"] == "old"


def _transport(monkeypatch, handler):
    import httpx

    original = httpx.Client

    def reply(request):
        status, headers, content = handler(request)
        return httpx.Response(status, headers=headers, stream=httpx.ByteStream(content))

    def client(**options):
        assert not options["trust_env"] and not options["follow_redirects"]
        return original(**options, transport=httpx.MockTransport(reply))

    monkeypatch.setattr(httpx, "Client", client)


def test_download_protocol_and_redirects_do_not_forward_credentials(monkeypatch, caplog):
    import logging

    for logger in ("httpx", "httpcore"):
        caplog.set_level(logging.DEBUG, logger=logger)
    calls = []
    data = "云端副本".encode()

    def handler(request):
        calls.append(request.url.host)
        if request.url.host == "pan.baidu.com":
            assert (
                request.url.params["access_token"] == SECRET
                and "authorization" not in request.headers
            )
            if request.url.path.endswith("/multimedia"):
                assert request.url.params["fsids"] == "[73]"
                return (
                    200,
                    {},
                    b'{"errno":0,"list":[{"fs_id":73,"dlink":"https://pan.baidu.com/start?sign=x"}]}',
                )
            assert (
                request.url.params["sign"] == "x"
                and request.headers["user-agent"] == "pan.baidu.com"
            )
            return 302, {"Location": "https://file.baidupcs.com/signed"}, b""
        if request.url.host == "www.googleapis.com":
            assert request.headers["authorization"] == "Bearer " + SECRET
            assert request.url.params["mimeType"] == "text/plain"
            return 307, {"Location": "https://storage.googleusercontent.com/signed"}, b""
        if request.url.host == "open.feishu.cn":
            assert request.headers["authorization"] == "Bearer " + SECRET
            assert request.url.path.endswith("/documents/doc123/raw_content")
            return 200, {}, b'{"code":0,"data":{"content":"' + data + b'"}}'
        assert request.url.path == "/signed" and "authorization" not in request.headers
        assert SECRET not in str(request.url)
        return 200, {}, data

    _transport(monkeypatch, handler)
    for provider, item in (
        ("google", files._entry("abc", "剧本", mode="google_doc")),
        ("feishu", files._entry("doc123", "剧本", mode="docx")),
        ("baidu", files._entry("73", "剧本.txt", size=len(data))),
    ):
        stream = io.BytesIO()
        files.transfer(provider, SECRET, item, stream)
        assert stream.getvalue() == data
    assert calls == [
        "www.googleapis.com",
        "storage.googleusercontent.com",
        "open.feishu.cn",
        "pan.baidu.com",
        "pan.baidu.com",
        "file.baidupcs.com",
    ]
    assert SECRET not in caplog.text


def test_transfer_rejects_oversize_truncated_and_invalidated_files(monkeypatch):
    item = files._entry("abc", "一.txt", size=3)
    responses = [
        (302, {"location": "https://googleapis.com.example.com/a"}, b""),
        (302, {"location": "https://sync.googleapis.com/?access_token=x"}, b""),
        (200, {"content-type": "text/html"}, b"Bad"),
        (200, {"content-length": str(providers.MAX_DOCUMENT + 1)}, b""),
        (200, {}, b"x" * (providers.MAX_DOCUMENT + 1)),
        (200, {}, b"no"),
        (401, {}, b""),
        (400, {}, b'{"error":"invalid_grant"}'),
        (403, {}, b'{"error":{"code":403}}'),
    ]
    _transport(monkeypatch, lambda req: responses.pop(0))
    for expected in [CapabilityUnsupported] * 5 + [Conflict, providers.Reconnect]:
        stream = io.BytesIO()
        with pytest.raises(expected):
            files.transfer("google", SECRET, item, stream)
        assert len(stream.getvalue()) <= providers.MAX_DOCUMENT
    with pytest.raises(providers.Reconnect):
        providers.api("POST", "https://oauth2.googleapis.com/token")
    with pytest.raises(CapabilityUnsupported):
        providers.api("GET", files.GOOGLE)
    assert not responses


def test_read_coverage_only_counts_distinct_passages():
    state = {}
    for start in (0, 20, 20, 48, 100):
        cloud_tools.record(
            state,
            {
                "status": "succeeded",
                "data": {"document_id": "doc", "offset": start, "excerpt": "文" * 30},
            },
        )
    (value,) = cloud_tools.manifest([{"id": "doc"}], state)
    assert value["read_chars"] == 108


@pytest.mark.parametrize("filename", ["draft.txt", "image.png"])
def test_disconnect_in_download_never_publishes_a_partial_copy(enabled, monkeypatch, filename):
    client, sessions, ids = enabled
    _connect(client, monkeypatch)
    monkeypatch.setattr(
        providers,
        "api",
        lambda *a, **kw: {
            "files": [{"name": filename, "id": "doc", "size": 5}],
        },
    )
    ticket = client.post(BASE + "/google/files", json={}).json()["items"][0]["ticket"]
    calls = []

    def transfer(provider, access, entry, stream):
        calls.append(entry["kind"])
        stream.write(b"hello")
        if entry["kind"] == "text":
            assert isinstance(stream, io.BytesIO)
        with sessions.begin() as db:
            grants.disconnect(db, db.get(User, ids["user"]), provider)

    monkeypatch.setattr(files, "transfer", transfer)
    url = f"/api/v1/projects/{ids['project']}/drives/google/import"
    body = {"request_key": str(uuid.uuid4()), "ticket": ticket}
    assert client.post(url, json=body).status_code == 409
    assert client.post(url, json=body).status_code == 409
    assert len(calls) == 1
    with sessions() as db:
        assert not db.scalar(select(DriveDocument.id))
        assert not db.scalar(select(Attachment.id))


def test_recover_only_abandoned_cloud_files(tmp_path, monkeypatch):
    from datetime import timedelta

    from app.modules.attachments import cleanup

    monkeypatch.setattr(settings, "library_staging_dir", str(tmp_path))
    root = tmp_path / "drive-imports"
    root.mkdir()
    part, other = root / "cloud.part", root / "unrelated.dat"
    part.write_bytes(b"draft")
    other.write_bytes(b"keep")
    cleanup.cleanup_leftovers(None)
    assert part.exists()
    cleanup.cleanup_leftovers(None, now=grants.now() + timedelta(hours=2))
    assert not part.exists() and other.exists()
