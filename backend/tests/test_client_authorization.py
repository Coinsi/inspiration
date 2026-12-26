"""First-party grants, revocation and rejection of retired integrations."""

from datetime import UTC, datetime, timedelta
from uuid import UUID

from app.models.agent import AgentOAuthGrant
from app.models.identity import Membership
from tests.cli_auth import MCP, OAUTH, PROFILE, authorize, rpc

pytest_plugins = ["tests.test_media_workflow"]


def refresh(client, client_id, token):
    return client.post(
        OAUTH + "/token",
        data={"grant_type": "refresh_token", "client_id": client_id, "refresh_token": token},
    )


def test_multi_project_grant_renewal_and_independent_revocation(studio):
    client, sessions, ids = studio
    cli = "inspiration-cli"
    project, other = ids["project"], str(ids["other"])
    authorize(client, cli, [project, other], denied=True)
    with sessions.begin() as db:
        db.add(Membership(project_id=ids["other"], user_id=ids["user"], role="admin"))
    grant = authorize(client, cli, [project, other], readonly=True)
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
    grant_id = next(g["id"] for g in grants if g["client"] == "Inspiration CLI")
    with sessions.begin() as db:
        db.get(AgentOAuthGrant, UUID(grant_id)).expires_at = datetime.now(UTC) + timedelta(
            minutes=2
        )
        db.delete(
            db.query(Membership).filter_by(user_id=ids["user"], project_id=ids["other"]).one()
        )
    assert refresh(client, "inspiration-desktop", grant["refresh_token"]).status_code == 400
    renewed = refresh(client, cli, grant["refresh_token"]).json()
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
    assert refresh(client, cli, grant["refresh_token"]).status_code == 400
    assert refresh(client, cli, renewed["refresh_token"]).status_code == 400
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
    cli = "inspiration-cli"
    invalid = client.get(
        OAUTH + "/authorize",
        params={
            "client_id": cli,
            "redirect_uri": "https://other.example/callback",
            "code_challenge": "a" * 43,
            "code_challenge_method": "S256",
            "response_type": "code",
            "resource": MCP,
        },
    )
    assert invalid.status_code == 400


def test_retired_clients_cannot_register_connect_or_reuse_existing_access(studio):
    client, sessions, ids = studio
    project = ids["project"]
    base = f"/api/v1/projects/{project}/agent"
    assert client.post(OAUTH + "/register", json={}).status_code == 404
    assert client.get("/.well-known/oauth-authorization-server").status_code == 404
    assert client.post(base + "/connection", json={}).status_code == 404
    assert client.post(base + "/tool-invocations", json={}).status_code == 404
    assert client.get(base + "/connection/chatgpt").status_code == 404
    assert client.post(base + "/connection/chatgpt/consent", json={}).status_code == 404
    grant = authorize(client, "inspiration-cli", [project])
    grant_id = client.get(OAUTH + "/connections").json()[0]["id"]
    with sessions.begin() as db:
        db.get(AgentOAuthGrant, UUID(grant_id)).client_id = "retired-client"
    assert client.get(OAUTH + "/connections").json() == []
    assert rpc(client, grant["access_token"], "list_projects").status_code == 401
    for name in ("retired-client", "inspiration-cli"):
        assert refresh(client, name, grant["refresh_token"]).status_code == 400
