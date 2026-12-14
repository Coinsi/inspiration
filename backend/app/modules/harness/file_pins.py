"""Follow the specific version saved by this task without weakening any other pin."""

from datetime import datetime

from app.modules.harness import project_tools

KEY = "approved_file_versions"


READS = "selected_object_versions"


def track_read(state, scope, tool, data):
    """Remember actual read receipts across retries, never IDs from model prose."""
    if not scope or not data.get("kind"):
        return
    if tool == "object.read":
        rows = (data,)
        kind = data["kind"]
    elif tool == "project.read":
        rows = (data["item"],)
        kind = data["kind"]
    elif tool == "project.browse":
        rows = data["items"]
        kind = data["kind"]
    else:
        return
    allowed = {str(t["target_id"]) for t in scope if t["target_type"] == kind}
    versions = dict(state.get(READS, {}))
    for row in rows:
        if str(row["id"]) in allowed:
            key = f"{kind}:{row['id']}"
            # A listing does not replace an earlier read of the actual contents.
            if tool != "project.browse" or key not in versions:
                versions[key] = row["updated_at"]
    if versions:
        state[READS] = versions


def require_current(context, kind, row, *, editing=False):
    from app.core.errors import Conflict
    from app.core.localization import msg

    inputs = getattr(context, "input_context", {}) or {}
    key = f"{kind}:{row.id}"
    for item in inputs.get("project_files", []):
        if (
            _key(item) == key
            and datetime.fromisoformat(item["expected_updated_at"]) != row.updated_at
        ):
            raise Conflict(msg("projectTools.changed"))
    if editing:
        read_at = inputs.get(READS, {}).get(key)
        if read_at and datetime.fromisoformat(read_at) != row.updated_at:
            raise Conflict(msg("projectTools.changed"))


def _key(item):
    return str(item["kind"]) + ":" + str(item["id"])


def _matches(record, pin):
    return (
        record and record.get("base") == pin["expected_updated_at"]
        and _key(record["file"]) == _key(pin)
    )


def effective(run, task):
    """Explicit user selections always win over an earlier edit of another version."""
    pins = run.context.get("project_files", [])
    approved = getattr(task, "state", {}).get(KEY, {}) if pins else {}
    if not approved:
        return pins
    result = []
    for pin in pins:
        record = approved.get(_key(pin))
        result.append(record["file"] if _matches(record, pin) else pin)
    return result


def _record_targets(db, ctx, run, task, resources):
    """A scoped edit keeps its own new revision, not a future editor's changes."""
    from app.core.errors import Conflict
    from app.core.localization import msg

    pins = {_key(p): p for p in run.context.get("project_files", [])}
    versions = task.state.get(READS, {})
    targets = {item["id"] for item in resources if _key(item) in pins or _key(item) in versions}
    if not targets:
        return
    # Only callers which checked these same rows under lock can advance pins.
    # All targets in one operation have one type. No per-shot reloads.
    kind = resources[0]["kind"]
    rows = db.execute(project_tools.file_projection(
        ctx.project.id, kind, targets,
        validate_only=not any(f"{kind}:{ident}" in pins for ident in targets),
    )).all()
    if {str(row.id) for row in rows} != targets:
        raise Conflict(msg("projectTools.changed"))
    old = task.state.get(KEY, {})
    approved = {k: old[k] for k, pin in pins.items() if _matches(old.get(k), pin)}
    reads = dict(versions)
    for row in rows:
        ident, name, updated = row.id, row.name, row.updated_at
        key = f"{kind}:{ident}"
        if key in reads:
            reads[key] = updated.isoformat()
        if pin := pins.get(key):
            saved = project_tools.FileReference(kind=kind, id=ident, expected_updated_at=updated)
            approved[key] = {
                "base": pin["expected_updated_at"],
                "file": {**saved.model_dump(mode="json"), "name": name, **(row.metadata or {})},
            }
    task.state = {
        **task.state, **({READS: reads} if reads else {}), **({KEY: approved} if approved else {}),
    }


def record_save(db, ctx, run, task, review, resources):
    """Consume only a checked, locked, same-object save, in its approval transaction."""
    if review["tool"] == "story.update_shots":
        expected = [_key(change["target"]) for change in review["result"]["changes"]]
        if expected == [_key(resource) for resource in resources]:
            _record_targets(db, ctx, run, task, resources)
        return
    if len(resources) != 1:
        return
    from app.modules.harness.project_changes import EDITS
    from app.modules.harness.timeline_changes import TOOL
    from app.modules.harness.transcript_changes import TRANSCRIPT_TOOLS

    # Only these handlers validate the previous file pin under lock. A create,
    # adoption, import, arbitrary tool receipt or model claim never advances one.
    name = review["tool"]
    if name not in EDITS and name not in TRANSCRIPT_TOOLS and name not in {
        TOOL, "project.finalize_cut", "object.propose_edit",
    }:
        return
    parent = review["result"].get("parent")
    if not parent or _key(parent) != _key(resources[0]):
        return
    _record_targets(db, ctx, run, task, resources)
