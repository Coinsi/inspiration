"""Recover a quota-blocked generation step only before any durable submission."""

import copy
import uuid

from sqlalchemy import literal_column, select

from app.models.creation import Creation
from app.models.generation import GenerationJob
from app.modules.harness.error_copy import localized_error


def generation_quota_attempts(db, tasks):
    from app.modules.harness.service import latest_attempts

    ids = [t.id for t in tasks if t.error.get("code") == "QUOTA_EXCEEDED"]
    return {
        key: attempt
        for key, attempt in latest_attempts(db, ids).items()
        if attempt.operation.get("tool") == "media.generate"
    }


def generation_quota_attempt(db, task):
    return generation_quota_attempts(db, [task]).get(task.id)


def blocked_generation_actions(db, run, tasks):
    """Verify the absence of BOTH types of durable submission for the whole batch."""
    if run.status in {"canceled", "succeeded", "superseded"}:
        return {}
    candidates = [
        t
        for t in tasks
        if t.status == "failed"
        and not t.state.get("waiting_job_id")
        and not t.state.get("authorized_receipt_job_id")
        and t.error.get("recovery") != "resume_receipt"
    ]
    attempts = generation_quota_attempts(db, candidates)
    keys = {}
    for task_id, attempt in attempts.items():
        if attempt.status != "failed" or not isinstance(attempt.operation.get("arguments"), dict):
            continue
        try:
            keys[task_id] = uuid.UUID(str(attempt.operation.get("request_key", attempt.id)))
        except ValueError:
            # An unknown idempotency key cannot establish that replay is safe.
            continue
    if not keys:
        return {}
    origin_task = GenerationJob.input_snapshot["harness_origin"]["task_id"].astext
    submitted = set(
        db.scalars(
            select(origin_task).where(
                GenerationJob.project_id == run.project_id,
                GenerationJob.input_snapshot.op("#>>")(literal_column("'{harness_origin,run_id}'"))
                == str(run.id),
                origin_task.in_([str(key) for key in keys]),
            )
        )
    )
    created = set(
        db.scalars(
            select(Creation.request_key).where(
                Creation.project_id == run.project_id,
                Creation.created_by == run.created_by,
                Creation.request_key.in_(list(keys.values())),
            )
        )
    )
    return {
        key: {
            "kind": "tool",
            "tool": "media.generate",
            "arguments": copy.deepcopy(attempts[key].operation["arguments"]),
        }
        for key, request_key in keys.items()
        if str(key) not in submitted and request_key not in created
    }


def blocked_generation_action(db, run, task):
    return blocked_generation_actions(db, run, [task]).get(task.id)


def error_view(db, run, task, *, blocked_actions=None):
    error = dict(task.error or {})
    if error.get("code") == "QUOTA_EXCEEDED":
        if blocked_actions is None:
            blocked_actions = blocked_generation_actions(db, run, [task])
        error["retryable"] = task.id in blocked_actions and task.state.get(
            "retries", 0
        ) < run.policy.get("max_retries", 2)
    return localized_error(error)
