"""Site and user authority, remote tool protocol and client rotation. All exchanges stay local."""

# ruff: noqa: F811
import asyncio
import json
from contextlib import contextmanager
from urllib.parse import parse_qs, urlsplit

import httpx
import httpx2
import pytest
from sqlalchemy import select
from sqlalchemy.orm import undefer

from app.core.config import settings
from app.core.errors import CapabilityUnsupported
from app.models.cloud_drive import DriveGrant, DriveIntegration
from app.models.identity import User
from app.modules.cloud_drive import feishu_mcp, mcp_client, providers
from tests.test_cloud_drives import BASE, SECRET, _connect, enabled  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401

ADMIN = "/api/v1/admin/connections"
KEY = "a-client-secret-for-the-test"


def promote(sessions, ids, role="super"):
    with sessions.begin() as db:
        user = db.get(User, ids["user"])
        user.is_platform_admin, user.platform_role = True, role


def test_operator_separation_secrets_and_rotation(enabled, monkeypatch):
    client, sessions, ids = enabled
    _connect(client, monkeypatch)
    assert client.put(BASE + "/google/assistant", json={"assistant": True}).status_code == 204
    body = {"revision": 0, "enabled": True, "client_id": "new-client", "client_secret": KEY}
    url = ADMIN + "/google"
    for role in ("admin", "support", "finance", "editor"):
        promote(sessions, ids, role)
        assert client.get(ADMIN).status_code == 403
        assert client.put(url, json=body).status_code == 403
        assert client.post(url + "/check", json=body).status_code == 403
    promote(sessions, ids)
    result = client.get(ADMIN)
    assert result.status_code == 200, result.text
    assert "no-store" in result.headers["cache-control"]
    assert SECRET not in result.text and "secret-google" not in result.text
    google = next(i for i in result.json() if i["provider"] == "google")
    assert google["connected"] == google["assistant"] == 1
    assert google["callback"] == "https://app.example.org/api/v1/cloud/oauth/google/callback"
    invalid = client.put(url, json={**body, "client_secret": KEY * 350})
    assert invalid.status_code == 422 and KEY not in invalid.text
    checked = client.post(url + "/check", json=body)
    assert checked.json() == {"ready": True, "checked_discovery": False}
    result = client.put(url, json=body)
    assert result.status_code == 200 and result.json() == {"revision": 1}, result.text
    assert client.put(url, json=body).status_code == 409
    assert KEY not in client.get(ADMIN).text
    assert KEY not in client.get(BASE).text and "new-client" not in client.get(BASE).text
    with sessions() as db:
        record = db.scalar(select(DriveIntegration).options(undefer(DriveIntegration.secret)))
        assert KEY.encode() not in record.secret and providers.secret_for("google", record) == KEY
        grant = db.get(DriveGrant, (ids["user"], "google"))
        assert not grant.epoch and not grant.assistant_epoch and not grant.credentials
    _connect(client, monkeypatch)
    save = {"revision": 1, "enabled": False, "client_id": "new-client"}
    assert client.put(url, json=save).status_code == 200
    assert client.post(BASE + "/google/authorize").status_code == 422
    assert client.put(url, json={**save, "revision": 2, "enabled": True}).status_code == 200
    with sessions() as db:
        assert providers.client_for("google", db).client_secret == KEY
        assert db.get(DriveGrant, (ids["user"], "google")).epoch


