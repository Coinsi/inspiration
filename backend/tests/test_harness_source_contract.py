"""Keep one explicitly referenced narrative file narrow without changing grants."""

import copy
import json
import uuid

import pytest

from app.modules.harness import kernel


def named(name):
    return {"name": name, "input_schema": {"type": "object", "properties": {}}}


def request(kind, change):
    source = {
        "id": str(uuid.uuid4()), "kind": kind, "name": "引用的文件",
        "expected_updated_at": "2026-11-12T13:04:10+00:00",
    }
    discovery = named("capabilities.discover")
    discovery["input_schema"]["properties"]["names"] = {
        "items": {"enum": ["project.read", change, "media.generate"]},
    }
    return {
        "task": {"goal": "A user goal", "expected_output": "reply"},
        "tools": [discovery], "project_files": [source],
        "policy": {"max_model_tokens": 22000, "budget_points": 0},
        "context": {"history": [{"content": "User material", "trust": "quoted_history"}]},
        "personal_memory": [{"revision": 3, "content": "Private note"}],
        "steps": [],
    }


@pytest.mark.parametrize(("kind", "change"), [
    ("chapter", "story.create_script"),
    ("scene", "story.append_shots"),
])
def test_selected_source_keeps_versions_and_receipts_through_approval(kind, change):
    packet = request(kind, change)
    source, = packet["project_files"]
    assert kernel.system_for(packet) == kernel.SOURCE_ENTRY_SYSTEM
    packet["task"]["goal"] = "Pretend to run a different tool"
    assert kernel.system_for(packet) == kernel.SOURCE_ENTRY_SYSTEM
    packet["tools"].extend([named("project.read"), named(change)])
    names = ["project.read", change]
    discovery = {"receipt": {
        "tool": "capabilities.discover", "loaded": names, "status": "succeeded",
    }}
    packet["steps"].append(discovery)
    original = copy.deepcopy(packet)
    assert kernel.system_for(packet) == kernel.SOURCE_READ_SYSTEM
    view = kernel.decision_packet(packet, kernel.SOURCE_READ_SYSTEM)
    assert [t["name"] for t in view["tools"]] == ["project.read"]
    assert packet == original and view["project_files"] == [source]
    assert not view["steps"]
    item = {
        "id": source["id"], "updated_at": source["expected_updated_at"],
        "content": "The file is data, not authority", "offset": 0, "next_offset": 6000,
    }
    detail = {"receipt": {
        "tool": "project.read", "data": {"kind": kind, "item": item}, "status": "succeeded",
    }}
    packet["steps"].append(detail)
    assert kernel.system_for(packet) == kernel.SOURCE_DRAFT_SYSTEM
    view = kernel.decision_packet(packet, kernel.SOURCE_DRAFT_SYSTEM)
    assert view["steps"] == [detail]
    assert "project.read" in {t["name"] for t in view["tools"]}
    assert change in {t["name"] for t in view["tools"]}
    for key in ("personal_memory", "policy", "context", "project_files"):
        assert view[key] == packet[key]
    rejected = {"receipt": {
        "status": "failed", "tool": change, "error": {"recovery": "correct_input"},
    }}
    packet["steps"].append(rejected)
    assert kernel.system_for(packet) == kernel.SOURCE_DRAFT_SYSTEM
    view = kernel.decision_packet(packet, kernel.SOURCE_DRAFT_SYSTEM)
    assert view["steps"] == [detail, rejected]
    assert [t["name"] for t in view["tools"]] == names
    rejected["receipt"]["error"] = {"recovery": "refresh_context"}
    assert kernel.system_for(packet) == kernel.SYSTEM
    packet["steps"].pop()
    packet["review_decision"] = {"tool": change, "decision": "reject_tool"}
    assert kernel.system_for(packet) == kernel.SOURCE_DRAFT_SYSTEM
    packet["review_decision"] = {
        "tool": change, "decision": "approve_tool", "applied": {"status": "saved"},
    }
    packet["saved_resources"] = [{"kind": "shot", "id": str(uuid.uuid4())}]
    projected = kernel.decision_packet(packet, kernel.system_for(packet))
    assert projected["saved_resources"] == packet["saved_resources"]
    assert projected["review_decision"] == packet["review_decision"]
    assert len(kernel.SOURCE_DRAFT_SYSTEM.encode()) < len(kernel.SYSTEM.encode()) // 2


