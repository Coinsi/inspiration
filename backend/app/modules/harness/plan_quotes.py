"""Server-side input and price pins for ordinary chat generation plans."""

from decimal import Decimal

from app.core.errors import Conflict
from app.core.localization import msg
from app.modules.generation import shot_references
from app.modules.harness.compiled_plans import model_identity
from app.modules.tools.registry import fingerprint


def pins(provider, snapshot):
    """Only hashes are persisted, never endpoint credentials or expanded prompts."""
    return {
        "model": model_identity(snapshot),
        "inputs": fingerprint([
            provider, snapshot.get("work_id"), snapshot.get("request_type"),
            snapshot.get("count"), snapshot.get("prompt"), snapshot.get("params"),
            snapshot.get("provider_params"), snapshot.get("references"),
            snapshot.get("reference_sources"), snapshot.get("skills"),
        ]),
    }


def collect(target):
    def record(data, request, model, skills):
        snapshot = {
            **model,
            "work_id": str(data.work_id) if data.work_id else None,
            "request_type": request.request_type,
            "count": request.count,
            "prompt": request.prompt,
            "params": request.params,
            "provider_params": request.provider_params,
            "skills": skills,
            "references": [
                {"blob_hash": r.blob_hash, "role": r.role, "kind": r.kind}
                for r in request.references
            ],
            "reference_sources": shot_references.sources(data),
        }
        target.append((pins(data.provider, snapshot), snapshot["references"]))

    return record


def signatures(quotes):
    # A lower cost on one step must not hide a price increase on another.
    return {
        field: fingerprint([
            (key, item["estimated_points"] if field == "price" else item["approval"][field],
             *([item["story"]] if field == "inputs" and item.get("story") else []))
            for key, item in quotes.items()
        ])
        for field in ("price", "model", "inputs")
    }


def recheck(db, ctx, run, task, plan):
    """Quote once under the run lock. A stale click can only refresh the review."""
    from app.modules.harness.plan_contracts import proposal_estimate

    current = {}
    estimate = proposal_estimate(db, ctx, run, plan, task, collect=current)
    if not estimate or estimate.get("status") != "estimated":
        raise Conflict(msg("harness.quoteUnavailable"))
    before = task.state.get("pending_quote_pins") or {}
    fresh = signatures(current)
    if before == fresh:
        return current
    # A re-quote keeps the same checked storyboard and unmodified plan.
    previous = task.state.get("pending_plan_estimate") or {}
    for key in ("shot_seconds", "shot_names", "assembly", "input_review"):
        if previous.get(key):
            estimate[key] = previous[key]
    changes = [key for key, value in fresh.items() if value != before.get(key)]
    task.state = {
        **task.state,
        "pending_plan_estimate": {
            **estimate,
            "changes": changes if before else ["refresh"],
            "previous_points": previous.get("points"),
        },
        "pending_quote_pins": fresh,
    }
    return None


def validate_job(task, job, snapshot):
    """Check the already prepared job before reservation and dispatch, with no I/O."""
    preflight = task.specification.get("contract", {}).get("preflight", {})
    expected = preflight.get("approval")
    if not expected:
        return  # Legacy runs use their original budget and receipt checks.
    story = preflight.get("story")
    if (
        job.target_type != ("shot" if story else "creation")
        or (story and str(job.target_id) != story["id"])
        or expected != pins(job.provider, snapshot)
        or Decimal(str(preflight["estimated_points"])) != Decimal(str(job.estimated_cost))
    ):
        raise Conflict(msg("harness.quoteChanged"))