def test_mcp_registration_is_explicit_and_public_client(enabled, monkeypatch):
    client, sessions, ids = enabled
    promote(sessions, ids)
    monkeypatch.setattr(settings, "cloud_feishu_enabled", False)
    monkeypatch.setattr(settings, "cloud_feishu_client_id", "")
    monkeypatch.setattr(settings, "cloud_feishu_client_secret", "")
    calls = []
    metadata = {
        feishu_mcp.RESOURCE: {
            "resource": providers.FEISHU_MCP,
            "authorization_servers": ["https://accounts.feishu.cn/mcp"],
            "scopes_supported": providers.FEISHU_DOCS.scope.split(),
        },
        feishu_mcp.METADATA: {
            "issuer": "https://accounts.feishu.cn/mcp",
            "registration_endpoint": feishu_mcp.DCR,
            "authorization_endpoint": providers.FEISHU_DOCS.authorize,
            "token_endpoint": providers.FEISHU_DOCS.token,
            "code_challenge_methods_supported": ["S256"],
            "token_endpoint_auth_methods_supported": ["none"],
        },
    }
    monkeypatch.setattr(providers, "api", lambda verb, url: metadata[url])

    @contextmanager
    def request(verb, url, **kwargs):
        assert verb == "POST" and url == feishu_mcp.DCR
        payload = kwargs["json"]
        calls.append(payload)
        assert payload["token_endpoint_auth_method"] == "none"
        assert payload["redirect_uris"] == [
            "https://app.example.org/api/v1/cloud/oauth/feishu/callback"
        ]
        assert "update" not in payload["scope"]
        yield httpx.Response(201, stream=httpx.ByteStream(b'{"client_id":"registered"}'))

    monkeypatch.setattr(providers, "request", request)
    url = ADMIN + "/feishu"
    body = {"enabled": True, "revision": 0, "transport": "mcp", "register": True}
    assert client.get(ADMIN).status_code == 200
    assert client.put(ADMIN + "/baidu", json=body).status_code == 422
    assert client.post(url + "/check", json=body).json()["checked_discovery"]
    assert not calls
    metadata[feishu_mcp.METADATA]["registration_endpoint"] = "https://unexpected.example"
    assert client.put(url, json=body).status_code == 422
    assert not calls
    metadata[feishu_mcp.METADATA]["registration_endpoint"] = feishu_mcp.DCR
    response = client.put(url, json=body)
    assert response.status_code == 200, response.text
    assert client.put(url, json=body).status_code == 409 and len(calls) == 1
    result = client.post(BASE + "/feishu/authorize", json={"assistant": True})
    args = parse_qs(urlsplit(result.json()["url"]).query)
    assert args["client_id"] == ["registered"] and args["resource"] == [providers.FEISHU_MCP]
    assert args["code_challenge_method"] == ["S256"]
    assert args["scope"] == [providers.FEISHU_DOCS.scope]
    assert "secret" not in str(args)
    fields = []

    def token(verb, url, data):
        fields.append(data)
        return {"access_token": "access", "refresh_token": "refresh", "expires_in": 800}

    monkeypatch.setattr(providers, "api", token)
    with sessions() as db:
        driver = providers.client_for("feishu", db)
        providers.exchange(driver, code="code", verifier="verifier")
        providers.exchange(driver, refresh="old")
    assert all("client_secret" not in p and p["resource"] == providers.FEISHU_MCP for p in fields)
    assert fields[0]["code_verifier"] == "verifier"


def test_mcp_sdk_read_and_guards(monkeypatch):
    calls = []

    async def respond(req):
        assert (
            str(req.url) == providers.FEISHU_MCP
            and req.headers["authorization"] == "Bearer " + SECRET
        )
        packet = json.loads(req.content)
        name = packet["method"]
        calls.append(name)
        if name == "initialize":
            result = {
                "protocolVersion": packet["params"]["protocolVersion"],
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "test", "version": "1"},
            }
        elif name == "notifications/initialized":
            return httpx2.Response(202)
        elif name == "tools/list":
            result = {
                "tools": [
                    {
                        "name": "search-doc",
                        "description": "never pass this to model",
                        "inputSchema": {
                            "type": "object",
                            "properties": {"query": {"type": "string"}},
                        },
                    }
                ]
            }
        elif name == "tools/call":
            assert packet["params"]["name"] == "search-doc"
            assert packet["params"]["arguments"] == {"query": "剧本"}
            result = {
                "content": [
                    {
                        "type": "text",
                        "text": json.dumps(
                            {
                                "items": [
                                    {
                                        "url": "https://foo.feishu.cn/docx/docExample",
                                        "title": "剧本",
                                    },
                                ]
                            }
                        ),
                    }
                ]
            }
        else:
            raise AssertionError(name)
        return httpx2.Response(200, json={"jsonrpc": "2.0", "id": packet["id"], "result": result})

    def call(remote, access, name, args):
        return asyncio.run(
            mcp_client._call(remote, access, name, args, transport=httpx2.MockTransport(respond))
        )

    monkeypatch.setattr(mcp_client, "call", call)
    items, cursor = feishu_mcp.search(SECRET, "剧本", None, None)
    assert len(items) == 1 and items[0]["name"] == "剧本" and cursor is None
    assert calls == ["initialize", "notifications/initialized", "tools/list", "tools/call"]
    with pytest.raises(CapabilityUnsupported):
        call(mcp_client.FEISHU, SECRET, "create-doc", {})
    assert len(calls) == 4


@pytest.mark.parametrize("status", [401, 302])
def test_mcp_sdk_denial_and_redirect(status):
    seen = []

    async def fail(req):
        seen.append(str(req.url))
        return httpx2.Response(status, headers={"location": "https://elsewhere.example/"})

    with pytest.raises(providers.Reconnect if status == 401 else CapabilityUnsupported):
        asyncio.run(
            mcp_client._call(
                mcp_client.FEISHU, SECRET, "fetch-doc", {}, transport=httpx2.MockTransport(fail)
            )
        )
    assert seen and set(seen) == {providers.FEISHU_MCP}
