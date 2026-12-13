"""Exercise decision repair without recording provider content."""

import pytest
from pydantic import ValidationError

from app.modules.harness import kernel, schemas


def failure_for(step):
    with pytest.raises(ValidationError) as error:
        kernel.ACTION.validate_python(
            {"kind": "plan", "plan": {"summary": "plan", "tasks": [
                {"key": "first", "goal": "make the first shot", **step}
            ]}}
        )
    return str(kernel.decision_feedback(error.value))


def test_invalid_nested_decisions_get_the_actual_path_and_choices():
    marker = "private-provider-response"
    feedback = failure_for({
        "expected_output": "artifact",
        "quality_requirements": {
            "criteria": [{"id": "a", "instruction": "check continuity", "kind": marker}]
        },
    })
    assert "plan.tasks.0.quality_requirements.criteria.0.kind" in feedback
    assert "plan.plan" not in feedback and marker not in feedback
    assert all(kind in feedback for kind in ("visual", "audio", "continuity", "motion"))
    output = failure_for({"output_requirements": {"media_type": marker}})
    assert "output_requirements.media_type" in output and "image" in output
    assert marker not in output
    assert "min_length=1" in failure_for({"key": ""})
    assert schemas.TaskSpec(key="t", goal="test").output_requirements == {
        "duration_tolerance_ms": 250,
    }


def test_validation_errors_never_copy_unexpected_field_names_or_bad_action_tags():
    marker = "provider-private-data"
    for step in ({marker: "ignored"}, {"output_requirements": {marker: "ignored"}}):
        error = failure_for(step)
        assert marker not in error and "extra_forbidden" in error
    with pytest.raises(ValidationError) as error:
        kernel.ACTION.validate_python({"kind": marker})
    feedback = str(kernel.decision_feedback(error.value))
    assert "union_tag_invalid" in feedback and "finish" in feedback
    assert marker not in feedback


def test_simple_reply_uses_a_narrow_instructions_set_only_with_relevant_contracts():
    packet = {"task": {"goal": "sandbox.run"}, "tools": [{"name": "capabilities.discover"}]}
    assert kernel.system_for(packet) == kernel.LIGHT_SYSTEM
    packet["steps"] = [{"receipt": {"tool": "capabilities.discover"}}]
    assert kernel.system_for(packet) == kernel.LIGHT_SYSTEM
    lookup = {**packet, "tools": [*packet["tools"], {"name": "project.browse"}]}
    assert kernel.system_for(lookup) == kernel.LOOKUP_SYSTEM
    discovery = {"receipt": {"tool": "capabilities.discover", "loaded": ["project.browse"]}}
    assert kernel.system_for({**lookup, "steps": [discovery]}) == kernel.FETCH_SYSTEM
    queried = {"receipt": {"tool": "project.browse", "status": "succeeded"}}
    assert kernel.system_for({**lookup, "steps": [discovery, queried]}) == kernel.LOOKUP_SYSTEM
    packet["tools"].append({"name": "memory.propose"})
    assert kernel.system_for(packet) == kernel.MEMORY_SYSTEM
    changed = {**packet, "review_decision": {"decision": "reject_tool"}}
    assert kernel.system_for(changed) == kernel.MEMORY_SYSTEM
    assert kernel.system_for(packet, [{"type": "input_audio"}]) == kernel.SYSTEM
    for key in ("guidance", "dependencies", "project_files", "saved_resources", "sandbox"):
        assert kernel.system_for({**packet, key: ["set"]}) == kernel.SYSTEM
    packet["steps"].append({"receipt": {"tool": "media.generate"}})
    assert kernel.system_for(packet) == kernel.SYSTEM
    assert len(kernel.MEMORY_SYSTEM.encode()) < len(kernel.SYSTEM.encode())


