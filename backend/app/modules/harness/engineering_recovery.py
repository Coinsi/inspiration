"""Reconcile tool receipts against the exact shared-work idempotency boundary."""

from sqlalchemy import select

from app.core.errors import AppError
from app.core.permissions import can
from app.models.engineering import EngineeringChange
from app.modules.engineering import review, service, tools
from app.modules.harness.checkpoint import CANDIDATES
from app.modules.tools import registry
from app.modules.tools.contracts import ToolContext


def _candidates(db, run, requests):
    if not requests:
        return {}
    # The same request key may be used by multiple editors. Do not fetch their
    # snapshots, document contents, diffs or the user's own unbounded history.
    changes = {
        row.request_key: row
        for row in db.execute(
            select(
                EngineeringChange.id, EngineeringChange.work_id,
                EngineeringChange.request_key, EngineeringChange.fingerprint,
                EngineeringChange.base_revision, EngineeringChange.status,
                EngineeringChange.provenance,
            ).where(
                EngineeringChange.work_id == run.work_id,
                EngineeringChange.created_by == run.created_by,
                EngineeringChange.request_key.in_({key for key, _, _ in requests.values()}),
            )
        )
    }
    found = {}
    for task_id, (key, base_revision, fingerprint) in requests.items():
        change = changes.get(key)
        if not change or change.base_revision != base_revision:
            continue
        if fingerprint is not None:
            # The proposer supplies the key. A conflict with another payload
            # is not evidence that this attempt ever wrote its candidate.
            if change.fingerprint != fingerprint:
                continue
        elif change.provenance != {
            "run_id": str(run.id), "task_id": str(task_id), "attempt_id": str(key),
        }:
            # Composition and selective edits derive their key and attribution
            # from the lease. Attribution alone never grants access.
            continue
        found[task_id] = change
    return found


def matches(db, ctx, run, rows, attempts):
    if (
        not run.work_id or ctx.project.id != run.project_id or ctx.user.id != run.created_by
        or not can(ctx.role, "engineering.edit")
    ):
        return {}, {}
    candidates, previews = {}, {}
    for task in rows:
        attempt = attempts.get(task.id)
        if not attempt or attempt.operation.get("phase") != "tool":
            continue
        name = attempt.operation.get("tool")
        if name not in CANDIDATES and name != "engineering.preview":
            continue
        try:
            _, args = registry.parse(name, attempt.operation.get("arguments"))
            if args.work_id != run.work_id:
                continue
            if name == "engineering.preview":
                previews[task.id] = args
            elif name == "engineering.propose":
                context = ToolContext(
                    work_id=run.work_id,
                    input_context={"read_preconditions": task.state.get("read_preconditions", [])},
                )
                data = tools.proposal_data(context, args)
                candidates[task.id] = (
                    data.request_key, data.base_revision, service.proposal_fingerprint(data)
                )
            else:
                candidates[task.id] = attempt.id, args.base_revision, None
        except (AppError, ValueError, TypeError):
            continue
    if not candidates and not previews:
        return {}, {}
    try:
        service.work(db, ctx, run.work_id)
    except AppError:
        return {}, {}
    return (
        _candidates(db, run, candidates),
        review.preview_receipts(db, ctx, run.work_id, previews),
    )
