"""Finish a reviewed, terminal media step from its original validated children."""

from app.core.localization import label_ref
from app.modules.harness import checkpoint
from app.modules.tools.registry import fingerprint


def contract(spec, plan, children):
    """Only an explicit file goal with no remaining creative decision is eligible."""
    requirements = spec.get("output_requirements", {})
    medium = requirements.get("media_type")
    if (
        spec.get("expected_output") != "artifact" or spec.get("quality_requirements")
        or medium not in {"image", "audio", "video"} or not children
        or len(plan.tasks) != len(children)
        or any(
            step.kind != "tool" or step.tool != "media.generate"
            or step.arguments.get("request_type") != medium
            or step.dependencies or step.quality_requirements
            for step in plan.tasks
        )
    ):
        return None
    return {
        "requirements": requirements,
        "children": fingerprint(children),
        "counts": [t.arguments.get("count", 1) for t in plan.tasks],
    }


def chat_target(run, task, plan):
    """Pin the first approved standalone media plan for a file-only chat."""
    from app.modules.harness import turn_intent

    state = task.state
    if (
        not turn_intent.active(run, task) or task.key != "coordinator"
        or task.role != "coordinator" or task.dependencies or run.context.get("quote_only")
        or run.context.get("skills") or run.context.get("guidance_pending")
        or any(state.get(k) for k in (
            "outline", "approved_media_plans", "child_results", "replaces", "research",
            "review_decision", "saved_resources", "candidate_decision", "matched_skills",
        ))
    ):
        return None
    target = contract(task.specification, plan, state.get("children"))
    if target and target["requirements"]["media_type"] == state.get("turn_intent"):
        return target
    return None


def message(summary):
    count = summary["count"]
    if summary["simulated"]:
        return label_ref("harness.batchPreview", count=count)
    if count == 1:
        return label_ref({
            "image": "conversation.imageReady",
            "video": "conversation.videoReady",
            "audio": "conversation.audioReady",
        }[summary["kind"]])
    key = {
        "video": "harness.batchVideos",
        "audio": "harness.batchAudio",
        "image": "harness.batchImages",
    }[summary["kind"]]
    return label_ref(key, count=count)


def join(state, children):
    """Any ambiguity leaves the original decision and review path intact."""
    outline = state.get("outline")
    batch = (outline or state)["batch_target"]
    ids = [str(c.id) for c in children]
    if (
        not ids or state["children"] != ids or batch["children"] != fingerprint(ids)
        or len(ids) != len(batch["counts"]) or len(set(ids)) != len(ids)
        or state.get("pending_action") or state.get("pending_model_context")
        or state.get("pending_memory_versions") or state.get("pending_retry")
    ):
        return state
    medium = batch["requirements"]["media_type"]
    # A plan can be just one stage of a larger request. Never infer the end
    # of a mixed/partial task from a successful generation alone.
    if goals := state.get("goals"):
        active = [goal for goal in goals if not goal.get("deferred")]
        if (
            not active or any(g["proof"] != medium for g in active)
            or sum(g["count"] for g in active) != sum(batch["counts"])
        ):
            return state
    jobs, refs = set(), {}
    simulated = False
    for child, count in zip(children, batch["counts"], strict=True):
        receipt = child.result
        if (
            child.kind != "tool" or receipt.get("truncated")
            or checkpoint.validated_media_counts(receipt) != {medium: count}
        ):
            return state
        data = receipt["data"]
        job_id = data["job_id"]
        if not isinstance(job_id, str) or job_id in jobs or data.get("materialized") is not True:
            return state
        jobs.add(job_id)
        simulated |= data["is_mock"]
        for item in data["outputs"]:
            ref, check = item["reference"], item["technical_validation"]
            if (
                ref["id"] in refs or item.get("id") != ref["id"]
                or item.get("blob_hash") != ref["expected_blob_hash"]
                or check.get("blob_hash") != ref["expected_blob_hash"]
                or check.get("media_type") != medium or check.get("technical_ready") is not True
                or not (check.get("coverage") or {}).get("full_decode")
            ):
                return state
            refs[ref["id"]] = ref

    # These are selectors only. A fresh lease rechecks job ownership, scope,
    # byte identity and the parent's own expectations before publishing anything.
    summary = {"kind": medium, "count": len(refs), "simulated": simulated}
    result = dict(state)
    if outline:
        result["outline"] = {"tools": outline["tools"], "index": outline["index"], "batch": summary}
    else:
        result.pop("batch_target")
        result["delivered_batch"] = summary
    checkpoint.bind_delivery(
        result,
        {"kind": "finish", "message": str(message(summary)), "artifacts": list(refs.values())},
        batch["requirements"],
    )
    return result