def test_lookup_projection_keeps_grants_and_evidence_without_incidental_contracts():
    browse = {"name": "project.browse", "input_schema": {"required": ["kind"]}}
    loaded = {"receipt": {"tool": "capabilities.discover", "loaded": ["project.browse"]}}
    actual = {"receipt": {"tool": "project.browse", "status": "succeeded", "data": {"items": []}}}
    packet = {
        "task": {"goal": "query", "kind": "agent", "contract": {"metadata": True}},
        "context": {"facts": {"user_decision": ["keep"]}},
        "tools": [{"name": "capabilities.discover"}, browse],
        "policy": {"effects": ["read"]},
        "steps": [loaded, actual],
    }
    view = kernel.decision_packet(packet, kernel.system_for(packet))
    assert view["task"] == {"goal": "query"}
    assert view["steps"] == [actual] and view["tools"] == [browse]
    assert packet["steps"] == [loaded, actual] and len(packet["tools"]) == 2
    assert view["context"] == packet["context"] and view["policy"] == packet["policy"]
    assert kernel.decision_packet(packet, kernel.SYSTEM) is packet


def test_draft_contract_remains_focused_through_review_but_not_for_other_side_effects():
    tools = [{"name": "capabilities.discover"}, {"name": "story.create_novel"}]
    packet = {"task": {"goal": "create"}, "tools": tools}
    assert kernel.system_for(packet) == kernel.DRAFT_SYSTEM
    both = {**packet, "tools": [*tools, {"name": "story.append_chapter"}]}
    assert kernel.system_for(both) == kernel.DRAFT_SYSTEM
    assert kernel.decision_packet(both, kernel.DRAFT_SYSTEM)["tools"] == both["tools"]
    mixed = {**packet, "tools": [*tools, {"name": "memory.propose"}]}
    assert kernel.system_for(mixed) == kernel.DRAFT_SYSTEM
    approval = {
        **mixed,
        "review_decision": {"tool": "story.create_novel", "decision": "approve_tool"},
        "saved_resources": [{"kind": "novel", "name": "First draft"}],
    }
    view = kernel.decision_packet(approval, kernel.system_for(approval))
    assert view["saved_resources"] and view["review_decision"] == approval["review_decision"]
    assert kernel.system_for(approval) == kernel.DRAFT_SYSTEM
    assert kernel.system_for({**packet, "skills": ["pinned"]}) == kernel.SYSTEM
    assert kernel.system_for({**mixed, "tools": [*tools, {"name": "media.generate"}]}) == (
        kernel.SYSTEM
    )


def test_generation_prompts_keep_real_prices_identifiers_and_final_results():
    menu, plan = {"name": "media.models"}, {"name": "media.plan"}
    loaded = {"receipt": {"tool": "capabilities.discover", "loaded": ["media.plan"]}}
    models = {
        "receipt": {"tool": "media.models", "status": "succeeded", "data": {"items": ["A"]}}
    }
    packet = {
        "task": {"goal": "make two clips", "kind": "agent"},
        "tools": [{"name": "capabilities.discover"}, menu, plan],
        "steps": [loaded], "policy": {"effects": ["read"]},
    }
    assert kernel.system_for(packet) == kernel.MODEL_MENU_SYSTEM
    assert kernel.decision_packet(packet, kernel.system_for(packet))["tools"] == [menu]
    failed = {"receipt": {"tool": "media.models", "status": "failed"}}
    assert kernel.system_for({**packet, "steps": [failed]}) != kernel.BATCH_SYSTEM
    proposal = {**packet, "steps": [loaded, models]}
    assert kernel.system_for(proposal) == kernel.BATCH_SYSTEM
    view = kernel.decision_packet(proposal, kernel.system_for(proposal))
    assert view["tools"] == [plan] and view["steps"] == [models]
    assert view["policy"] == packet["policy"]
    receipt = {"receipt": {"tool": "media.plan", "data": {"submitted": False}}}
    quoted = {**packet, "steps": [loaded, models, receipt]}
    assert kernel.system_for(quoted) == kernel.SYSTEM
    done = {**quoted, "child_results": [{"status": "succeeded"}, {"status": "failed"}]}
    assert kernel.system_for(done) == kernel.BATCH_RESULT_SYSTEM
    view = kernel.decision_packet(done, kernel.system_for(done))
    assert view["tools"] == [] and view["steps"] == [receipt]
    assert view["child_results"] == done["child_results"] and len(done["steps"]) == 3
    for key in ("review_decision", "guidance", "dependencies", "skills", "saved_resources"):
        assert kernel.system_for({**done, key: ["other"]}) == kernel.SYSTEM
    assert kernel.system_for({**done, "context": {"references": ["reference"]}}) == kernel.SYSTEM
    assert kernel.system_for({**done, "tools": [menu, {"name": "media.estimate"}]}) == kernel.SYSTEM
    assert kernel.system_for({**proposal, "tools": [menu, {"name": "media.estimate"}]}) == (
        kernel.SYSTEM
    )


