"""Authorize the standalone CLI against the real API in tests."""

import base64
import hashlib
import secrets
from urllib.parse import parse_qs, urlsplit

SITE = "http://testserver"
MCP = SITE + "/api/v1/mcp"
PROFILE = SITE + "/api/v1/oauth/userinfo"
OAUTH = "/api/v1/agent-oauth"


def authorize(
    client,
    client_id,
    projects,
    scope="project:creative",
    resource=MCP,
    readonly=False,
    denied=False,
):
    verifier = secrets.token_urlsafe(42)
    redirect = "http://127.0.0.1:43210/callback"
    auth = {
        "client_id": client_id,
        "redirect_uri": redirect,
        "resource": resource,
        "scope": scope,
        "response_type": "code",
        "state": secrets.token_urlsafe(32),
        "code_challenge_method": "S256",
        "code_challenge": base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
        .decode()
        .rstrip("="),
    }
    start = client.get(OAUTH + "/authorize", params=auth, follow_redirects=False)
    assert start.status_code == 302 and start.headers["location"].startswith("/oauth/consent?")
    decision = client.post(
        OAUTH + "/consent",
        json={"request": auth, "project_ids": projects, "allow": True, "read_only": readonly},
    )
    if denied:
        assert decision.status_code == 403
        return
    assert decision.status_code == 200, decision.text
    code = parse_qs(urlsplit(decision.json()["redirect"]).query)["code"][0]
    exchange = client.post(
        OAUTH + "/token",
        data={
            "grant_type": "authorization_code",
            "client_id": client_id,
            "resource": resource,
            "code": code,
            "redirect_uri": redirect,
            "code_verifier": verifier,
        },
    )
    assert exchange.status_code == 200, exchange.text
    return exchange.json()


def rpc(client, access, name, args=None):
    return client.post(
        "/api/v1/mcp",
        headers={
            "Authorization": "Bearer " + access,
            "Accept": "application/json, text/event-stream",
        },
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": name, "arguments": args or {}},
        },
    )


def cli_tools(client, project):
    token = authorize(client, "inspiration-cli", [project])["access_token"]

    def invoke(data, *, error=False):
        response = rpc(client, token, "invoke_creative_tool", data)
        assert response.status_code == 200, response.text
        result = response.json()["result"]
        assert result.get("isError", False) is error, result
        return result.get("structuredContent")

    return invoke
