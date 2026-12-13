"""Bound model retries and recover quota-blocked generations before submission."""

import hashlib
from datetime import timedelta
from urllib.parse import urlsplit

from sqlalchemy import UUID, Text, case, cast, func, literal_column, select

from app.models.creation import Creation
from app.models.generation import GenerationJob
from app.models.harness import ProductionAttempt as Attempt
from app.modules.harness import resources
from app.modules.harness.error_copy import localized_error

_SERVICE_DELAYS = (10, 60, 300, 900, 3600, 10800)
_MAX_WAIT = 7 * 86400


def model_origin(config):
    """Key a model wait by HTTP origin. Never store a URL, token, or path."""
    try:
        url = urlsplit(config["base_url"])
        if url.scheme not in {"http", "https"} or not url.hostname:
            return None
        port = url.port or (443 if url.scheme == "https" else 80)
        host = url.hostname.rstrip(".").encode("idna").decode("ascii").lower()
    except (ValueError, KeyError, TypeError, UnicodeError):
        return None
    return hashlib.sha256(f"{url.scheme}://{host}:{port}".encode()).hexdigest()


def select_model_wait(task, origin, now):
    """After an explicit switch, schedule only the chosen service's outstanding wait."""
    waits = task.state.get("model_waits")
    if not waits or not origin or task.status not in {"queued", "blocked"}:
        return
    if "retry_after" in task.state and not task.error.get("model_retry"):
        return  # An unrelated timer or a recovered tool action is never accelerated.
    if task.error and not task.error.get("model_retry"):
        return
    active = {key: saved for key, saved in waits.items() if saved["due"] > now}
    state = {k: v for k, v in task.state.items() if k not in {"model_waits", "retry_after"}}
    if active:
        state["model_waits"] = active
    match = active.get(origin)
    if match:
        state["retry_after"] = match["due"]
    task.error = match["error"] if match else {}
    task.state = state


def defer_model_request(run, task, state, error, detail, current, *, config=None):
    """Only for an unavailable model during inference, before any tool is dispatched."""
    limit = run.policy.get("max_model_service_retries")
    extended = limit is not None
    if not extended:
        limit = run.policy.get("max_retries", 2)
    # Existing policies share the original correction budget. Long chat runs
    # have a separate service allowance, never more media or approval retries.
    counter = "model_service_retries" if extended else "decision_retries"
    used = state.get(counter, 0)
    earliest = detail.get("retry_after_seconds", 0)
    if used >= limit or earliest > _MAX_WAIT:
        return False
    delay = max(earliest, _SERVICE_DELAYS[used] if extended else 2**used)
    # Spread simultaneous rate-limit releases. Persist the exact deadline so
    # restarts, early wake signals and duplicate inspections cannot move it.
    spread = min(60, delay / 5) * (task.id.int % 1000) / 1000
    due = current + timedelta(seconds=min(_MAX_WAIT, delay + spread))
    state.update({counter: used + 1, "retry_after": due.timestamp()})
    error["model_retry"] = {"at": due.isoformat(), "number": used + 1, "limit": limit}
    if config and (origin := model_origin(config)):
        # A → B → A must recover A's original deadline. The service retry
        # allowance is shared across routes and bounds the number of entries.
        waits = {
            key: saved for key, saved in state.get("model_waits", {}).items()
            if saved["due"] > current.timestamp()
        }
        state["model_waits"] = {**waits, origin: {"due": due.timestamp(), "error": dict(error)}}
    return True


def _generation_attempts(ids, *columns):
    from app.modules.harness.service import latest_attempt_query

    return latest_attempt_query(ids, *columns).where(
        Attempt.operation["tool"].astext == "media.generate"
    )


def generation_quota_tasks(db, tasks):
    """Changing policy needs only IDs, never private prompts or operation receipts."""
    ids = [t.id for t in tasks if t.error.get("code") == "QUOTA_EXCEEDED"]
    if not ids:
        return set()
    return set(db.scalars(_generation_attempts(ids, Attempt.task_id)))


