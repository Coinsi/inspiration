"""Public discovery, versioned task handoff and remote review share production entry points."""

import json
import uuid
from datetime import UTC, datetime
from pathlib import Path

from app.models.agent import AgentRun
from app.models.narrative import Scene
from app.models.shot import Shot
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def test_method_catalogues_share_ids_but_render_the_requested_language(studio):  # noqa: F811
    client, _, ids = studio
    cli = Path(__file__).resolve().parents[2] / "cli"
    records = {}
    for locale, tag, filename in (
        ("en", "en-GB", "catalogue.en.json"),
        ("zh", "zh-CN", "catalogue.json"),
    ):
        headers = {"Accept-Language": tag}
        directory = client.get("/api/v1/creative-methods", headers=headers)
        assert directory.headers["Content-Language"].split("-")[0] == locale
        assert "accept-language" in directory.headers["Vary"].lower()
        records[locale] = directory.json()
        assert records[locale] == json.loads((cli / filename).read_text(encoding="utf-8"))
        method = records[locale][0]
        assert (
            client.get("/api/v1/creative-methods/" + method["id"], headers=headers).json() == method
        )
        templates = client.get(
            f"/api/v1/projects/{ids['project']}/skills/templates?include_methods=true",
            headers=headers,
        ).json()
        assert templates[0]["instructions"] == method["instructions"]
    linked = client.get(
        "/api/v1/creative-methods/shot-continuity?lang=en", headers={"Accept-Language": "zh"}
    )
    assert linked.headers["Content-Language"] == "en-US" and linked.json() == records["en"][0]
    for en, zh in zip(records["en"], records["zh"], strict=True):
        assert (en["id"], en["revision"], en["required_tools"]) == (
            zh["id"],
            zh["revision"],
            zh["required_tools"],
        )
        assert en["name"] != zh["name"] and en["example"]["rows"] != zh["example"]["rows"]


def test_method_runs_freeze_instructions_and_require_real_objects(studio):  # noqa: F811
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    catalog = client.get("/api/v1/creative-methods").json()
    method = next(m for m in catalog if m["id"] == "shot-continuity")
    assert client.get("/api/v1/creative-methods/unknown").status_code == 404
    template = client.get(root + "/skills/templates?include_methods=true").json()[0]
    assert (
        template["method_id"] == method["id"] and template["instructions"] == method["instructions"]
    )
    assert "method_id" not in client.get(root + "/skills/templates").json()[0]
    with sessions.begin() as db:
        first = db.get(Shot, uuid.UUID(ids["shot"]))
        second = Shot(
            project_id=first.project_id,
            scene_id=first.scene_id,
            code="SH-2",
            ordinal=2,
            title="Close-up",
        )
        db.add(second)
        db.flush()
        other_shot = str(second.id)
    data = {
        "goal": method["goal"],
        "engine": "mock",
        "scope": [{"target_type": "shot", "target_id": ids["shot"]}],
        "method": {"id": method["id"], "revision": method["revision"]},
        "request_key": str(uuid.uuid4()),
    }
    assert client.post(root + "/agent/runs", json=data).status_code == 422
    data["scope"].append({"target_type": "shot", "target_id": other_shot})
    assert (
        client.post(
            root + "/agent/runs", json={**data, "method": {**data["method"], "revision": 99}}
        ).status_code
        == 409
    )
    run = post_ok(client, root + "/agent/runs", data)
    assert post_ok(client, root + "/agent/runs", data)["id"] == run["id"]
    assert (
        client.post(root + "/agent/runs", json={**data, "goal": "another goal"}).status_code == 409
    )
    with sessions() as db:
        snapshot = db.get(AgentRun, uuid.UUID(run["id"])).skill_snapshot[0]
        assert snapshot["instructions"] == method["instructions"]
        assert snapshot["revision"] == method["revision"] and snapshot["method_id"] == method["id"]


def test_add_example_once_and_preserve_creator_edits(studio):  # noqa: F811
    client, sessions, ids = studio
    endpoint = f"/api/v1/projects/{ids['project']}/creative-methods/shot-continuity/example"
    first = post_ok(client, endpoint, {})
    assert len(first["shot_ids"]) == 2
    with sessions.begin() as db:
        shot = db.get(Shot, uuid.UUID(first["shot_ids"][0]))
        assert "左手" in shot.description
        shot.description = "导演已经修订"
    assert post_ok(client, endpoint, {}) == first
    with sessions() as db:
        assert db.get(Shot, uuid.UUID(first["shot_ids"][0])).description == "导演已经修订"


