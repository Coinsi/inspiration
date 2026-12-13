"""Dedupe the exact operation and inputs that a person actually reviewed."""

from app.modules.tools import registry


def fingerprint(review):
    name = review["tool"]
    arguments = review.get("arguments", {})
    snapshot = review.get("result", {})
    contract = registry.CATALOG.get(name)
    if contract and contract.group == "authoring":
        # The preview carries both the explanatory label and an argument hash
        # that includes it. Keep all other evidence (feedback, revisions,
        # digests, sources, etc.) so changed inputs can be reviewed again.
        if snapshot.get("fingerprint") == registry.fingerprint(arguments):
            snapshot = {k: v for k, v in snapshot.items() if k != "fingerprint"}
        if name == "project.create_timeline" and "sources" in snapshot:
            # The source digest and ordered clips already identify previews.
            # Regenerating an older card must not bypass a user's rejection.
            snapshot = {k: v for k, v in snapshot.items() if k != "clip_media"}
        snapshot = {k: v for k, v in snapshot.items() if k != "summary"}
        arguments = {k: v for k, v in arguments.items() if k != "summary"}
    return registry.fingerprint((name, review.get("version"), arguments, snapshot))


def updated(state, review, decision):
    """Only user commands add entries. The task action budget bounds the map."""
    return {**state.get("reviewed_actions", {}), fingerprint(review): decision}
