"""Ordered, individually reviewed project changes inside a chat coordinator.

An outline is a cursor, not an execution grant. It contains no tool arguments
or permission to write. Only an actual user approval can advance the cursor.
"""

import copy
import uuid

from app.core.errors import Conflict
from app.core.localization import msg
from app.modules.harness import assembly, director, schemas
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



def current(outline):
    index = outline["index"]
    return outline["tools"][index] if index < len(outline["tools"]) else None


def names(outline):
    target = current(outline)
    if target in {MEDIA, director.IMAGES}:
        return ["media.models", target]
    if outline.get("sources") or (
        target == director.ASSET and (outline.get("studio", {}).get("script_notes")
                                      or outline.get("studio", {}).get("chapter_notes"))
    ):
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
    all_scenes=False, manuscript=None,
):
    from app.modules.harness.plan_contracts import CONTRACT_VERSION, snapshot

    if manuscript and (manuscript != "selected" or clips or storyboard or db is None):
        raise _invalid()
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
            s.get("receipt", {}).get("tool") not in READS
            for s in state.get("steps", [])
        )
        or set(before) - DRAFTS - {director.IMAGES}
        or (director.IMAGES in before and (
            not suffix or not director.valid(before, storyboard)
        ))
        or (all_scenes and (
            tools.count(director.BOARD) != 1
            or (director.SCRIPT not in tools and not manuscript)
            or (director.SCRIPT in tools
                and tools.index(director.SCRIPT) > tools.index(director.BOARD))
        ))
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
    if (
        storyboard or manuscript
        or set(before) & {director.BOARD, director.CHAPTER, director.SCRIPT}
        or (director.BOOK in before and director.ASSET in before)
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
    if all_scenes:
        outline["studio"] = {"all_scenes": True}
    if manuscript:
        from app.modules.harness import manuscript as selected_source
        from app.modules.harness import plan_contracts

        plan_contracts.assert_frozen_tool("project.read", frozen, ctx=ctx, context=context)
        outline = selected_source.bind(db, ctx, context, outline)
    if storyboard:
        from app.modules.harness import plan_contracts, storyboard_source

        if not db or before not in ([], [director.IMAGES]) or not suffix:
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
        schedule_read(state, outline)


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
    outline = director.confirmed(
        db, ctx, previous, review, saved["resources"], repeat_asset=state.get("repeat_asset", False)
    )
    if current(outline) == assembly.EXPORT:
        outline["export"] = assembly.after_approval(previous, saved, review)
    next_state = {**state, "outline": outline, "loaded_tools": names(outline)}
    next_state.pop("repeat_asset", None)
    if export := outline.get("export"):
        next_state["pending_action"] = {
            "kind": "tool", "tool": assembly.EXPORT, "arguments": export["arguments"],
        }
    schedule_read(next_state, outline)
    return next_state


def schedule_read(next_state, outline):
    if len(outline.get("sources", [])) == 1 and not outline.get("read_ids"):
        # Keep each automatic read independently checked and resumable.
        source = dict(outline["sources"][0])
        if source["kind"] in {"chapter", "scene"}:
            source.update(limit=10_000, offset=outline.get("read_offset", 0))
        next_state["pending_action"] = {
            "kind": "tool", "tool": "project.read", "arguments": source,
        }


def check_quote(db, ctx, state, plan=None):
    outline = state.get("outline", {})
    if outline.get("edit") or outline.get("storyboard"):
        assembly.check_batch(plan, outline)
    if shots := state.get("outline", {}).get("shots"):
        if plan and len(plan.tasks) != len(shots):
            from app.core.errors import CapabilityUnsupported

            raise CapabilityUnsupported(msg("harness.shotBatchCount"))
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
    if outline.get("passages"):
        result["passages"] = outline["passages"]
    director.describe(outline, result)
    if target in {MEDIA, director.IMAGES} and outline.get("descriptions"):
        result["approved_shots"] = outline["descriptions"]
        if timings := outline.get("shot_seconds"):
            result["approved_shots"] = [
                {**row, "duration_sec": value}
                for row, value in zip(outline["descriptions"], timings, strict=True)
            ]
    return result


def model_view(state):
    """Keep the complete review visible to the server, send only the current page."""
    from app.modules.harness import draft_parts

    result = visible(state)
    draft_parts.present(state, result)
    return result


def track_read(state, data):
    outline = state.get("outline")
    if not outline or not outline.get("sources"):
        return
    item = data["item"]
    offset = item.get("offset", 0)
    if offset != outline.get("read_offset", 0) or item["id"] in outline.get("read_ids", []):
        return
    for source in outline["sources"]:
        if source["kind"] != data["kind"] or source["id"] != item["id"]:
            continue
        if (
            len(outline["sources"]) == 1 and data["kind"] in {"chapter", "scene"}
            and (offset or item.get("next_offset"))
        ):
            # Index page boundaries separately. If a long read no longer fits
            # the prompt, the model can re-open exactly the omitted passage.
            passages = outline.setdefault("passages", [])
            following = item.get("next_offset")
            passages.append({
                "offset": offset, "excerpt": director._excerpt(item.get("content", ""), 260),
                "next_offset": following,
            })
            if following and following > offset and len(passages) < 3:
                # Three full pages cover a whole authored chapter. Longer
                # imported sources remain explicitly pageable, never marked complete.
                outline["read_offset"] = following
                schedule_read(state, outline)
                return
            outline.pop("read_offset", None)
        outline.setdefault("read_ids", []).append(item["id"])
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
        if action.tool in READS or (
            target in {MEDIA, director.IMAGES} and action.tool == "media.models"
        ):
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
            director.guard(outline, action)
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
                **({k: outline[k] for k in ("window", "studio", "progress")}
                   if outline.get("window") else {}),
            },
        }
    finished = {"tools": outline["tools"], "index": len(outline["tools"])}
    if plan and outline["tools"][-1] == MEDIA:
        from app.modules.harness import batch_delivery

        target = batch_delivery.contract(spec or {}, plan, state.get("children"))
        if target:
            finished["batch_target"] = target
    return {**state, "loaded_tools": review_tools(spec or {}), "outline": finished}
