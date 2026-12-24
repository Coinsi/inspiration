"""Application-owned proposals share one approval and dispatch path.

The model can suggest a proposal, but only its server-side compiler may bind
an executable media task to a project object, canvas node or signed mask.
"""

from app.core.errors import Conflict, Forbidden
from app.core.localization import msg
from app.modules.tools.registry import fingerprint

KINDS = {
    "canvas.plan": "canvas",
    "media.inpaint_plan": "inpaint",
    "media.target_plan": "target",
}
PENDING = {name: "pending_" + kind for name, kind in KINDS.items()}


def _compiler(kind):
    from app.modules.harness import canvas_plan, inpaint_plan, target_plan

    return {"canvas": canvas_plan, "inpaint": inpaint_plan, "target": target_plan}[kind]


def review(db, ctx, run, parent, plan, command):
    from app.modules.harness.plan_contracts import assert_frozen_tool, tool_context

    state = parent.state if parent else {}
    names = [name for name, field in PENDING.items() if state.get(field)]
    if len(names) > 1:
        raise Conflict(msg("harness.invalidProposal"))
    if command.review_id and names != ["media.inpaint_plan"]:
        raise Conflict(msg("mask.expired"))
    if not names:
        return None, None
    (name,) = names
    context = tool_context(run, parent.specification, task=parent)
    contract = state.get("contract") or parent.specification.get("contract", {})
    assert_frozen_tool(name, contract, ctx=ctx, context=context)
    compiler = _compiler(KINDS[name])
    proposal = compiler.review(db, ctx, context, parent, plan, command)
    return compiler, proposal


def binding(task):
    selected = [
        (kind, spec)
        for kind in KINDS.values()
        if (spec := task.specification.get(kind + "_binding")) is not None
    ]
    if len(selected) > 1 or (selected and not selected[0][1]):
        raise Forbidden(msg("harness.invalidProposal"))
    return selected[0] if selected else (None, None)


def check_destination(run, task, kind, ident):
    """Enforce the actual destination prior to reservation and again at dispatch."""
    if kind not in {"shot", "asset"}:
        return
    from app.modules.harness.authoring import check_scope
    from app.modules.harness.plan_contracts import tool_context

    targets = {(kind, str(ident))}
    check_scope(tool_context(run, task=task), targets)
    check_scope(tool_context(run, task.specification, task=task), targets)


def submit(db, ctx, run, task, args, data, kind, spec):
    if (
        task.state.get("plan_grant") not in run.context.get("plan_grants", [])
        or args.model_dump(mode="json") != task.specification["arguments"]
    ):
        raise Forbidden(msg("harness.invalidProposal"))
    return _compiler(kind).submit(db, ctx, run, task, args, data, spec)


def validate_job(db, ctx, task, job, snapshot, *, receiving):
    kind, spec = binding(task)
    if (snapshot.get("mask") or snapshot.get("operation") == "inpaint") and kind != "inpaint":
        raise Forbidden(msg("mask.changed"))
    if snapshot.get("canvas_origin") and kind != "canvas":
        raise Forbidden(msg("canvas.inputsChanged"))
    if kind:
        compiler = _compiler(kind)
        compiler.validate_job(task, job, snapshot)
        if kind == "target" and not receiving:
            compiler.current(db, ctx, spec)
    elif task.specification.get("contract", {}).get("preflight", {}).get("binding_digest"):
        raise Forbidden(msg("harness.invalidProposal"))
    else:
        from app.modules.harness import plan_quotes, story_inputs

        preflight = task.specification.get("contract", {}).get("preflight", {})
        story = preflight.get("story")
        if not receiving or story:
            plan_quotes.validate_job(task, job, snapshot)
        if story and not receiving:
            story_inputs.restore(db, ctx, story)


def model_identity(snapshot):
    """Load balancing may reorder the same eligible routes between quotes."""
    if route := snapshot.get("routing"):
        return fingerprint(
            [
                route["model_id"],
                route["revision"],
                sorted(
                    (r["profile_id"], r["channel_revision"], r["endpoint_hash"], r["model_profile"])
                    for r in route["candidates"]
                ),
            ]
        )
    return fingerprint(
        {key: snapshot.get(key) for key in ("model_profile", "endpoint_hash", "personal_service")}
    )
