"""Bind a reviewed cut to verified clips from one approved batch.

No provider, storage or SQL calls here. The normal proposal and export paths
resolve sources again against live permissions, versions and resource limits.
"""

from app.core.errors import CapabilityUnsupported, Conflict
from app.core.localization import display, msg
from app.modules.tools.registry import fingerprint

CREATE = "project.create_timeline"
EXPORT = "media.export_timeline"


def check_size(total, render):
    if total > 1_800_000:
        raise CapabilityUnsupported(msg("timeline.theTimelineIsUpTo30MinutesLong"))
    if render:
        from app.modules.generation.media_engine import render_dimensions
        from app.modules.harness.technical_validation import MAX_DECODE_PIXELS

        width, height = render_dimensions(render)
        if width * height * total * 24 > MAX_DECODE_PIXELS * 1000:
            raise CapabilityUnsupported(msg("timelineTools.decodeLimit"))


def check_stages(ctx, run, task):
    """Preflight later effects again before money or an approved save changes hands."""
    from types import SimpleNamespace

    from app.modules.harness import plan_contracts, resources

    outline = task.state["outline"]
    frozen = task.state["contract"]
    context = plan_contracts.task_context(run, task)
    for name in (CREATE, EXPORT):
        if name not in outline["tools"]:
            continue
        cap = plan_contracts.assert_frozen_tool(name, frozen, ctx=ctx, context=context)
        if cap.effect not in run.policy["effects"]:
            raise Conflict(msg("harness.thisProductionNoLongerGrantsAuthorizationForThisTool"))
    if EXPORT in outline["tools"]:
        # Reuse admission math on a copy. Source clips may still consume
        # storage later, so repeat before the save and on actual dispatch.
        estimate = SimpleNamespace(context=dict(run.context), policy=run.policy)
        resources.reserve_render(estimate, "assembly-estimate", {})


def check_batch(plan, outline):
    if not plan or (
        (outline.get("shots") and len(outline["shots"]) != len(plan.tasks))
        or any(
            step.tool != "media.generate" or step.arguments.get("request_type") != "video"
            or step.arguments.get("count", 1) != 1 for step in plan.tasks
        )
    ):
        raise CapabilityUnsupported(msg("harness.assemblyVideos"))
    if not outline.get("edit"):
        return  # Independent clips do not share a timeline length or export limit.
    # A channel can determine the duration at generation time. Check the
    # lower bound here, and use actual decoded lengths at the join.
    total = sum(s.output_requirements.get("duration_ms", 100) for s in plan.tasks)
    if group := outline.get("window"):
        studio = outline["studio"]
        total += sum(c["duration_ms"] for c in studio.get("clips", ()))
        total += sum(
            round((r["seconds"] or .1) * 1000) for r in studio["boards"][group["end"]:]
        )
    check_size(total, outline["edit"]["render"])


def validated_clip(receipt):
    data = receipt.get("data") or {}
    rows = data.get("outputs") or []
    if (
        receipt.get("status") != "succeeded" or receipt.get("tool") != "media.job_observe"
        or not data.get("technical_validated") or len(rows) != 1
    ):
        return None
    output = rows[0]
    ref = output.get("reference") or {}
    check = output.get("technical_validation") or {}
    coverage = check.get("coverage") or {}
    length = (check.get("metadata") or {}).get("duration_ms")
    timed = coverage.get("video_duration_ms")
    if (
        output.get("kind") != "video" or ref.get("kind") != "generation"
        or not ref.get("id") or ref["id"] != output.get("id")
        or not ref.get("expected_blob_hash") or ref["expected_blob_hash"] != output.get("blob_hash")
        or check.get("blob_hash") != output["blob_hash"] or check.get("status") != "passed"
        or check.get("media_type") != "video" or not coverage.get("full_decode")
        or type(length) is not int or type(timed) is not int or min(timed, length) < 100
    ):
        return None
    return {**ref, "duration_ms": min(timed, length)}


def join(state, children):
    """Build an uncommitted proposal from authoritative children in plan order."""
    previous = state["outline"]
    items = [validated_clip(child.result) for child in children]
    if (
        not items or not all(items) or len(items) != len({item["id"] for item in items})
        or [str(child.id) for child in children] != state["children"]
        or previous["tools"][previous["index"] + 1] != CREATE
    ):
        raise Conflict(msg("harness.assemblyEvidence"))
    if group := previous.get("window"):
        from app.modules.harness import director

        studio = previous["studio"]
        prior = studio.get("clips", [])
        items = [*prior, *items]
        if (
            len(prior) != group["start"] - 1 or len(items) != group["end"]
            or group["total"] != len(studio["boards"]) or group["total"] > director.MAX_CLIPS
            or len(items) != len({item["id"] for item in items})
        ):
            raise Conflict(msg("harness.assemblyEvidence"))
        if group["end"] < group["total"]:
            check_size(sum(item["duration_ms"] for item in items), previous["edit"]["render"])
            return director.next_batch(state, director.advance(
                previous, {**studio, "clips": items}, repeat=True,
            ))
    return propose_cut(state, items, previous["tools"], previous["index"] + 1, previous["edit"])


