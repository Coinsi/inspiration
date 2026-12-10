"""Public OAuth grants and rotating sessions on the MCP transport."""

import base64
import hashlib
import secrets
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlsplit
from uuid import UUID

from app.models.agent import AgentOAuthGrant
from app.models.identity import Membership

pytest_plugins = ["tests.test_media_workflow"]

SITE = "http://testserver"
MCP = SITE + "/api/v1/mcp"
PROFILE = SITE + "/api/v1/oauth/userinfo"
OAUTH = "/api/v1/agent-oauth"


def register(client):
    response = client.post(
        OAUTH + "/register",
        json={
            "client_name": "Production assistant",
            "redirect_uris": ["https://client.example/callback"],
            "token_endpoint_auth_method": "none",
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["client_id"]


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
    redirect = (
        "http://127.0.0.1:43210/callback"
        if client_id.startswith("inspiration-")
        else "https://client.example/callback"
    )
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


def refresh(client, client_id, token):
    return client.post(
        OAUTH + "/token",
        data={"grant_type": "refresh_token", "client_id": client_id, "refresh_token": token},
    )


def test_multi_project_grant_renewal_and_independent_revocation(studio):
    client, sessions, ids = studio
    assistant = register(client)
    project, other = ids["project"], str(ids["other"])
    authorize(client, assistant, [project, other], denied=True)
    with sessions.begin() as db:
        db.add(Membership(project_id=ids["other"], user_id=ids["user"], role="admin"))
    grant = authorize(client, assistant, [project, other], readonly=True)
    desktop = authorize(
        client, "inspiration-desktop", [], scope="profile offline_access", resource=PROFILE
    )
    token = grant["access_token"]
    projects = rpc(client, token, "list_projects").json()["result"]["structuredContent"]["projects"]
    assert {p["project_id"] for p in projects} == {project, other}
    for p in (project, other):
        assert (
            rpc(client, token, "check_connection", {"project_id": p}).json()["result"][
                "structuredContent"
            ]["project_id"]
            == p
        )
    write = rpc(
        client,
        token,
        "invoke_creative_tool",
        {"tool": "object.propose_edit", "arguments": {}, "project_id": project},
    )
    assert write.json()["result"]["isError"]
    assert "read-only" in write.json()["result"]["content"][0]["text"]
    grants = client.get(OAUTH + "/connections").json()
    grant_id = next(g["id"] for g in grants if g["client"] == "Production assistant")
    with sessions.begin() as db:
        db.get(AgentOAuthGrant, UUID(grant_id)).expires_at = datetime.now(UTC) + timedelta(
            minutes=2
        )
        db.delete(
            db.query(Membership).filter_by(user_id=ids["user"], project_id=ids["other"]).one()
        )
    assert refresh(client, "inspiration-desktop", grant["refresh_token"]).status_code == 400
    renewed = refresh(client, assistant, grant["refresh_token"]).json()
    assert grant["refresh_token"] != renewed["refresh_token"]
    assert rpc(client, token, "list_projects").status_code == 401
    with sessions() as db:
        assert db.get(AgentOAuthGrant, UUID(grant_id)).expires_at > datetime.now(UTC) + timedelta(
            days=29
        )
    assert rpc(client, renewed["access_token"], "check_connection", {"project_id": other}).json()[
        "result"
    ]["isError"]
    assert (
        rpc(client, renewed["access_token"], "check_connection", {"project_id": project}).json()[
            "result"
        ]["structuredContent"]["project_id"]
        == project
    )
    assert (
        client.get(
            "/api/v1/oauth/userinfo", headers={"Authorization": "Bearer " + renewed["access_token"]}
        ).status_code
        == 401
    )
    assert rpc(client, desktop["access_token"], "list_projects").status_code == 401
    assert refresh(client, assistant, grant["refresh_token"]).status_code == 400
    assert refresh(client, assistant, renewed["refresh_token"]).status_code == 400
    bearer = {"Authorization": "Bearer " + desktop["access_token"]}
    assert client.get("/api/v1/oauth/userinfo", headers=bearer).json()["sub"] == str(ids["user"])
    desktop_id = next(g["id"] for g in grants if g["client"] == "Inspiration Desktop")
    assert client.delete(OAUTH + "/connections/" + desktop_id).status_code == 204
    assert client.get("/api/v1/oauth/userinfo", headers=bearer).status_code == 401
    assert refresh(client, "inspiration-desktop", desktop["refresh_token"]).status_code == 400


def test_cli_grant_expires_after_inactivity_and_callbacks_are_registered(studio):
    client, sessions, ids = studio
    grant = authorize(client, "inspiration-cli", [ids["project"]])
    assert grant["expires_in"] <= 3600 and grant["refresh_token"]
    grant_id = client.get(OAUTH + "/connections").json()[0]["id"]
    with sessions.begin() as db:
        db.get(AgentOAuthGrant, UUID(grant_id)).expires_at = datetime.now(UTC) - timedelta(
            seconds=1
        )
    assert rpc(client, grant["access_token"], "list_projects").status_code == 401
    assert refresh(client, "inspiration-cli", grant["refresh_token"]).status_code == 400
    assistant = register(client)
    invalid = client.get(
        OAUTH + "/authorize",
        params={
            "client_id": assistant,
            "redirect_uri": "https://other.example/callback",
            "code_challenge": "a" * 43,
            "code_challenge_method": "S256",
            "response_type": "code",
            "resource": MCP,
        },
    )
    assert invalid.status_code == 400
