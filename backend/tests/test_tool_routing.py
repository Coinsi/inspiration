"""Fixed-version skill routing, discovery at scale, and external grant boundaries."""

# ruff: noqa: F811
import uuid
from dataclasses import replace

import pytest
from sqlalchemy import select

from app.core.config import settings
from app.models.conversation import ConversationMessage
from app.models.harness import ProductionTask
from app.models.shot import Shot
from app.modules.agent import governance
from app.modules.harness import discovery, kernel, runtime
from app.modules.tools import capabilities, registry
from app.modules.tools.contracts import ToolContext
from tests.test_agent_authoring import Author
from tests.test_creative import act, create, document
from tests.test_harness_conversation import isolated_kernel  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401


def _enable(studio, **draft):
    client, _, ids = studio
    ident = create(client, ids["user"], document(**draft))
    act(client, ids["user"], ident, "enable", mode="collection")
    return ident


def _discover(user, **args):
    return user.action(kind="tool", tool="capabilities.discover", arguments=args)


def _view(user):
    return kernel.prepare_cloud_prompt(user.packets[-1]).view


def _state(user, tid):
    with user.sessions() as db:
        return db.get(ProductionTask, tid).state


def test_only_live_dependencies_and_same_name_skills_are_distinguishable(studio, monkeypatch):
    common = {"title": "分镜助手", "description": "镜头构图" * 60}
    ids = [
        _enable(
            studio, title=common["title"], description=common["description"] + use,
            body="私有正文" + use, required_tools=[tool],
        )
        for use, tool in (
            ("现场实拍", "project.browse"), ("网上找案例", "web.search"),
            ("对白检索", "project.search_text"),
        )
    ]
    monkeypatch.setattr(settings, "web_research_enabled", False)
    user = Author(studio, monkeypatch, content="帮我做对白检索")
    tid = _discover(user, names=["skill.load", "skill.read_file"])
    offered = _view(user)["skills"]
    assert [s["id"] for s in offered] == [ids[2], ids[0]]
    assert offered[0]["description"].endswith("对白检索")
    assert offered[0]["required_tools"] == ["project.search_text"]
    assert "私有正文" not in str(offered)
    trace = _state(user, tid)["skill_routing"]
    assert next(s for s in trace if s["id"] == ids[1])["unavailable_tools"] == ["web.search"]
    user.action(kind="tool", tool="skill.load", arguments={"id": ids[1]})
    state = _state(user, tid)
    assert not state.get("matched_skills") and state.get("decision_feedback")
    user.action(kind="tool", tool="skill.read_file", arguments={"id": ids[2], "path": "SKILL.md"})
    state = _state(user, tid)
    assert [s["id"] for s in state["matched_skills"]] == [ids[2]]
    assert state["skill_reads"][-1]["revision"] == 1


def test_explicit_skill_includes_body_and_surfaces_missing_dependency(studio, monkeypatch):
    ident = _enable(studio, body="固定说明，仅供参考", required_tools=["web.search"])
    other = _enable(studio, title="另一项")
    monkeypatch.setattr(settings, "web_research_enabled", False)
    user = Author(studio, monkeypatch, skills=[{"id": ident, "revision": 1}])
    with user.sessions() as db:
        context = db.get(ConversationMessage, user.message_id).context
        assert "applied_skills" not in context and context["selected_skills"][0]["id"] == ident
    tid = _discover(user, names=["skill.load", "web.search"])
    (selected,) = _view(user)["skills"]
    assert selected["instructions"] == "固定说明，仅供参考"
    assert not selected["optional"] and other not in str(selected)
    assert selected["unavailable_tools"] == ["web.search"]
    assert _state(user, tid)["loaded_tools"] == ["skill.load"]


def test_task_without_readers_cannot_receive_selected_body_inline(studio, monkeypatch):
    ident = _enable(studio, title="拍摄说明", body="只在授权任务中提供本段规格")
    user = Author(studio, monkeypatch, skills=[{"id": ident, "revision": 1}])
    with user.sessions() as db:
        task = db.scalar(select(ProductionTask).filter_by(run_id=user.run_id))
        task.specification = {**task.specification, "allowed_tools": ["project.overview"]}
        db.commit()
    tid = _discover(user, names=["skill.load", "project.overview"])
    assert not _view(user).get("skills")
    assert "只在授权任务中提供本段规格" not in str(user.packets[-1])
    state = _state(user, tid)
    assert state["loaded_tools"] == ["project.overview"]
    assert state["skill_routing"][0]["status"] == "no_reader"


def test_empty_page_is_not_a_match_and_excerpt_is_distinct_from_full_read(studio, monkeypatch):
    key = _enable(studio, body="三段五秒，比例 16:9。")
    user = Author(studio, monkeypatch)
    tid = _discover(user, names=["skill.load", "skill.read_file"])
    args = {"id": key, "path": "SKILL.md"}
    user.action(kind="tool", tool="skill.read_file", arguments={**args, "offset": 999})
    state = _state(user, tid)
    assert not state.get("matched_skills") and not state.get("skill_reads")
    user.action(kind="tool", tool="skill.read_file", arguments={**args, "limit": 3})
    user.action(kind="tool", tool="skill.load", arguments={"id": key})
    assert _state(user, tid)["skill_routing"][0]["status"] == "excerpt"
    _discover(user, names=["project.overview"])
    assert _state(user, tid)["skill_routing"][0]["status"] == "read"