def test_file_delivery_coordinator_can_quote_without_weakening_advanced_contracts():
    task = schemas.TaskSpec(
        key="coordinator", goal="make two clips", role="coordinator", expected_output="artifact",
        output_requirements={"media_type": "video", "has_video": True},
    ).model_dump()
    packet = {"task": task, "tools": [{"name": "capabilities.discover"}]}
    assert kernel.system_for(packet) == kernel.MEDIA_ENTRY_SYSTEM
    selection = {**packet, "tools": [*packet["tools"], {"name": "media.models"},
                                       {"name": "media.plan"}]}
    assert kernel.system_for(selection) == kernel.MODEL_MENU_SYSTEM
    assert kernel.system_for({**selection, "scope": ["shot"]}) == kernel.SYSTEM
    for change in (
        {"role": "worker"}, {"references": ["A"]}, {"quality_requirements": {"check": True}},
        {"output_requirements": {"media_type": "video", "duration_ms": 12000}},
    ):
        assert kernel.system_for({**selection, "task": {**task, **change}}) == kernel.SYSTEM


def test_batch_shorthand_can_only_discover_the_offered_catalog(monkeypatch):
    import copy
    import json

    from app.adapters.assist import cloud_llm

    pair = ["media.models", "media.plan"]
    allowed = [*pair, "story.append_shots"]
    menu = {
        "name": "capabilities.discover",
        "input_schema": {"properties": {"names": {"items": {"enum": allowed}}}},
    }
    task = schemas.TaskSpec(
        key="coordinator", goal="two clips", role="coordinator", expected_output="artifact",
        output_requirements={"media_type": "video", "has_video": True},
    ).model_dump()
    packet = {
        "task": task, "policy": {}, "tools": [menu],
        "context": {"history": [{"content": "the last two shots", "trust": "quoted_history"}]},
    }
    initial = copy.deepcopy(packet)
    prepared = kernel.prepare_cloud_prompt(packet)
    assert prepared.system == kernel.MEDIA_ENTRY_SYSTEM
    assert prepared.view["context"] == packet["context"] and prepared.view["tools"] == [menu]
    assert "contract" not in prepared.view["task"] and packet == initial
    usage = {"input_tokens": 120}
    config = {"model": "test", "base_url": "unused", "api_key": "unused"}
    for names in (pair, ["media.plan"]):
        action = {"kind": "outline", "tools": names}
        monkeypatch.setattr(
            cloud_llm, "_chat", lambda *a, data=action, **kw: (json.dumps(data), usage)
        )
        result, tokens = kernel.decide_with_usage("cloud_llm", config, packet, prompt=prepared)
        assert isinstance(result, schemas.ToolAction) and tokens == usage
        assert result.tool == "capabilities.discover" and result.arguments == {"names": pair}
        general = kernel.CloudPrompt(kernel.SYSTEM, prepared.view)
        assert kernel._entry_action(general, action) == action
        for tool in ({**menu, "available": False}, {"name": menu["name"]}):
            other = kernel.prepare_cloud_prompt({**packet, "tools": [tool]})
            assert kernel._entry_action(other, action) == action

    for other in (
        {"edit": {"name": "cut"}}, {"arguments": {}}, {"tools": [*pair, "media.export_timeline"]},
        {"tools": ["story.append_shots", "media.plan"]}, {"tools": ["media.generate"]},
        {"tools": ["media.plan", "project.create_timeline"]}, {"kind": "tool"},
    ):
        action = {"kind": "outline", "tools": pair, **other}
        assert kernel._entry_action(prepared, action) == action
    allowed.remove("media.plan")
    incomplete = kernel.prepare_cloud_prompt(packet)
    action = {"kind": "outline", "tools": pair}
    assert kernel._entry_action(incomplete, action) == action