def test_remote_storyboard_pagination(studio):  # noqa: F811
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    with sessions.begin() as db:
        first = db.get(Shot, uuid.UUID(ids["shot"]))
        first_scene = db.get(Scene, first.scene_id)
        second = Scene(
            project_id=first.project_id, script_id=first_scene.script_id,
            code="SC-02", title="Second scene", ordinal=first_scene.ordinal + 1,
        )
        db.add(second)
        db.flush()
        for number in reversed(range(2, 121)):
            db.add(Shot(
                project_id=first.project_id, code=f"SH-{number}", title=str(number),
                scene_id=first.scene_id if number <= 60 else second.id,
                ordinal=number if number <= 60 else number - 60,
            ))
        db.add(Shot(
            project_id=first.project_id, scene_id=second.id, ordinal=2, code="REMOVED",
            deleted_at=datetime.now(UTC),
        ))
        second_id = str(second.id)
    key = post_ok(client, root + "/agent/connection", {})["token"]
    headers = {"Authorization": "Bearer " + key, "Accept": "application/json, text/event-stream"}

    def rpc(method, params):
        response = client.post(
            root + "/mcp", headers=headers,
            json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
        )
        assert response.status_code == 200, response.text
        return response.json()["result"]

    assert "list_shots" in {row["name"] for row in rpc("tools/list", {})["tools"]}

    def page(**arguments):
        result = rpc("tools/call", {"name": "list_shots", "arguments": arguments})
        assert not result.get("isError"), result
        return result["structuredContent"]

    codes = []
    offset = 0
    for expected_next in (50, 100, None):
        result = page(offset=offset)
        codes.extend(row["code"] for row in result["items"])
        offset = result["next_offset"]
        assert offset == expected_next
    assert codes == [f"SH-{i}" for i in range(1, 121)]
    second_page = page(scene_id=second_id, limit=100)
    assert [row["ordinal"] for row in second_page["items"]] == list(range(1, 61))
    assert second_page["next_offset"] is None
    assert page(scene_id=str(uuid.uuid4())) == {"items": [], "next_offset": None}


def test_remote_mcp_reads_proposes_and_returns_web_review(studio):  # noqa: F811
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    path = root + "/mcp"
    assert client.post(path, json={}).status_code == 401
    assert client.get(root + "/agent/connection").json()["active"] is False
    key = post_ok(client, root + "/agent/connection", {})["token"]
    headers = {
        "Authorization": "Bearer " + key,
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
    }
    packet = {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
    reply = client.post(path, headers=headers, json=packet)
    assert reply.status_code == 200, reply.text
    assert "check_connection" in {tool["name"] for tool in reply.json()["result"]["tools"]}

    def call(name, args):
        result = client.post(
            path,
            headers=headers,
            json={**packet, "method": "tools/call", "params": {"name": name, "arguments": args}},
        ).json()["result"]
        assert not result.get("isError"), result
        if "structuredContent" in result:
            return result["structuredContent"]
        return json.loads(result["content"][0]["text"])

    assert call("check_connection", {})["project_id"] == ids["project"]
    assert client.get(root + "/agent/connection").json()["last_used_at"]
    assert (
        call("read_creative_method", {"method_id": "shot-continuity", "revision": 1})["target"]
        == "shot"
    )
    proposed = {
        "tool": "object.propose_edit",
        "arguments": {
            "target_type": "shot",
            "target_id": ids["shot"],
            "summary": "镜头连续性",
            "ops": [{"op": "set_field", "field": "title", "value": "雨巷特写"}],
        },
        "request_key": str(uuid.uuid4()),
    }
    result = call("invoke_creative_tool", proposed)
    run = result["run"]
    assert result["review_path"] == f"/projects/{ids['project']}/agent?run={run['id']}"
    assert call("invoke_creative_tool", proposed)["run"]["id"] == run["id"]
    decision = root + f"/agent/runs/{run['id']}/steps/{run['steps'][0]['id']}/decision"
    assert client.post(decision, headers=headers, json={"action": "approve"}).status_code == 401
    assert (
        client.post(
            f"/api/v1/projects/{ids['other']}/mcp", headers=headers, json=packet
        ).status_code
        == 401
    )
    with sessions() as db:
        assert db.get(Shot, uuid.UUID(ids["shot"])).title == "Test shot"
    post_ok(client, decision, {"action": "approve"})
    assert call("read_creative_run", {"run_id": run["id"]})["status"] == "succeeded"
    with sessions() as db:
        assert db.get(Shot, uuid.UUID(ids["shot"])).title == "雨巷特写"
    rotated = post_ok(client, root + "/agent/connection", {})["token"]
    assert client.post(path, headers=headers, json=packet).status_code == 401
    assert client.delete(root + "/agent/connection").status_code == 204
    assert (
        client.post(
            path, headers={**headers, "Authorization": "Bearer " + rotated}, json=packet
        ).status_code
        == 401
    )
