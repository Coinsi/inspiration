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


def message(summary):
    count = summary["count"]
    if summary["simulated"]:
        return label_ref("harness.batchPreview", count=count)
    if count == 1:
        return label_ref("harness.batchSingle")
    key = {
        "video": "harness.batchVideos",
        "audio": "harness.batchAudio",
        "image": "harness.batchImages",
    }[summary["kind"]]
    return label_ref(key, count=count)


def join(state, children):
    """Any ambiguity leaves the original decision and review path intact."""
    outline = state["outline"]
    batch = outline["batch_target"]
    ids = [str(c.id) for c in children]
    if (
        not ids or state["children"] != ids or batch["children"] != fingerprint(ids)
        or len(ids) != len(batch["counts"]) or len(set(ids)) != len(ids)
        or state.get("pending_action") or state.get("pending_model_context")
        or state.get("pending_memory_versions") or state.get("pending_retry")
    ):
        return state
    medium = batch["requirements"]["media_type"]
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
    result = {
        **state,
        "outline": {"tools": outline["tools"], "index": outline["index"], "batch": summary},
    }
    checkpoint.bind_delivery(
        result,
        {"kind": "finish", "message": str(message(summary)), "artifacts": list(refs.values())},
        batch["requirements"],
    )
    return result
