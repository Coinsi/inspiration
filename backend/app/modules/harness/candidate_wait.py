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
    change = db.get(EngineeringChange, action.change_id)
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
        for c in db.scalars(
            select(EngineeringChange)
            .where(EngineeringChange.work_id == run.work_id, EngineeringChange.id.in_(ids))
            .execution_options(populate_existing=True)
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
        }
        state = copy.deepcopy(task.state)
        state.pop("waiting_candidate", None)
        state["candidate_decision"] = decision
        task.state, task.status = state, "queued"
        service.event(db, run, "candidate.decided", {"task_id": str(task.id), **decision})
    db.flush()