def test_read_only_quote_can_read_long_selected_spec_and_never_dispatch(studio, monkeypatch):
    body = "只按三段五秒的成片报价。" + ("不要额外收费。" * 2000)
    key = _enable(studio, title="短片报价", body=body, required_tools=["media.quote"])
    user = Author(
        studio, monkeypatch, skills=[{"id": key, "revision": 1}],
        content="按所选技能里的规格，给这条视频只报价，不生成",
    )
    tid = _discover(user, names=["skill.load", "skill.read_file", "media.quote", "media.generate"])
    packet = _view(user)
    assert packet["quote_only"] and "三段五秒" in packet["skills"][0]["instructions"]
    assert packet["skills"][0]["next_offset"] < len(body)
    assert set(_state(user, tid)["loaded_tools"]) == {
        "skill.load", "skill.read_file", "media.quote",
    }
    user.action(kind="tool", tool="skill.load", arguments={"id": key})
    state = _state(user, tid)
    data = state["steps"][-1]["receipt"]["data"]
    offset = data["next_offset"]
    assert data["instructions"] == body[:offset] and data["total"] == len(body)
    user.action(
        kind="tool", tool="skill.read_file",
        arguments={"id": key, "path": "SKILL.md", "offset": offset, "limit": 200},
    )
    state = _state(user, tid)
    assert state["steps"][-1]["receipt"]["data"]["content"] == body[offset:offset + 200]
    assert [r["offset"] for r in state["skill_reads"]] == [0, offset]
    assert not state.get("matched_skills")


def test_only_two_automatic_skills_per_task_even_by_direct_file_read(studio, monkeypatch):
    ids = [_enable(studio, title=f"拍摄技巧{i}") for i in range(3)]
    user = Author(studio, monkeypatch)
    tid = _discover(user, names=["skill.load", "skill.read_file"])
    for ident in ids[:2]:
        user.action(kind="tool", tool="skill.load", arguments={"id": ident})
    user.action(kind="tool", tool="skill.read_file", arguments={"id": ids[2], "path": "SKILL.md"})
    state = _state(user, tid)
    assert len(_view(user)["skills"]) == 2
    assert state.get("decision_feedback") and [s["id"] for s in state["matched_skills"]] == ids[:2]


@pytest.fixture
def plugins(monkeypatch):
    for mod, key in ((registry, "CATALOG"), (registry, "_HANDLERS"), (capabilities, "_POLICIES")):
        monkeypatch.setattr(mod, key, dict(getattr(mod, key)))

    def register(name, description, has_policy=True):
        base = registry.CATALOG["project.overview"]
        registry.register(
            replace(base, name=name, description=description),
            lambda *_: pytest.fail("Discovery or external calls executed an extension"),
        )
        if has_policy:
            capabilities.register_contract(name, capabilities.policy_for("project.overview"))

    return register


def test_large_catalog_reaches_the_end_and_loads_by_name(studio, monkeypatch, plugins):
    for i in range(550):
        plugins(f"zz.tool{i:03}", "底片冲洗" if i == 549 else "其他内容" * 90)
    plugins("zz.blocked", "底片冲洗", has_policy=False)
    user = Author(studio, monkeypatch, content="查看底片冲洗")
    tid = _discover(user)
    menu = user.packets[-1]["tools"][0]["input_schema"]["properties"]
    assert "query" in menu and "enum" not in menu["names"]["items"]
    state = _state(user, tid)
    first = state["steps"][-1]["receipt"]
    assert first["total"] >= 550 and first["next_offset"] == discovery.PAGE_SIZE
    assert not state["loaded_tools"] and not first.get("truncated")
    _discover(user, offset=first["total"] - 1)
    assert _view(user)["steps"][-1]["receipt"]["next_offset"] == discovery.PAGE_SIZE
    last = _state(user, tid)["steps"][-1]["receipt"]
    assert last["data"][0]["name"] == "zz.tool549" and last["next_offset"] is None
    _discover(user, query="底片冲洗")
    found = _state(user, tid)["steps"][-1]["receipt"]
    assert found["total"] == 1 and found["data"][0]["name"] == "zz.tool549"
    assert not found["loaded"] and not found["data"][0]["charges"]
    _discover(user, names=["zz.tool549"])
    assert _state(user, tid)["loaded_tools"] == ["zz.tool549"]
    _discover(user, query="报价", limit=1)
    assert "zz.tool549" in {tool["name"] for tool in _view(user)["tools"]}
    assert _state(user, tid)["steps"][-1]["receipt"]["data"][0]["name"] == "media.quote"


