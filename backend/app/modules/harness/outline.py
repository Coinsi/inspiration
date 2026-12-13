"""Ordered, individually reviewed project changes inside a chat coordinator.

An outline is a cursor, not an execution grant. It contains no tool arguments
or permission to write. Only an actual user approval can advance the cursor.
"""

import copy
import uuid

from app.core.errors import Conflict
from app.core.localization import msg
from app.modules.harness import assembly, schemas
from app.modules.tools import capabilities

MEDIA = "media.plan"
DRAFTS = frozenset({
    "story.create_novel", "story.append_chapter", "story.create_script", "story.append_shots",
    "project.create_asset", "project.create_setting", "project.save_prompt",
})
READS = frozenset({
    "capabilities.discover", "project.browse", "project.read", "project.overview",
    "memory.search", "production.read_history", "production.read_result",
    "project.search_text", "project.read_context",
})
SOURCES = {
    ("story.create_novel", "story.append_chapter"): ("novel", "novel_id"),
    ("story.create_novel", "story.create_script"): ("chapter", "source_chapter_id"),
    ("story.append_chapter", "story.create_script"): ("chapter", "source_chapter_id"),
    ("story.create_script", "story.append_shots"): ("scene", "scene_id"),
    ("story.append_shots", MEDIA): ("shot", None),
}


def current(outline):
    index = outline["index"]
    return outline["tools"][index] if index < len(outline["tools"]) else None


def names(outline):
    target = current(outline)
    if target == MEDIA:
        return ["media.models", MEDIA]
    if outline.get("sources"):
        return ["project.read", target]
    return [target] if target else []


def review_tools(spec):
    requirements = spec.get("quality_requirements") or {}
    if requirements.get("criteria") or requirements.get("require_human_review"):
        return ["media.inspect", "quality.check"]
    return []


def _invalid():
    from app.modules.harness.runtime import DecisionCorrection

    return DecisionCorrection(msg("harness.invalidOutline"))


def begin(
    ctx, context, run, task, state, tools, edit=None, *, db=None, storyboard=None, clips=None,
):
    from app.modules.harness.plan_contracts import CONTRACT_VERSION, snapshot

    if clips:
        if (
            clips != "recent" or storyboard or db is None
            or tools not in ([assembly.CREATE], [assembly.CREATE, assembly.EXPORT])
            or "read" not in run.policy["effects"]
        ):
            raise _invalid()
        before = []
    else:
        before = tools[:tools.index(MEDIA)] if MEDIA in tools else tools
    suffix = tools[len(before):]
    assembling = assembly.CREATE in suffix
    rendering = assembly.EXPORT in suffix
    if (
        not run.conversation_id or task.parent_id or task.kind != "agent"
        or task.key != "coordinator" or task.role != "coordinator" or task.revision != 1
        or run.context.get("quote_only") or "candidate" not in run.policy["effects"]
        or state.get("outline") or state.get("replaces") or state.get("review_decision")
        or state.get("children") or state.get("approved_media_plans")
        or any(
            s.get("receipt", {}).get("tool") != "capabilities.discover"
            for s in state.get("steps", [])
        )
        or set(before) - DRAFTS
        or (not clips and suffix not in (
            [], [MEDIA], [MEDIA, assembly.CREATE], [MEDIA, assembly.CREATE, assembly.EXPORT],
        ))
        or (clips and not rendering and task.specification.get("expected_output") == "artifact")
        or (edit and not assembling)
        or (
            edit and not rendering
            and edit.model_dump(exclude={"name"}) != schemas.AssemblyOptions().model_dump(
                exclude={"name"}
            )
        )
        or (task.specification.get("expected_output") == "artifact" and not suffix)
        or (
            (assembling or storyboard)
            and task.specification.get("output_requirements", {}).get("media_type", "video")
            != "video"
        )
        or (rendering and (
            "preview" not in run.policy["effects"] or not run.policy.get("max_preview_jobs", 12)
        ))
    ):
        raise _invalid()
    # Adoption is tied to an actual engineering candidate and its fixed
    # preview. Saving a timeline or paying for clips cannot provide it.
    if task.specification.get("quality_requirements", {}).get("require_human_review"):
        from app.modules.harness.runtime import DecisionCorrection

        raise DecisionCorrection(msg("harness.outlineNeedsCandidate"))
    requested = set(tools)
    requested.update(review_tools(task.specification))
    if clips:
        requested.add("production.read_history")
    if MEDIA in requested:
        requested.add("media.models")
    if storyboard or any(
        SOURCES.get(pair, (None, None))[1] for pair in zip(tools, tools[1:], strict=False)
    ):
        requested.add("project.read")
    offered = {
        cap.name for cap, reason in capabilities.tool_index(
            ctx=ctx, context=context, allowed=task.specification.get("allowed_tools"),
            names=requested,
        ) if reason is None
    }
    if requested != offered:
        raise _invalid()
    # Lock even the later schemas. Future turns still recheck availability,
    # permissions, review fingerprints and prices against the live project.
    frozen = copy.deepcopy(state.get("contract") or task.specification.get("contract", {}))
    frozen["contract_version"] = CONTRACT_VERSION
    contracts = frozen.setdefault("tool_contracts", {})
    for name in sorted(requested):
        contracts.setdefault(name, snapshot(capabilities.get_capability(name)))
    outline = {"tools": tools, "index": 0}
    if storyboard:
        from app.modules.harness import plan_contracts, storyboard_source

        if not db or before or not suffix:
            raise _invalid()
        plan_contracts.assert_frozen_tool("project.read", frozen, ctx=ctx, context=context)
        storyboard_source.bind(db, ctx, context, run, outline, storyboard)
    if assembling:
        from app.modules.harness import assembly_settings

        outline["edit"] = assembly_settings.propose(
            task.goal, edit or schemas.AssemblyOptions(), rendering=rendering
        )
    if clips:
        from app.modules.harness import plan_contracts, recent_videos

        plan_contracts.assert_frozen_tool(
            "production.read_history", frozen, ctx=ctx, context=context,
        )
        items = recent_videos.resolve(db, ctx, context, run)
        state.update(assembly.propose_cut(state, items, tools, 0, outline["edit"]), contract=frozen)
    else:
        state.update(outline=outline, contract=frozen, loaded_tools=names(outline))