def propose_cut(state, items, tools, index, edit):
    """Accept only verified sources in the approved plan or displayed delivery order."""
    check_size(sum(item["duration_ms"] for item in items), edit["render"])
    arguments = {
        "name": edit["name"] or display("harness.assemblyName"),
        "summary": display("harness.assemblyRender") if edit["render"]
        else display("harness.assemblySave"),
        "clips": [
            {"generation_id": item["id"], "duration_ms": item["duration_ms"]} for item in items
        ],
    }
    return {
        **state,
        "outline": {
            "tools": tools, "index": index,
            "assembly": {"sources": items, "render": edit["render"]},
        },
        "loaded_tools": [CREATE],
        "pending_action": {"kind": "tool", "tool": CREATE, "arguments": arguments},
    }


def review(assembly, clips, pins, total):
    sources = {item["id"]: item for item in assembly["sources"]}
    if (
        len(clips) != len(sources)
        or pins != {key: item["expected_blob_hash"] for key, item in sources.items()}
        or any(
            clip.in_point_ms + clip.duration_ms > sources[str(clip.generation_id)]["duration_ms"]
            for clip in clips
        )
    ):
        raise Conflict(msg("harness.assemblyBound"))
    check_size(total, assembly["render"])
    return {
        "render": assembly["render"],
        "sources": [
            {"id": key, "blob_hash": item["expected_blob_hash"], "duration_ms": item["duration_ms"]}
            for key, item in sources.items()
        ],
    }


def matches(actual, expected):
    # In Python True == 1. Tool bindings compare their wire identities.
    return fingerprint(actual) == fingerprint(expected)


def _signature(clips, hashes):
    return fingerprint([
        (
            item["generation_id"], hashes.get(item["generation_id"]),
            item.get("in_point_ms", 0), item["duration_ms"], item.get("transition"),
        )
        for item in clips
    ])


def after_approval(previous, saved, proposal):
    """Use only the proposal the user actually saw, including any reviewed trims."""
    snapshot = proposal["result"]["assembly"]
    render = snapshot["render"]
    if not render or render != previous["assembly"]["render"] or len(saved["resources"]) != 1:
        raise Conflict(msg("harness.assemblyBound"))
    line = saved["resources"][0]
    if line["kind"] != "timeline" or type(line.get("revision")) is not int:
        raise Conflict(msg("harness.assemblyBound"))
    sources = {s["id"]: s["blob_hash"] for s in snapshot["sources"]}
    return {
        "arguments": {"timeline_id": line["id"], "revision": line["revision"], **render},
        "signature": _signature(proposal["arguments"]["clips"], sources),
    }


def check_render(binding, snapshot):
    clips = snapshot["clips"]
    options = snapshot["options"]
    hashes = {row["generation_id"]: row["blob_hash"] for row in clips}
    if (
        _signature(clips, hashes) != binding["signature"]
        or any(options.get(key) for key in ("audio", "visuals", "subtitles"))
        or any(c.get("gap_before_ms") or c.get("gap_after_ms") or c.get("shot_id")
               or c.get("still_motion") for c in clips)
        or any(
            options.get(key) != value for key, value in binding["arguments"].items()
            if key != "timeline_id"
        )
    ):
        raise Conflict(msg("harness.assemblyBound"))


def proposal_message(review, cut):
    from app.core.localization import label_ref

    clips = review["arguments"]["clips"]
    if len(clips) != len(cut["sources"]) or any(
        clip["generation_id"] != original["id"] or clip.get("in_point_ms")
        or clip["duration_ms"] != original["duration_ms"] or clip.get("transition")
        for clip, original in zip(clips, cut["sources"], strict=True)
    ):
        return label_ref("harness.assemblyRevised")
    return label_ref("harness.assemblyRender" if cut["render"] else "harness.assemblySave")


def delivery_message(film):
    from app.core.localization import label_ref

    return label_ref(
        "harness.assemblyMutedFile" if film["mute"] else "harness.assemblyFile",
        seconds=f'{film["duration_ms"] / 1000:.3f}'.rstrip("0").rstrip("."),
        width=film["width"], height=film["height"],
    )