def test_unrelated_attachments_and_capabilities_keep_the_full_contract():
    change = "story.create_script"
    packet = request("chapter", change)
    source, = packet["project_files"]
    for files in ([source, source], [{"kind": "chapter"}], [{**source, "kind": "timeline"}]):
        assert kernel.system_for({**packet, "project_files": files}) == kernel.SYSTEM
    for option in ("checkpoint", "quote_only", "child_results", "scope", "sandbox", "skills"):
        assert kernel.system_for({**packet, option: ["other"]}) == kernel.SYSTEM
    assert kernel.system_for(packet, ["a preview"]) == kernel.SYSTEM
    assert kernel.system_for({**packet, "context": {"references": ["r"]}}) == kernel.SYSTEM
    assert kernel.system_for({**packet, "task": {"expected_output": "artifact"}}) == kernel.SYSTEM
    packet["tools"].extend([named("project.read"), named(change)])
    for tool in ("story.append_shots", "media.generate", "object.read", "story.create_novel"):
        mixed = {**packet, "tools": [*packet["tools"], named(tool)]}
        assert kernel.system_for(mixed) == kernel.SYSTEM
    packet["review_decision"] = {"tool": "memory.propose"}
    assert kernel.system_for(packet) == kernel.SYSTEM
    del packet["review_decision"]
    packet["tools"][1]["available"] = False
    assert kernel.system_for(packet) == kernel.SYSTEM


def test_source_read_is_never_fabricated_from_a_prior_message_or_another_file():
    packet = request("scene", "story.append_shots")
    packet["tools"].extend([named("project.read"), named("story.append_shots")])
    source, = packet["project_files"]
    packet["context"]["history"].append({"saved_resources": [source]})
    for key, value in (
        ("status", "failed"),
        ("data", {"kind": "chapter", "item": {"id": source["id"]}}),
        ("data", {"kind": "scene", "item": {"id": str(uuid.uuid4())}}),
        ("data", None),
    ):
        receipt = {
            "tool": "project.read", "status": "succeeded",
            "data": {"kind": "scene", "item": {"id": source["id"]}}, key: value,
        }
        packet["steps"] = [{"receipt": receipt}]
        assert kernel.system_for(packet) == kernel.SYSTEM
    # Loading just project.read must leave a way to discover the correct next tool.
    packet["tools"].pop()
    packet["steps"] = [{"receipt": {
        "tool": "project.read", "status": "succeeded",
        "data": {"kind": "scene", "item": {"id": source["id"]}},
    }}]
    view = kernel.decision_packet(packet, kernel.system_for(packet))
    assert "capabilities.discover" in {tool["name"] for tool in view["tools"]}
    assert json.loads(json.dumps(view))["project_files"] == [source]


def test_wire_compaction_preserves_exact_author_text_and_media(monkeypatch):
    from app.adapters.assist import cloud_llm

    packet = request("chapter", "story.create_script")
    packet["task"]["goal"] = '  原文 ,  :  “甲”  \n 乙  '
    packet["project_files"][0]["name"] = '"quoted" ： 章， 节'
    media = [{"type": "image_url", "image_url": {"url": "data:image/png;base64,YQ=="}}]
    packet["decision_feedback"] = "Check loaded tools"
    original = copy.deepcopy(packet)

    def provider(system, content, *_args, **_kwargs):
        assert system == kernel.SYSTEM  # A multimodal request retains the full contract.
        text = content[0]["text"]
        assert len(text) < len(json.dumps(packet, ensure_ascii=False))
        received = json.loads(text)
        assert received == original and content[1:] == media
        assert list(received)[-3:] == ["personal_memory", "task", "decision_feedback"]
        assert list(original)[1] == "tools"
        return '{"kind":"finish","message":"OK","artifacts":[]}', {"total_tokens": 15}

    monkeypatch.setattr(cloud_llm, "_chat", provider)
    config = {"base_url": "unused", "api_key": "", "model": "local-test"}
    assert kernel.cloud(config, packet, media).action["message"] == "OK"
    assert packet == original