def _retry_query(run, tasks, *, include_arguments=False):
    """Check both ledgers in one snapshot. Load arguments only for explicit retries."""
    if run.status in {"canceled", "succeeded", "superseded"}:
        return None
    ids = [
        t.id
        for t in tasks
        if t.status == "failed"
        and t.error.get("code") == "QUOTA_EXCEEDED"
        and not t.state.get("waiting_job_id")
        and not t.state.get("authorized_receipt_job_id")
        and t.error.get("recovery") != "resume_receipt"
        and not resources.needs_limit_update(t.error, run.policy)
    ]
    if not ids:
        return None

    operation = Attempt.operation
    key = operation["request_key"]
    # Historical operations omitted the key. An explicit null or malformed
    # key cannot prove absence of a submission, even if the attempt ID is unused.
    request_key = case(
        (key.is_(None), Attempt.id),
        (
            (func.jsonb_typeof(key) == "string") & func.pg_input_is_valid(key.astext, "uuid"),
            cast(key.astext, UUID),
        ),
    )
    created = select(Creation.id).where(
        Creation.project_id == run.project_id,
        Creation.created_by == run.created_by,
        Creation.request_key == request_key,
    ).correlate(Attempt)
    origin_task = GenerationJob.input_snapshot["harness_origin"]["task_id"].astext
    submitted = select(origin_task).where(
        GenerationJob.project_id == run.project_id,
        GenerationJob.input_snapshot.op("#>>")(literal_column("'{harness_origin,run_id}'"))
        == str(run.id),
        origin_task.in_([str(task_id) for task_id in ids]),
    )
    columns = [Attempt.task_id]
    if include_arguments:
        columns.append(operation["arguments"])
    return _generation_attempts(ids, *columns).where(
        Attempt.status == "failed",
        func.jsonb_typeof(operation["arguments"]) == "object",
        request_key.is_not(None),
        ~created.exists(),
        cast(Attempt.task_id, Text).not_in(submitted),
    )


def retryable_generation_ids(db, run, tasks):
    query = _retry_query(run, tasks)
    return set(db.scalars(query)) if query is not None else set()


def blocked_generation_actions(db, run, tasks):
    query = _retry_query(run, tasks, include_arguments=True)
    if query is None:
        return {}
    return {
        task_id: {"kind": "tool", "tool": "media.generate", "arguments": arguments}
        for task_id, arguments in db.execute(query)
    }


def control_error(run, task, *, blocked_actions=None):
    """Expose only controls that still have a manual retry allowance."""
    error = dict(task.error or {})
    if task.status != "failed" or not error:
        return error
    if error.get("code") == "QUOTA_EXCEEDED":
        # Chat snapshots cannot authorize paid work. The inspector refreshes
        # this decision against the creation and generation ledgers.
        error["retryable"] = blocked_actions is not None and task.id in blocked_actions
    closed = run.status in {"canceled", "succeeded", "superseded"}
    limit = run.policy.get("max_retries", 2)
    if error.get("recovery") == "resume_receipt":
        error["retryable"] = False
        if closed or task.state.get("receipt_retries", 0) >= limit:
            error["recovery"] = "inspect_existing_job_before_authorizing_new_generation"
            if not closed:
                error["retry_limit"] = "receipt"
    elif error.get("retryable") and (closed or task.state.get("retries", 0) >= limit):
        error["retryable"] = False
        if not closed:
            error["retry_limit"] = "step"
    return error


def error_view(db, run, task, *, blocked_actions=None):
    if blocked_actions is None and task.error.get("code") == "QUOTA_EXCEEDED":
        blocked_actions = retryable_generation_ids(db, run, [task])
    error = control_error(run, task, blocked_actions=blocked_actions)
    return localized_error(error)
