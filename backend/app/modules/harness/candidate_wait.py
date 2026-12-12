"""Persistent candidate decisions; no model polling and no automatic adoption."""

import copy
import uuid

from sqlalchemy import select

from app.core.errors import Conflict, NotFound
from app.core.localization import msg
from app.models.engineering import EngineeringChange
from app.models.harness import ProductionTask
from app.modules.harness.error_copy import error_fields


def begin(db, ctx, run, task, action):
    from app.modules.engineering.service import work

    if not run.work_id:
        raise Conflict(msg('harness.pleaseAssociateTheCandidateSWorkFirst'))
    work(db, ctx, run.work_id)
    change = db.execute(
        select(EngineeringChange.id, EngineeringChange.work_id, EngineeringChange.fingerprint)
        .where(EngineeringChange.id == action.change_id, EngineeringChange.work_id == run.work_id)
    ).one_or_none()
    if not change or change.work_id != run.work_id:
        raise NotFound(msg('harness.theProjectCandidateDoesNotBelongToRelatedWorks'))
    if change.fingerprint != action.fingerprint:
        raise Conflict(msg('harness.theCandidateVersionHasChangedPleaseReadTheFixed'))
    return {
        **copy.deepcopy(task.state),
        "waiting_candidate": {
            "change_id": str(change.id),
            "work_id": str(change.work_id),
            "fingerprint": change.fingerprint,
            "message": action.message,
        },
    }


def check_waiter(db, run, waiting, change):
    """Bind a chat decision to the very task that was presented for review."""
    if (
        run.work_id != change.work_id or run.revision != waiting.revision
        or run.status not in {"running", "needs_attention", "queued", "needs_plan_approval"}
        or run.context.get("guidance_pending")
    ):
        raise Conflict(msg("engineering.waitChanged"))
    target = db.scalar(
        select(ProductionTask.state["waiting_candidate"]).where(
            ProductionTask.id == waiting.task_id,
            ProductionTask.run_id == run.id,
            ProductionTask.status == "waiting_candidate",
        )
    )
    if (
        not target or target.get("work_id") != str(change.work_id)
        or target.get("change_id") != str(change.id)
        or target.get("fingerprint") != change.fingerprint
    ):
        raise Conflict(msg("engineering.waitChanged"))


def reconcile(db, run, *, rows=None):
    """Observe domain decision as a wake-up event. Caller holds run lock."""
    from app.modules.harness import service

    if run.status in {"canceled", "superseded"}:
        return
    if rows is None:
        rows = list(
            db.scalars(
                select(ProductionTask).where(
                    ProductionTask.run_id == run.id, ProductionTask.status == "waiting_candidate"
                )
            )
        )
    waiting = [t for t in rows if t.status == "waiting_candidate"]
    if not waiting:
        return
    pointers = {}
    for task in waiting:
        try:
            pointers[task.id] = uuid.UUID(str(task.state["waiting_candidate"]["change_id"]))
        except (ValueError, KeyError, TypeError):
            # Mark one damaged reference unavailable without rolling back its siblings.
            continue
    ids = set(pointers.values())
    changes = {
        c.id: c
        for c in db.execute(
            select(
                EngineeringChange.id, EngineeringChange.status, EngineeringChange.work_id,
                EngineeringChange.fingerprint, EngineeringChange.base_revision,
                EngineeringChange.committed_revision, EngineeringChange.decision_note,
                EngineeringChange.decision_by,
            )
            .where(EngineeringChange.work_id == run.work_id, EngineeringChange.id.in_(ids))
        )
    }
    for task in waiting:
        target = task.state.get("waiting_candidate") or {}
        change = changes.get(pointers.get(task.id))
        if (
            not change
            or change.work_id != run.work_id
            or change.fingerprint != target.get("fingerprint")
        ):
            task.status = "failed"
            task.error = {
                "code": "CANDIDATE_CHANGED",
                **error_fields(msg("worker.CANDIDATE_CHANGED.unavailable")),
                "retryable": False,
            }
            continue
        if change.status not in {"accepted", "rejected"}:
            continue
        decision = {
            **target,
            "status": change.status,
            "adopted": change.status == "accepted",
            "base_revision": change.base_revision,
            "committed_revision": change.committed_revision,
            "feedback": change.decision_note or "",
        }
        state = copy.deepcopy(task.state)
        state.pop("waiting_candidate", None)
        state["candidate_decision"] = decision
        task.state, task.status = state, "queued"
        service.event(db, run, "candidate.decided", {
            "task_id": str(task.id),
            "decision_by": str(change.decision_by) if change.decision_by else None,
            **decision,
        })
    db.flush()