def test_shot_tool_uses_the_real_directory_then_restores_the_full_edit_contract():
    import copy

    browse = {"name": "project.browse", "input_schema": {"properties": {"parent_id": {}}}}
    update = {"name": "story.update_shots", "input_schema": {"required": ["edits"]}}
    loaded = ["project.browse", "story.update_shots"]
    discover = {"receipt": {"tool": "capabilities.discover", "loaded": loaded}}
    packet = {
        "tools": [{"name": "capabilities.discover"}, update, browse],
        "steps": [discover], "task": {"goal": "read", "expected_output": "reply"},
    }
    initial = copy.deepcopy(packet)
    assert kernel.pending_lookup(packet)
    assert kernel.system_for(packet) == kernel.SHOT_DIRECTORY_SYSTEM
    view = kernel.decision_packet(packet, kernel.system_for(packet))
    tool, = view["tools"]
    assert tool["name"] == "project.browse"
    assert set(tool["input_schema"]["properties"]) == {"kind", "limit"}
    assert tool["input_schema"]["properties"]["kind"]["const"] == "shot"
    assert packet == initial
    extra = {"name": "media.read_timeline"}
    mixed = {**packet, "tools": [*packet["tools"], extra]}
    assert kernel.system_for(mixed) == kernel.SHOT_DIRECTORY_SYSTEM
    assert kernel.system_for({
        **mixed, "steps": [discover, {"receipt": {"tool": extra["name"]}}],
    }) == kernel.SYSTEM
    fetched = {"receipt": {"tool": "project.browse", "status": "succeeded", "data": {
        "kind": "shot", "items": [{"id": "actual", "updated_at": "preserved"}],
    }}}
    packet["steps"].append(fetched)
    assert not kernel.pending_lookup(packet)
    assert kernel.system_for(packet) == kernel.SHOT_EDIT_SYSTEM
    edit = kernel.decision_packet(packet, kernel.system_for(packet))
    assert edit["steps"] == [fetched] and browse in edit["tools"] and update in edit["tools"]
    packet["review_decision"] = {"tool": "story.update_shots", "decision": "reject_tool"}
    assert kernel.system_for(packet) == kernel.SHOT_RESULT_SYSTEM
    assert not kernel.decision_packet(packet, kernel.system_for(packet))["tools"]
    assert kernel.system_for({**packet, "skills": [{"id": "a"}]}) == kernel.SYSTEM
    assert kernel.system_for({**packet, "checkpoint": {"total_links": 2}}) == kernel.SYSTEM
    assert kernel.system_for(packet, [{"type": "video"}]) == kernel.SYSTEM
    packet["tools"].append({"name": "media.generate"})
    assert kernel.system_for(packet) == kernel.SYSTEM