def test_every_page_fits_receipt_and_has_stable_order(plugins):
    for i in range(550):
        plugins(f"zz.demo{i:03}", "道具" * 800)
    entries = {
        item.name: (item, reason) for item, reason in capabilities.tool_index(
            ctx=None, context=ToolContext(), read_only=True
        ) if item.name.startswith("zz.demo")
    }
    offset, names = 0, []
    while offset is not None:
        data, meta = discovery.page(entries, {"limit": 32, "offset": offset})
        assert not runtime._trim_receipt({"data": data, **meta}).get("truncated")
        names.extend(item["name"] for item in data)
        offset = meta["next_offset"]
    assert len(names) == 550 and names == sorted(entries)


@pytest.mark.parametrize("args", [
    {"limit": True}, {"offset": False}, {"limit": 33}, {"offset": -1},
    {"query": "a" * 161}, {"names": ["skill.load"], "query": "x"}, {"extra": {}},
])
def test_invalid_query_shapes(args):
    assert not discovery.valid(args)


def test_external_grants_do_not_publish_plugins_or_internal_mutations(studio, plugins):
    client, _, ids = studio
    plugins("ext.hidden", "not external")
    public = {tool["name"] for tool in governance.catalogue(public=True)}
    assert public == governance.PUBLIC_TOOLS
    path = f"/api/v1/projects/{ids['project']}/agent/tool-invocations"
    for name in ("ext.hidden", "media.generate", "engineering.propose", "memory.search"):
        assert name not in public
        assert client.post(path, json={"tool": name, "arguments": {}}).status_code == 422


def test_external_approval_rechecks_frozen_tool(studio, monkeypatch):
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}/agent"
    name = "object.propose_edit"
    response = client.post(f"{root}/tool-invocations", json={
        "tool": name, "request_key": str(uuid.uuid4()), "arguments": {
            "target_type": "shot", "target_id": ids["shot"], "summary": "修改镜头",
            "ops": [{"op": "set_field", "field": "title", "value": "新镜头"}],
        },
    })
    assert response.status_code == 200
    run = response.json()["run"]
    current = registry.CATALOG[name]
    monkeypatch.setitem(registry.CATALOG, name, replace(current, version=current.version + 1))
    path = f"{root}/runs/{run['id']}/steps/{run['steps'][0]['id']}/decision"
    assert client.post(path, json={"action": "approve"}).status_code == 409
    with sessions() as db:
        assert db.get(Shot, uuid.UUID(ids["shot"])).title == "Test shot"


def test_admin_attempts_report_grants_and_reads_without_private_content(studio, monkeypatch):
    from app.modules.admin import trace

    ident = _enable(studio, title="私有名字", body="私有正文", required_tools=["web.search"])
    monkeypatch.setattr(settings, "web_research_enabled", False)
    user = Author(studio, monkeypatch, content="私有内容", skills=[{"id": ident, "revision": 1}])
    tid = _discover(user, names=["skill.load", "web.search"])
    user.action(kind="tool", tool="skill.load", arguments={"id": ident})
    with user.sessions() as db:
        rows = trace.attempts(db, user.run_id, tid, 0, 10)["items"]
        assert not trace.attempts(db, uuid.uuid4(), tid, 0, 10)["items"]
    assert "私有" not in str(rows)
    assert rows[-1]["loaded"] == ["skill.load"] and rows[-1]["results"] >= 1
    assert rows[-1]["skill_route"][0]["missing"] == ["web.search"]
    assert rows[0]["skill_route"][0] == {
        "id": ident, "origin": "selected", "position": 1, "revision": 1,
        "status": "read", "missing": [],
    }


def test_optional_documents_are_not_raw_media_attachments():
    from app.core.errors import Forbidden
    from app.modules.harness import media_tools

    pin = {"id": str(uuid.uuid4()), "revision": 1}
    args = media_tools.GenerateArgs(provider="mock", prompt="场景", skills=[pin])
    ctx = ToolContext(skill_snapshot=[{**pin, "optional": True}])
    with pytest.raises(Forbidden):
        media_tools._create_request(ctx, args, uuid.uuid4())
    ctx.skill_snapshot = [pin]
    assert media_tools._create_request(ctx, args, uuid.uuid4()).skills == args.skills


@pytest.mark.parametrize("name", ["media.plan", "media.quote"])
def test_inflight_read_only_video_contracts_accept_only_the_timing_extension(name):
    from copy import deepcopy

    from app.core.errors import Conflict
    from app.modules.harness import plan_contracts as contracts

    cap = capabilities.get_capability(name)
    old = deepcopy(cap.input_schema)
    for key in ("min_duration_ms", "max_duration_ms"):
        old["$defs"]["Item"]["properties"].pop(key)
    previous = {**contracts.snapshot(cap), "input_schema_hash": contracts._digest(old)}
    frozen = {"contract_version": contracts.CONTRACT_VERSION, "tool_contracts": {name: previous}}
    assert contracts.assert_frozen_tool(name, frozen).version == previous["version"]
    previous["version"] += 1
    with pytest.raises(Conflict):
        contracts.assert_frozen_tool(name, frozen)
    previous["version"] -= 1
    previous["policy"]["permissions"] = []
    with pytest.raises(Conflict):
        contracts.assert_frozen_tool(name, frozen)