def _files(db, ctx, kind, ids, *, lock=False):
    from app.modules.harness import project_tools

    resource = project_tools.RESOURCES[kind]
    model = resource.model
    query = (
        project_tools._visible(ctx.project.id, resource)
        .with_only_columns(model.id, model.updated_at)
        .where(model.id.in_([uuid.UUID(key) for key in ids]))
        .order_by(model.id)
    )
    if lock:
        query = query.with_for_update(read=True, of=model)
    versions = {str(row.id): row.updated_at.isoformat() for row in db.execute(query)}
    if set(ids) != versions.keys():
        raise Conflict(msg("projectTools.changed"))
    return [{"kind": kind, "id": key, "expected_updated_at": versions[key]} for key in ids]


def confirm(db, ctx, state, review):
    """Executed in the same transaction as the checked project mutation."""
    previous = state["outline"]
    if current(previous) != review["tool"]:
        raise Conflict(msg("harness.invalidOutline"))
    saved = state["review_decision"]["applied"]
    if saved.get("status") != "saved" or not saved.get("resources"):
        raise Conflict(msg("harness.invalidOutline"))
    outline = {"tools": previous["tools"], "index": previous["index"] + 1}
    if "edit" in previous:
        outline["edit"] = previous["edit"]
    if current(outline) == assembly.EXPORT:
        outline["export"] = assembly.after_approval(previous, saved, review)
    source = SOURCES.get((review["tool"], current(outline)))
    if source:
        kind, argument = source
        ids = [r["id"] for r in saved["resources"] if r["kind"] == kind]
        if not ids:
            raise Conflict(msg("harness.invalidOutline"))
        db.flush()
        saved_files = [r for r in saved["resources"] if r["kind"] == kind]
        if kind == "shot" and all(r.get("expected_updated_at") for r in saved_files):
            files = [
                {k: row[k] for k in ("kind", "id", "expected_updated_at")} for row in saved_files
            ]
        else:
            files = _files(db, ctx, kind, ids)
        if argument:
            outline.update(sources=files, argument=argument)
        else:
            # Keep the approved wording separate from the immutable file pins.
            # Check the latter again before quoting and before accepting the price.
            outline["shots"] = files
            requested = review["arguments"]["shots"]
            if len(files) != len(requested):
                raise Conflict(msg("harness.invalidOutline"))
            if any(row.get("duration_sec") for row in requested):
                outline["shot_seconds"] = [row.get("duration_sec") for row in requested]
            outline["descriptions"] = [
                {k: str(row.get(k) or "")[:100] for k in ("title", "description")}
                for row in requested
            ]
    next_state = {**state, "outline": outline, "loaded_tools": names(outline)}
    if export := outline.get("export"):
        next_state["pending_action"] = {
            "kind": "tool", "tool": assembly.EXPORT, "arguments": export["arguments"],
        }
    if len(outline.get("sources", [])) == 1:
        # No model inference should be needed to copy a single server-issued
        # UUID. This still claims a normal, independently checked read attempt.
        next_state["pending_action"] = {
            "kind": "tool", "tool": "project.read", "arguments": dict(outline["sources"][0]),
        }
    return next_state