def test_invalid_edit_feedback_supplies_only_declared_keys_and_does_not_grant_export():
    marker = "unknown-provider-input"
    action = {
        "kind": "outline", "tools": ["project.create_timeline", "media.export_timeline"],
        "clips": "recent", "edit": {"name": "Cut"},
    }
    for extra in [
        {"export": {"mute": True, "note": marker}},
        {"edit": {"name": "Cut", marker: "nested"}},
        {marker: "discarded"},
    ]:
        with pytest.raises(ValidationError) as captured:
            kernel.ACTION.validate_python({**action, **extra})
        feedback = str(kernel.decision_feedback(captured.value))
        assert "edit {name, height, aspect_ratio, mute}" in feedback
        assert "export" not in feedback and marker not in feedback
    with pytest.raises(ValidationError) as captured:
        kernel.ACTION.validate_python({"kind": "finish", "message": "OK", marker: "nested"})
    response = str(kernel.decision_feedback(captured.value))
    assert "artifacts" in response and "edit" not in response and marker not in response
    # Only the corrected explicit action, still subject to review, can pass.
    corrected = kernel.ACTION.validate_python({
        **action, "edit": {"name": "Cut", "height": 720, "aspect_ratio": "9:16", "mute": True},
    })
    assert corrected.edit.mute and corrected.edit.aspect_ratio == "9:16"
    assert all(name in kernel.RECENT_VIDEOS_SYSTEM for name in schemas.AssemblyOptions.model_fields)


def test_mixed_directory_reader_can_find_the_shot_editor_without_loading_it_for_lookups():
    import copy

    discover = {
        "name": "capabilities.discover",
        "input_schema": {"properties": {"names": {"items": {"enum": [
            "project.browse", "story.update_shots", "media.read_timeline", "project.create_asset",
        ]}}}},
    }
    browse = {"name": "project.browse"}
    timeline = {"name": "media.read_timeline"}
    steps = [{"receipt": {"tool": discover["name"], "loaded": [browse["name"], timeline["name"]]}}]
    packet = {
        "tools": [discover, browse, timeline],
        "steps": steps, "task": {"goal": "Find shots", "expected_output": "reply"},
    }
    copy_before = copy.deepcopy(packet)
    assert kernel.pending_lookup(packet)
    assert kernel.system_for(packet) == kernel.BROWSE_CHOICE_SYSTEM
    view = kernel.decision_packet(packet, kernel.system_for(packet))
    assert [tool["name"] for tool in view["tools"]] == [t["name"] for t in packet["tools"]]
    assert view["steps"] == [] and packet == copy_before
    choices = view["tools"][0]["input_schema"]["properties"]["names"]["items"]["enum"]
    assert choices == ["project.browse", "story.update_shots", "media.read_timeline"]
    index = {"receipt": {"tool": discover["name"], "loaded": [], "data": ["project.create_asset"]}}
    for active in ([discover, browse], packet["tools"]):
        extended = {**packet, "tools": active, "steps": [*steps, index]}
        if timeline not in active:
            extended["steps"].insert(1, {"receipt": {
                "tool": browse["name"], "status": "succeeded", "data": {"kind": "shot"},
            }})
        assert kernel.system_for(extended) == kernel.SYSTEM
        assert kernel.decision_packet(extended, kernel.SYSTEM) is extended
    assert kernel.system_for({**packet, "tools": [discover, browse]}) == kernel.FETCH_SYSTEM
    other = {"receipt": {"tool": "media.read_timeline", "status": "succeeded", "data": {}}}
    assert kernel.system_for({**packet, "steps": [*steps, other]}) == kernel.SYSTEM

    shot = {"receipt": {"tool": "project.browse", "status": "succeeded", "data": {
        "kind": "shot", "items": [{"name": "One", "id": "actual"}],
    }}}
    packet["steps"] = [*steps, shot]
    assert not kernel.pending_lookup(packet)
    assert kernel.system_for({**packet, "tools": [discover, browse]}) == kernel.BROWSE_CHOICE_SYSTEM
    assert kernel.decision_packet(packet, kernel.system_for(packet))["steps"] == [shot]
    assert kernel.system_for({
        **packet, "tools": [*packet["tools"], {"name": "story.update_shots"}],
    }) == kernel.SHOT_EDIT_SYSTEM
    discover["input_schema"]["properties"]["names"]["items"]["enum"].remove("story.update_shots")
    assert kernel.system_for(packet) == kernel.SYSTEM
