"""Public MCP discovery, consent and token lifecycle on the real project transport."""

import base64
import hashlib
import secrets
from urllib.parse import parse_qs, urlsplit

from app.modules.agent import mcp_oauth
from tests.test_media_workflow import studio  # noqa: F401

CHATGPT = "https://chatgpt.com/oauth/client.json"
REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect"


def test_chatgpt_code_exchange_refresh_and_revoke(studio, monkeypatch):  # noqa: F811
    client, _, ids = studio
    monkeypatch.setattr(
        mcp_oauth,
        "client_metadata",
        lambda *_: {
            "client_id": CHATGPT,
            "redirect_uris": [REDIRECT],
            "token_endpoint_auth_methods_supported": ["none"],
        },
    )
    path = f"/api/v1/projects/{ids['project']}/mcp"
    resource = "http://testserver" + path
    managed = path.removesuffix("/mcp") + "/agent/connection/chatgpt"
    metadata_url = mcp_oauth.metapath(ids["project"])
    auth_header = client.get(path).headers["WWW-Authenticate"]
    assert "http://testserver" + metadata_url in auth_header
    assert client.get(metadata_url).json()["resource"] == resource
    metadata = client.get("/.well-known/oauth-authorization-server").json()
    assert metadata["client_id_metadata_document_supported"] and metadata[
        "code_challenge_methods_supported"
    ] == ["S256"]
    verifier = secrets.token_urlsafe(42)
    auth = {
        "client_id": CHATGPT,
        "redirect_uri": REDIRECT,
        "resource": resource,
        "response_type": "code",
        "code_challenge_method": "S256",
        "scope": mcp_oauth.SCOPE,
        "state": "round-trip",
        "code_challenge": base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
        .decode()
        .rstrip("="),
    }
    for invalid in [
        {"client_id": "https://example.invalid/client.json"},
        {"redirect_uri": "https://example.invalid"},
        {"scope": "full"},
        {"resource": "https://example.invalid" + path},
        {"code_challenge_method": "plain"},
    ]:
        assert (
            client.get(
                metadata["authorization_endpoint"], params=auth | invalid, follow_redirects=False
            ).status_code
            == 400
        )
    start = client.get(metadata["authorization_endpoint"], params=auth, follow_redirects=False)
    assert start.status_code == 302
    assert urlsplit(start.headers["location"]).path == f"/projects/{ids['project']}/agent-consent"
    rejected = client.post(managed + "/consent", json={"request": auth, "allow": False}).json()
    assert parse_qs(urlsplit(rejected["redirect"]).query)["error"] == ["access_denied"]
    assert not client.get(managed).json()["active"]
    approval = client.post(managed + "/consent", json={"request": auth, "allow": True}).json()
    query = parse_qs(urlsplit(approval["redirect"]).query)
    assert query["iss"] == ["http://testserver"] and query["state"] == ["round-trip"]
    exchange = {
        "grant_type": "authorization_code",
        "client_id": CHATGPT,
        "redirect_uri": REDIRECT,
        "resource": resource,
        "code_verifier": verifier,
        "code": query["code"][0],
    }
    token_url = metadata["token_endpoint"]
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
    assert rpc(tokens["access_token"], f"/api/v1/projects/{ids['other']}/mcp").status_code == 401
    assert (
        client.get(
            "/api/v1/projects", headers={"Authorization": "Bearer " + tokens["access_token"]}
        ).status_code
        == 401
    )
    refresh = {
        "grant_type": "refresh_token",
        "client_id": CHATGPT,
        "refresh_token": tokens["refresh_token"],
    }
    assert (
        client.post(token_url, data=refresh | {"resource": resource + "/wrong"}).status_code == 400
    )
    next_tokens = client.post(token_url, data=refresh).json()
    assert next_tokens["access_token"] != tokens["access_token"]
    assert rpc(tokens["access_token"]).status_code == 401
    assert ids["project"] in rpc(next_tokens["access_token"]).text
    assert client.post(token_url, data=refresh).status_code == 400
    # A native device authorizes the same user/project independently of ChatGPT.
    native = managed.removesuffix("/chatgpt") + "/cli"
    cli_auth = auth | {
        "client_id": mcp_oauth.CLI_CLIENT,
        "state": secrets.token_urlsafe(32),
        "redirect_uri": "http://127.0.0.1:49180/callback",
    }
    for override in [
        {"redirect_uri": "https://example.com/callback"},
        {"redirect_uri": "http://127.0.0.1:80/callback"},
        {"state": ""},
    ]:
        assert (
            client.post(
                native + "/consent", json={"request": cli_auth | override, "allow": True}
            ).status_code
            == 400
        )
    assert (
        client.post(managed + "/consent", json={"request": cli_auth, "allow": True}).status_code
        == 400
    )
    approved = client.post(native + "/consent", json={"request": cli_auth, "allow": True}).json()
    query = parse_qs(urlsplit(approved["redirect"]).query)
    assert query["state"] == [cli_auth["state"]] and query["resource"] == [resource]
    cli_exchange = exchange | {
        "client_id": mcp_oauth.CLI_CLIENT,
        "redirect_uri": cli_auth["redirect_uri"],
        "code": query["code"][0],
    }
    cli_tokens = client.post(token_url, data=cli_exchange).json()
    assert "refresh_token" not in cli_tokens and cli_tokens["expires_in"] > 86400
    assert client.post(token_url, data=cli_exchange).status_code == 400
    cli_token = cli_tokens["access_token"]
    assert ids["project"] in rpc(cli_token).text
    assert client.get(native).json()["active"]
    assert client.delete(managed).status_code == 204
    assert ids["project"] in rpc(cli_token).text
    assert (
        client.post(
            "/api/v1/agent-oauth/cli/logout", headers={"Authorization": "Bearer " + cli_token}
        ).status_code
        == 204
    )
    assert not client.get(native).json()["active"]
    assert rpc(cli_token).status_code == 401
    assert not client.get(managed).json()["active"]
    assert rpc(next_tokens["access_token"]).status_code == 401
    assert (
        client.post(
            token_url, data=refresh | {"refresh_token": next_tokens["refresh_token"]}
        ).status_code
        == 400
    )