def check_quote(db, ctx, state, plan=None):
    outline = state.get("outline", {})
    if outline.get("edit") or outline.get("storyboard"):
        assembly.check_batch(plan, outline)
    if shots := state.get("outline", {}).get("shots"):
        actual = _files(db, ctx, "shot", [f["id"] for f in shots], lock=True)
        if actual != shots:
            raise Conflict(msg("projectTools.changed"))


def visible(state):
    outline = state["outline"]
    target = current(outline)
    result = {
        "tools": outline["tools"], "index": outline["index"], "current": target,
    }
    if cut := outline.get("assembly"):
        result["clips"] = [
            {"generation_id": s["id"], "duration_ms": s["duration_ms"]} for s in cut["sources"]
        ]
    if binding := outline.get("export"):
        result["export"] = binding["arguments"]
    if delivery := outline.get("delivery"):
        result.update(delivered=True, delivery=delivery)
    if sources := outline.get("sources"):
        result.update(
            sources=sources, argument=outline["argument"], read_ids=outline.get("read_ids", []),
        )
    if target == MEDIA and outline.get("descriptions"):
        result["approved_shots"] = outline["descriptions"]
        if timings := outline.get("shot_seconds"):
            result["approved_shots"] = [
                {**row, "duration_sec": value}
                for row, value in zip(outline["descriptions"], timings, strict=True)
            ]
    return result


def track_read(state, data):
    outline = state.get("outline")
    if not outline or not outline.get("sources"):
        return
    item = data["item"]
    if item.get("offset", 0) != 0:
        return
    for source in outline["sources"]:
        if source["kind"] == data["kind"] and source["id"] == item["id"]:
            ids = outline.setdefault("read_ids", [])
            if item["id"] not in ids:
                ids.append(item["id"])
            return


def guard(state, action, *, spec=None):
    """Deny skipping, repeating, delegating or paying ahead of an approval."""
    from app.modules.harness.runtime import DecisionCorrection

    outline = state["outline"]
    target = current(outline)
    if isinstance(action, schemas.QuestionAction):
        return
    checks = review_tools(spec or {}) if not target else []
    if isinstance(action, schemas.FinishAction) and not target:
        if checks and not action.quality_report_id:
            raise DecisionCorrection(
                msg("harness.aQualityInspectionReportWithRealObservationEvidenceHas")
            )
        return
    if isinstance(action, schemas.ToolAction):
        if action.tool in READS or (target == MEDIA and action.tool == "media.models"):
            return
        if action.tool in checks:
            if delivery := outline.get("delivery"):
                if action.tool == "media.inspect":
                    ref = action.arguments.get("reference")
                    matches = isinstance(ref, dict) and all(
                        ref.get(key) == value for key, value in delivery.items()
                    )
                else:
                    report = action.arguments.get("report")
                    refs = report.get("artifacts") if isinstance(report, dict) else None
                    # The inspect receipt can add optional defaults. Accept
                    # those, never a different file, crop or time range.
                    matches = (
                        isinstance(refs, list) and len(refs) == 1 and isinstance(refs[0], dict)
                        and all(refs[0].get(key) == value for key, value in delivery.items())
                        and all(refs[0].get(key) is None for key in (
                            "region", "start_ms", "end_ms", "instance_id",
                        ))
                    )
                if not matches:
                    raise DecisionCorrection(msg("harness.outlineCheckFilm"))
            return
        if action.tool == target:
            if target == assembly.EXPORT and not assembly.matches(
                action.arguments, outline["export"]["arguments"]
            ):
                raise DecisionCorrection(msg("harness.assemblyBound"))
            if key := outline.get("argument"):
                source = action.arguments.get(key)
                if not isinstance(source, str) or source not in outline.get("read_ids", []):
                    raise DecisionCorrection(msg("harness.outlineSource"))
            return
    raise DecisionCorrection(msg("harness.outlineNext"))


def approved_batch(state, *, spec=None, plan=None):
    outline = state.get("outline")
    if not outline:
        return state
    if current(outline) != MEDIA:
        raise Conflict(msg("harness.invalidOutline"))
    # No next step is runnable until the existing child join succeeds.
    if edit := outline.get("edit"):
        return {
            **state, "loaded_tools": [],
            "outline": {
                "tools": outline["tools"], "index": outline["index"], "joining": True, "edit": edit,
            },
        }
    finished = {"tools": outline["tools"], "index": len(outline["tools"])}
    if plan and outline["tools"][-1] == MEDIA:
        from app.modules.harness import batch_delivery

        target = batch_delivery.contract(spec or {}, plan, state.get("children"))
        if target:
            finished["batch_target"] = target
    return {**state, "loaded_tools": review_tools(spec or {}), "outline": finished}