def pending_step(state):
    """Only the server's prepared proposal, the signed export or a pinned finish."""
    action = state.get("pending_action") or {}
    outline = state.get("outline") or {}
    if state.get("pending_model_context") or state.get("pending_memory_versions"):
        return False
    if action.get("kind") == "tool":
        if action.get("tool") == CREATE:
            return bool(outline.get("assembly"))
        if action.get("tool") == EXPORT and (binding := outline.get("export")):
            return matches(binding["arguments"], action.get("arguments"))
    return bool(
        action.get("kind") == "finish" and outline.get("film") and outline.get("delivery")
        and action.get("artifacts") == [outline["delivery"]]
    )


def deliver(state, task, job, receipt):
    outline = state["outline"]
    binding = outline["export"]
    origin = job.input_snapshot.get("harness_origin") or {}
    output = validated_clip(receipt)
    if (
        not output or origin.get("tool") != EXPORT or origin.get("task_id") != str(task.id)
        or origin.get("run_id") != str(task.run_id) or job.target_type != "timeline"
        or str(job.target_id) != binding["arguments"]["timeline_id"]
    ):
        raise Conflict(msg("harness.assemblyEvidence"))
    from app.modules.harness.outline import review_tools

    check_render(binding, job.input_snapshot)
    state.update(
        loaded_tools=review_tools(task.specification),
        outline={
            "tools": outline["tools"], "index": len(outline["tools"]),
            "delivery": {k: output[k] for k in ("kind", "id", "expected_blob_hash")},
        },
    )
    # There is no creative decision left for this approved render. A paid
    # language call or outage must not strand a verified, deliverable file.
    # Run the regular Finish gate on a new lease, including fresh byte identity.
    if not state["loaded_tools"]:
        meta = receipt["data"]["outputs"][0]["technical_validation"]["metadata"]
        film = {
            "duration_ms": meta["duration_ms"], "width": meta["width"], "height": meta["height"],
            "mute": binding["arguments"]["mute"],
        }
        state["outline"]["film"] = film
        state["pending_action"] = {
            "kind": "finish", "message": str(delivery_message(film)),
            "artifacts": [state["outline"]["delivery"]],
        }


def revised_proposal(db, ctx, run, task, attempt, clips):
    """A human may re-order or trim an assembled set, never substitute inputs or effects."""
    from app.modules.harness import authoring, plan_contracts
    from app.modules.tools.registry import parse

    state = task.state
    proposal = attempt.result["review"]
    outline = state.get("outline") or {}
    binding = outline.get("assembly")
    if (
        not clips or not binding or task.kind != "agent"
        or proposal.get("tool") != CREATE or not run.conversation_id
        or not matches(proposal, state.get("review", {}).get("review"))
        or state.get("pending_action") or state.get("pending_model_context")
        or state.get("pending_memory_versions")
    ):
        raise Conflict(msg("harness.assemblyBound"))
    if run.context.get("guidance_pending") or run.status == "paused":
        raise Conflict(msg("authoring.pending"))
    check_stages(ctx, run, task)
    context = plan_contracts.task_context(run, task)
    current = plan_contracts.assert_frozen_tool(CREATE, state["contract"], ctx=ctx, context=context)
    if proposal.get("version") != current.version:
        raise Conflict(msg("harness.theToolVersionOrExecutionContractHasChangedConfirm"))
    _, previous = parse(CREATE, proposal["arguments"])
    # Do not silently move a transition or detach a clip note. More complex
    # edits still go through the ordinary request for changes.
    if any(item.transition or item.note for item in previous.clips):
        raise Conflict(msg("harness.assemblyBound"))
    ranges = [c.model_dump(mode="json") for c in clips]
    originals = [
        c.model_dump(mode="json", include={"generation_id", "in_point_ms", "duration_ms"})
        for c in previous.clips
    ]
    if (
        matches(originals, ranges) or len(originals) != len(ranges)
        or {item["generation_id"] for item in originals} != {i["generation_id"] for i in ranges}
    ):
        raise Conflict(msg("harness.assemblyBound"))
    # Validate against the original decoded files, even if the previous cut
    # was already trimmed. The next dry run and approval also verify current access.
    pins = {c["id"]: c["expected_blob_hash"] for c in binding["sources"]}
    expected = review(binding, clips, pins, sum(c.duration_ms for c in clips))
    if not matches(proposal["result"].get("assembly"), expected):
        raise Conflict(msg("harness.assemblyBound"))
    if not matches(authoring.propose(db, ctx, context, previous), proposal["result"]):
        raise Conflict(msg("projectTools.changed"))
    return {
        "kind": "tool", "tool": CREATE,
        "arguments": {
            "name": previous.name, "summary": display("harness.assemblyRevised"), "clips": ranges,
        },
    }
