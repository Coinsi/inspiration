"""The standalone CLI still supports project-bound authorization and logout."""

import base64
import hashlib
import secrets
from urllib.parse import parse_qs, urlsplit

from app.modules.agent import mcp_oauth
from tests.test_media_workflow import studio  # noqa: F401

REDIRECT = "http://127.0.0.1:49180/callback"
OAUTH = "/api/v1/agent-oauth"


def test_cli_code_exchange_and_revoke(studio):  # noqa: F811
    client, _, ids = studio
    path = f"/api/v1/projects/{ids['project']}/mcp"
    resource = "http://testserver" + path
    managed = path.removesuffix("/mcp") + "/agent/connection/cli"
    verifier = secrets.token_urlsafe(42)
    auth = {
        "client_id": mcp_oauth.CLI_CLIENT,
        "redirect_uri": REDIRECT,
        "resource": resource,
        "response_type": "code",
        "code_challenge_method": "S256",
        "scope": mcp_oauth.SCOPE,
        "state": secrets.token_urlsafe(32),
        "code_challenge": base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
        .decode()
        .rstrip("="),
    }
    for invalid in [
        {"client_id": "https://chatgpt.com/oauth/client.json"},
        {"client_id": "inspiration-desktop"},
        {"state": ""},
        {"redirect_uri": "http://127.0.0.1:80/callback"},
        {"client_id": "https://example.invalid/client.json"},
        {"redirect_uri": "https://example.invalid"},
        {"scope": "full"},
        {"resource": "https://example.invalid" + path},
        {"code_challenge_method": "plain"},
    ]:
        assert (
            client.get(
                OAUTH + "/authorize", params=auth | invalid, follow_redirects=False
            ).status_code
            == 400
        )
    start = client.get(OAUTH + "/authorize", params=auth, follow_redirects=False)
    assert start.status_code == 302
    assert urlsplit(start.headers["location"]).path == f"/projects/{ids['project']}/agent-consent"
    rejected = client.post(managed + "/consent", json={"request": auth, "allow": False}).json()
    assert parse_qs(urlsplit(rejected["redirect"]).query)["error"] == ["access_denied"]
    assert not client.get(managed).json()["active"]
    approval = client.post(managed + "/consent", json={"request": auth, "allow": True}).json()
    query = parse_qs(urlsplit(approval["redirect"]).query)
    assert query["iss"] == ["http://testserver"] and query["state"] == [auth["state"]]
    exchange = {
        "grant_type": "authorization_code",
        "client_id": mcp_oauth.CLI_CLIENT,
        "redirect_uri": REDIRECT,
        "resource": resource,
        "code_verifier": verifier,
        "code": query["code"][0],
    }
    token_url = OAUTH + "/token"
    for invalid in [
        {"code_verifier": "a" * 43},
        {"resource": resource + "/wrong"},
        {"redirect_uri": REDIRECT + "/"},
    ]:
        assert client.post(token_url, data=exchange | invalid).json()["error"] == "invalid_grant"
    response = client.post(token_url, data=exchange)
    assert response.status_code == 200, response.text
    tokens = response.json()
    assert tokens["expires_in"] > 0 and response.headers["cache-control"] == "no-store"
    assert client.post(token_url, data=exchange).json()["error"] == "invalid_grant"

    call = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {"name": "check_connection", "arguments": {}},
    }

    def rpc(token, target=path):
        return client.post(
            target,
            json=call,
            headers={
                "Authorization": "Bearer " + token,
                "Accept": "application/json, text/event-stream",
                "MCP-Protocol-Version": "2025-11-25",
            },
        )

    assert ids["project"] in rpc(tokens["access_token"]).text
    assert client.get(managed).json()["last_used_at"]
    assert "refresh_token" not in tokens and tokens["expires_in"] > 86400
    assert rpc("insp_mcp_retired").status_code == 401
    grant = client.get(OAUTH + "/connections").json()[0]
    assert grant["client"] == "Inspiration CLI" and grant["projects"] == [ids["project"]]
    cli_token = tokens["access_token"]
    assert (
        client.post(
            "/api/v1/agent-oauth/cli/logout", headers={"Authorization": "Bearer " + cli_token}
        ).status_code
        == 204
    )
    assert not client.get(managed).json()["active"]
    assert rpc(cli_token).status_code == 401

    # Project-bound devices must also be revocable from the account page.
    approved = client.post(managed + "/consent", json={"request": auth, "allow": True}).json()
    code = parse_qs(urlsplit(approved["redirect"]).query)["code"][0]
    second = client.post(token_url, data={**exchange, "code": code}).json()
    grant = client.get(OAUTH + "/connections").json()[0]
    assert client.delete(OAUTH + "/connections/" + grant["id"]).status_code == 204
    assert rpc(second["access_token"]).status_code == 401
