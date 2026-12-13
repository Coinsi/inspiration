"""Follow the specific version saved by this task without weakening any other pin."""

from datetime import datetime

from app.modules.harness import project_tools

KEY = "approved_file_versions"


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


def record_save(db, ctx, run, task, review, resources):
    """Consume only a checked, locked, same-object save, in its approval transaction."""
    pins = run.context.get("project_files", [])
    if not pins or len(resources) != 1:
        return
    from app.modules.harness.project_changes import EDITS
    from app.modules.harness.timeline_changes import TOOL
    from app.modules.harness.transcript_changes import TRANSCRIPT_TOOLS

    # Only these handlers validate the previous file pin under lock. A create,
    # adoption, import, arbitrary tool receipt or model claim never advances one.
    name = review["tool"]
    if name not in EDITS and name not in TRANSCRIPT_TOOLS and name not in {
        TOOL, "project.finalize_cut",
    }:
        return
    parent = review["result"].get("parent")
    if not parent or _key(parent) != _key(resources[0]):
        return
    original = next((p for p in pins if _key(p) == _key(parent)), None)
    if not original:
        return
    # Each handler flushed the change, and still holds the lock. Only metadata
    # is selected. Never fetch the full chapter, media payload or canvas.
    from app.modules.harness.authoring import source

    ref = project_tools.FileReference.model_validate({
        k: original[k] for k in ("kind", "id", "expected_updated_at")
    })
    item = source(db, ctx, ref.kind, ref.id)
    saved = ref.model_copy(update={
        "expected_updated_at": datetime.fromisoformat(item["updated_at"]),
    })
    old = task.state.get(KEY, {})
    approved = {
        _key(p): old[_key(p)] for p in pins if _matches(old.get(_key(p)), p)
    }
    approved[_key(original)] = {
        "base": original["expected_updated_at"],
        "file": {**saved.model_dump(mode="json"), "name": item["name"]},
    }
    task.state = {**task.state, KEY: approved}
