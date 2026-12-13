"""Reconcile durable media jobs without submitting or charging a second time.

Callers hold the production run row lock. These functions never dispatch work or
commit transactions. Paused runs may receive finished receipts but stay paused;
canceled/superseded tasks never publish late output into the current plan.
"""

import copy
import hashlib
import json
import uuid

from sqlalchemy import and_, case, literal_column, or_, select, tuple_
from sqlalchemy.orm import load_only

from app.core.errors import AppError, NotFound
from app.core.localization import msg
from app.models.generation import GenerationJob
from app.models.harness import ProductionTask
from app.modules.generation.error_copy import job_error_reference
from app.modules.generation.jobs import available_targets
from app.modules.harness import service
from app.modules.harness.error_copy import error_fields
from app.modules.harness.media_tools import job_observation, output_records


def _receipt(data):
    return {
        "tool": "media.job_observe",
        "version": 1,
        "contract_version": 1,
        "effect": "read",
        "status": "succeeded",
        "data": data,
        "adopted": False,
    }


def _record(db, run, task, kind, payload):
    item = {"task_id": str(task.id), **payload}
    service.event(db, run, kind, item)
    return {"kind": kind, **item}


def _receipt_hash(receipt):
    return hashlib.sha256(
        json.dumps(receipt, sort_keys=True, ensure_ascii=False, default=str).encode()
    ).hexdigest()


def _store_receipt(task, receipt):
    fingerprint = _receipt_hash(receipt)
    if task.state.get("waiting_job_fingerprint") == fingerprint:
        return False
    task.state = {
        **task.state,
        "waiting_job_fingerprint": fingerprint,
        "job_receipt": receipt,
        "job_receipt_observed_at": service.now().timestamp(),
    }
    return True


def _waiting_job_id(state):
    try:
        return uuid.UUID(str(state.get("waiting_job_id")))
    except (ValueError, TypeError):
        return None


def _observed_jobs(db, run, ids):
    """Keep private handles and request snapshots out of routine wait cycles."""
    if not ids:
        return {}
    job = GenerationJob
    needs_route = or_(job.status.in_(("canceled", "failed")), job.error.is_not(None))
    can_resume = and_(
        job.status == "failed",
        job.actual_cost.is_(None),
        job.routing_state["phase"].astext.in_(("accepted", "generated")),
    )
    # Use projections instead of partially populating the session identity map.
    # A recovery decision sees one consistent version of routing and submission.
    rows = db.execute(
        select(
            job.id, job.target_id, job.target_type, job.provider, job.status,
            job.actual_cost, job.estimated_cost, job.error,
            case((needs_route, job.routing_state)).label("routing_state"),
            case((can_resume, job.external_job_id)).label("external_job_id"),
            case((can_resume, job.input_snapshot)).label("input_snapshot"),
        ).where(
            job.project_id == run.project_id, job.created_by == run.created_by, job.id.in_(ids)
        )
    )
    return {j.id: j for j in rows}


def _changed_waits(db, run, rows, hints, refs, owned, targets, outputs):
    """Never assign projected fields to the ORM state. Rehydrate all changes at once."""
    changed, hydrate = [], []
    for task in rows:
        hint = hints.get(task.id)
        if hint:
            job_id = refs[task.id]
            job = owned.get(job_id)
            if (
                job and job.status in {"queued", "running"}
                and (job.target_type, job.target_id) in targets
                and not hint["has_missing_output"] and hint["waiting_job_fingerprint"]
            ):
                live = _receipt(job_observation(job, outputs.get(job_id, [])))
                if hint["waiting_job_fingerprint"] == _receipt_hash(live):
                    continue
            hydrate.append(task.id)
            del hints[task.id]
        changed.append(task)
    if hydrate:
        db.scalars(
            select(ProductionTask)
            .where(ProductionTask.run_id == run.id, ProductionTask.id.in_(hydrate))
            .options(load_only(ProductionTask.state, ProductionTask.error))
            .execution_options(populate_existing=True)
        ).all()
    return changed


def poll_waiting(db, run, *, rows=None, ctx=None, wait_hints=None):
    """Refresh waiting_job tasks and return newly recorded transition events."""
    if run.status in {"canceled", "superseded"}:
        return []
    if rows is None:
        rows = list(
            db.scalars(
                select(ProductionTask)
                .where(
                    ProductionTask.run_id == run.id,
                    or_(
                        ProductionTask.status == "waiting_job",
                        and_(
                            ProductionTask.status == "uncertain",
                            ProductionTask.error["code"].astext == "RESULT_NOT_MATERIALIZED",
                        ),
                    ),
                )
                .order_by(ProductionTask.created_at, ProductionTask.id)
            )
        )
    else:
        rows = [
            t
            for t in rows
            if t.status == "waiting_job"
            or (t.status == "uncertain" and t.error.get("code") == "RESULT_NOT_MATERIALIZED")
        ]
    if not rows:
        return []
    if ctx is None:
        service.execution_context(db, run)
    hints = wait_hints or {}
    refs = {t.id: _waiting_job_id(hints.get(t.id) or t.state) for t in rows}
    ids = set(refs.values()) - {None}
    owned = _observed_jobs(db, run, ids)
    targets = available_targets(db, run.project_id, owned.values())
    outputs = output_records(db, run.project_id, list(owned))
    if hints:
        rows = _changed_waits(db, run, rows, hints, refs, owned, targets, outputs)
    changed = []
    for task in rows:
        job_id = refs[task.id]
        if not job_id:
            task.status = "uncertain"
            task.error = {
                "code": "JOB_REFERENCE_MISSING",
                **error_fields(msg("worker.JOB_REFERENCE_MISSING.missing")),
                "retryable": False,
            }
            changed.append(_record(db, run, task, "task.job_unresolved", task.error))
            continue
        job = owned.get(job_id)
        if not job:
            task.status = "uncertain"
            task.error = {
                "code": "JOB_REFERENCE_INVALID",
                **error_fields(msg("worker.JOB_REFERENCE_INVALID.missing")),
                "retryable": False,
            }
            changed.append(_record(db, run, task, "task.job_unresolved", task.error))
            continue
        if (job.target_type, job.target_id) not in targets:
            exc = NotFound(msg("generation.theTargetDoesNotExist"))
            task.status = "uncertain"
            task.error = {"code": exc.code, **error_fields(exc.message), "retryable": False}
            changed.append(_record(db, run, task, "task.job_unresolved", task.error))
            continue
        data = job_observation(job, outputs.get(job_id, []))
        receipt = _receipt(data)
        updated = _store_receipt(task, receipt)
        if job.status != "succeeded" and "missing_output_since" in task.state:
            task.state = {k: v for k, v in task.state.items() if k != "missing_output_since"}
        if job.status in {"failed", "canceled"}:
            from app.modules.harness.recovery_tools import resume_problem

            uncertain = (job.routing_state or {}).get("harness_delivery", {}).get(
                "recovery"
            ) == "uncertain" or (job.routing_state or {}).get("phase") in {
                "dispatching",
                "submission_unknown",
            }
            task.status = "uncertain" if uncertain else "failed"
            task.error = {
                "code": "GENERATION_SUBMISSION_UNCERTAIN"
                if uncertain
                else "GENERATION_JOB_FAILED"
                if job.status == "failed"
                else "GENERATION_JOB_CANCELED",
                **error_fields(job_error_reference(job) or msg("harness.canceledJobResultsKept")),
                "job_id": str(job.id),
                "retryable": False,
                "recovery": "resume_receipt"
                if not uncertain and resume_problem(job) is None
                else "inspect_existing_job_before_authorizing_new_generation",
            }
            task.result = receipt
            if job.actual_cost == 0 and not data.get("outputs"):
                from app.modules.harness.resources import settle_units

                for key, entry in run.context.get("resource_reservations", {}).items():
                    if entry.get("job_id") == str(job.id):
                        settle_units(run, key, {unit: 0 for unit in entry["reserved"]})
            changed.append(_record(db, run, task, "task.job_failed", task.error))
        elif job.status == "succeeded" and data["records_ready"]:
            state = copy.deepcopy(task.state)
            state.pop("missing_output_since", None)
            state["validation_job_id"] = str(job.id)
            state["steps"] = [
                *state.get("steps", []),
                {
                    "fingerprint": state["waiting_job_fingerprint"],
                    "receipt": receipt,
                },
            ][-20:]
            task.state, task.error, task.result = state, {}, receipt
            task.status = "validating_job"
            changed.append(
                _record(
                    db,
                    run,
                    task,
                    "task.job_completed",
                    {
                        "job_id": str(job.id),
                        "status": task.status,
                        "records_ready": True,
                        "materialized": False,
                    },
                )
            )
        elif job.status == "succeeded":
            since = task.state.get("missing_output_since")
            if since is None:
                task.state = {**task.state, "missing_output_since": service.now().timestamp()}
            elif task.status != "uncertain" and service.now().timestamp() - since >= 900:
                task.status = "uncertain"
                changed.append(
                    _record(db, run, task, "task.output_repair_required", {"job_id": str(job.id)})
                )
            task.error = {
                "code": "RESULT_NOT_MATERIALIZED",
                **error_fields(msg("worker.RESULT_NOT_MATERIALIZED.unreadable")),
                "job_id": str(job.id),
                "retryable": False,
                "recovery": "repair_or_reconcile_existing_output",
            }
            if updated:
                changed.append(_record(db, run, task, "task.output_unavailable", task.error))
        elif updated:
            changed.append(
                _record(
                    db,
                    run,
                    task,
                    "task.job_progress",
                    {
                        "job_id": str(job.id),
                        "status": job.status,
                    },
                )
            )
    db.flush()
    return changed


def _recover_generation(db, run, task, attempt):
    if attempt.operation.get("tool") == "media.resume_receipt":
        from app.modules.harness.recovery_tools import MARKER

        try:
            job = db.get(GenerationJob, uuid.UUID(attempt.operation["arguments"]["job_id"]))
        except (KeyError, TypeError, ValueError):
            return []
        if not job or job.project_id != run.project_id or job.created_by != run.created_by:
            return []
        saved = (job.routing_state or {}).get(MARKER, {})
        frozen = saved.get("frozen", {})
        if (
            frozen.get("run_id") != str(run.id)
            or frozen.get("task_id") != str(task.id)
            or str(attempt.id) not in saved.get("request_keys", [])
        ):
            return []
        return [job]
    return _generation_matches(db, run, [attempt]).get(task.id, [])


def _generation_matches(db, run, attempts):
    keys = {
        (str(a.task_id), a.operation.get("request_key", str(a.id))): a.task_id for a in attempts
    }
    if not keys:
        return {}
    origin = GenerationJob.input_snapshot["harness_origin"]
    task, request = origin["task_id"].astext, origin["request_key"].astext
    rows = db.execute(
        select(GenerationJob, task, request)
        .options(load_only(GenerationJob.id))
        .where(
            GenerationJob.project_id == run.project_id,
            GenerationJob.created_by == run.created_by,
            GenerationJob.input_snapshot.op("#>>")(literal_column("'{harness_origin,run_id}'"))
            == str(run.id),
            tuple_(task, request).in_(keys),
        )
    )
    matches = {}
    for job, task_id, key in rows:
        matches.setdefault(keys[task_id, key], []).append(job)
    return matches


def _recover_preview(db, ctx, run, attempt):
    from app.modules.engineering import review
    from app.modules.engineering import service as engineering

    args = attempt.operation.get("arguments", {})
    try:
        work_id, change_id = uuid.UUID(args["work_id"]), uuid.UUID(args["change_id"])
        if work_id != run.work_id:
            return []
        engineering.work(db, ctx, work_id)
        change = review.get_change(db, work_id, change_id)
        if change.fingerprint != args.get("fingerprint"):
            return []
    except (KeyError, ValueError, TypeError, AppError):
        return []
    output_id = args.get("output_id")
    if output_id is None and not change.timeline_update:
        roots = change.snapshot.get("native_roots", {})
        if len(roots) != 1:
            return []
        output_id = next(iter(roots))
    # Match the exact business idempotency key used by review.preview, including
    # a previously failed job's explicit retry. Never pick a different output.
    job = review.find_preview(db, ctx, change, output_id)
    return [job] if job and job.created_by == run.created_by else []


def _retry_local_intent(run, task, attempt):
    """Retry only before a durable outbox entry exists, under the run lock.

    The original lease must pass that same lock before it can enqueue. A late
    worker either committed a visible job already, or can no longer enqueue.
    These two tools have no external side effect before that transaction.
    """
    from app.modules.harness.checkpoint import decision_proof
    from app.modules.harness.process_tools import local_request_key

    op = attempt.operation
    name, args = op.get("tool"), op.get("arguments")
    if (
        name not in {"media.process", "media.export_timeline"}
        or task.error.get("code") not in {"LEASE_EXPIRED", "EXECUTION_ERROR"}
        or op.get("task_revision") != task.revision
        or not isinstance(args, dict)
        or not op.get("request_key")
        or op["request_key"] != local_request_key(task, name, args)
    ):
        return False
    key = op["request_key"]
    if any(
        prefix + key in run.context.get("resource_reservations", {})
        for prefix in ("preview:", "process:")
    ) or key in run.context.get("preview_reservations", {}):
        return False  # A previous binding survived. Never manufacture its replacement.
    retries = task.state.get("local_dispatch_retries", {})
    if retries.get(key, 0) >= run.policy.get("max_retries", 2):
        return False
    state = {
        **task.state,
        "local_dispatch_retries": {**retries, key: retries.get(key, 0) + 1},
    }
    if task.kind == "agent":
        from app.modules.harness import assembly

        # A server-prepared export remains bound on the task until dispatch.
        approved = (
            name == assembly.EXPORT and assembly.pending_step(state)
            and state["pending_action"].get("tool") == name
            and assembly.matches(state["pending_action"]["arguments"], args)
        )
        if not approved:
            if not op.get("input_hash"):
                return False
            state.update(
                pending_action={"kind": "tool", "tool": name, "arguments": args},
                pending_memory_versions=op.get("memory_versions", {}),
                pending_model_context=decision_proof(op),
            )
    elif (
        task.kind != "tool"
        or task.specification.get("tool") != name
        or task.specification.get("arguments") != args
    ):
        return False
    task.state = state
    task.status, task.error, task.lease_token, task.lease_expires_at = "queued", {}, None, None
    attempt.status = "reconciled"
    return True


def recover_uncertain(db, run, *, rows=None, ctx=None):
    """Reattach only an unambiguous persisted job matching the original operation.

    A missing match is not proof that no external submission occurred. Leave it
    uncertain rather than creating a fresh attempt or replacing a request key.
    Local operations backed by a single transaction have a narrower retry path.
    """
    if run.status in {"canceled", "superseded"}:
        return []
    if rows is None:
        rows = service.tasks(db, run)
    rows = [
        t
        for t in rows
        if t.status == "uncertain"
        and t.error.get("code")
        not in {"GENERATION_SUBMISSION_UNCERTAIN", "RESULT_NOT_MATERIALIZED"}
    ]
    if not rows:
        return []
    ctx = ctx or service.execution_context(db, run)
    attempts = service.latest_attempts(db, [t.id for t in rows])
    media = _generation_matches(
        db,
        run,
        [
            a
            for a in attempts.values()
            if a.operation.get("tool") in {
                "media.generate", "media.process", "media.export_timeline"
            }
        ],
    )
    # Scheduler rows normally omit specifications. Load only interrupted local
    # tool contracts in one batch when recovery has to compare their arguments.
    missing = [
        t.id for t in rows
        if t.kind == "tool" and t.id not in media and t.id in attempts
        and attempts[t.id].operation.get("tool") in {"media.process", "media.export_timeline"}
        and "specification" not in vars(t)
    ]
    if missing:
        db.scalars(
            select(ProductionTask).where(ProductionTask.id.in_(missing))
            .options(load_only(ProductionTask.specification))
        ).all()
    changed = []
    for task in rows:
        attempt = attempts.get(task.id)
        if not attempt:
            continue
        phase = attempt.operation.get("phase")
        if phase == "decided" and attempt.operation.get("decision"):
            # Decision was checked and persisted. No tool had begun. Revalidate
            # its proof, access and memory in the next leased task instead of
            # issuing a second model request.
            from app.modules.harness.checkpoint import decision_proof

            task.state = {
                **task.state,
                "pending_action": attempt.operation["decision"],
                "pending_memory_versions": attempt.operation.get("memory_versions", {}),
                "pending_model_context": decision_proof(attempt.operation),
            }
            task.status, task.lease_token, task.lease_expires_at, task.error = (
                "queued", None, None, {},
            )
            attempt.status = "reconciled"
            changed.append(
                _record(db, run, task, "task.safe_recovered", {"phase": "decided"})
            )
            continue
        if phase == "decision" and task.state.get("decision_recoveries", 0) < run.policy.get(
            "max_retries", 2
        ):
            # A lost decision has no tool side effects. Its model reservation is
            # retained; a new bounded decision uses the current application state.
            task.state = {
                **task.state,
                "decision_recoveries": task.state.get("decision_recoveries", 0) + 1,
            }
            task.status, task.lease_token, task.lease_expires_at, task.error = (
                "queued",
                None,
                None,
                {},
            )
            attempt.status = "reconciled"
            changed.append(
                _record(db, run, task, "task.decision_recovered", {"attempt_id": str(attempt.id)})
            )
            continue
        if phase == "sandbox":
            # The grant is consumed before any network call. If the process died
            # later, a missing artifact cannot authorize another billable command.
            from app.models.harness import SandboxExecution

            ident = uuid.UUID(attempt.operation["execution_id"])
            sandbox = db.get(SandboxExecution, ident)
            if sandbox and sandbox.task_id == task.id and sandbox.state == "approved":
                task.status, task.error = "queued", {}
                task.lease_token, task.lease_expires_at = None, None
                attempt.status = "reconciled"
                changed.append(_record(db, run, task, "task.safe_recovered", {"phase": phase}))
            elif task.error.get("code") != "SANDBOX_INTERRUPTED":
                if sandbox and sandbox.state in {"running", "creating"}:
                    sandbox.state = "interrupted"
                task.error = {
                    "code": "SANDBOX_INTERRUPTED", "retryable": False,
                    **error_fields(msg("sandbox.interrupted")),
                }
                changed.append(_record(db, run, task, "task.sandbox_interrupted", task.error))
            continue
        if phase in {"claimed", "validate"}:
            # Neither phase sends a model/provider request. Revalidate using the
            # same persisted output; never submit a new generation to recover it.
            task.status = "validating_job" if phase == "validate" else "queued"
            task.lease_token, task.lease_expires_at, task.error = None, None, {}
            attempt.status = "reconciled"
            changed.append(_record(db, run, task, "task.safe_recovered", {"phase": phase}))
            continue
        if phase != "tool":
            continue
        name = attempt.operation.get("tool")
        if name in {"engineering.compose", "engineering.propose", "engineering.selective_edit"}:
            from app.models.engineering import EngineeringChange

            key = (
                attempt.operation.get("arguments", {}).get("request_key")
                if name == "engineering.propose"
                else str(attempt.id)
            )
            try:
                change = db.scalar(
                    select(EngineeringChange).where(
                        EngineeringChange.work_id == run.work_id,
                        EngineeringChange.request_key == uuid.UUID(str(key)),
                    )
                )
            except (ValueError, TypeError):
                change = None
            if change:
                receipt = {
                    "tool": name,
                    "status": "succeeded",
                    "adopted": False,
                    "data": {
                        "id": str(change.id),
                        "change_id": str(change.id),
                        "work_id": str(change.work_id),
                        "fingerprint": change.fingerprint,
                        "base_revision": change.base_revision,
                        "status": change.status,
                        "recovered": True,
                        "note": "候选写入已核实；需要预览时读取候选选择固定输出，不重新制作。",
                    },
                }
                task.state = {
                    **task.state,
                    "steps": [*task.state.get("steps", []), {"receipt": receipt}][-20:],
                }
                task.status = "succeeded" if task.kind == "tool" else "queued"
                task.result, task.error, task.lease_token, task.lease_expires_at = (
                    receipt,
                    {},
                    None,
                    None,
                )
                attempt.status, attempt.result = "reconciled", receipt
                changed.append(
                    _record(
                        db, run, task, "task.candidate_recovered", {"change_id": str(change.id)}
                    )
                )
            # A missing synchronous transaction cannot have made an external
            # call, but retain uncertainty until its original transaction exits.
            continue
        if name == "work.prepare" and run.work_id:
            task.status, task.error = "queued", {}
            task.lease_token, task.lease_expires_at = None, None
            attempt.status = "reconciled"
            changed.append(_record(db, run, task, "task.safe_recovered", {"tool": name}))
            continue
        if name in {"media.generate", "media.process", "media.export_timeline"}:
            matches = media.get(task.id, [])
        elif name == "media.resume_receipt":
            matches = _recover_generation(db, run, task, attempt)
        elif name == "engineering.preview":
            matches = _recover_preview(db, ctx, run, attempt)
        else:
            from app.modules.tools.capabilities import get_capability

            try:
                cap = get_capability(name)
            except AppError:
                continue
            if cap.policy and cap.policy.idempotency in {"read_only", "proposal_only"}:
                task.status, task.error = "queued", {}
                task.lease_token, task.lease_expires_at = None, None
                attempt.status = "reconciled"
                changed.append(_record(db, run, task, "task.safe_recovered", {"tool": name}))
            continue
        if not matches and _retry_local_intent(run, task, attempt):
            changed.append(_record(db, run, task, "task.safe_recovered", {"tool": name}))
            continue
        if len(matches) != 1:
            continue
        job = matches[0]
        # Losing the response must consume the same pending action as
        # successful dispatch. Otherwise validation can queue it again.
        state = dict(task.state)
        if pending := state.get("pending_action"):
            from app.modules.tools.registry import fingerprint

            if (
                pending.get("kind") != "tool" or pending.get("tool") != name
                or fingerprint(pending.get("arguments")) != fingerprint(
                    attempt.operation.get("arguments")
                )
            ):
                continue
            for field in (
                "pending_action", "pending_memory_versions", "pending_model_context",
                "pending_retry", "authorized_receipt_job_id",
            ):
                state.pop(field, None)
        if name == "engineering.preview":
            # The preview can commit before runtime.apply binds its reservation
            # to the returned job. Restore that exact binding after a lost
            # receipt, or settle_media would retain the full estimate forever.
            resource_key = "preview:" + str(attempt.id)
            entries = copy.deepcopy(run.context.get("resource_reservations", {}))
            entry = entries.get(resource_key)
            if entry is not None:
                args = attempt.operation.get("arguments", {})
                selection = {
                    "change_id": args.get("change_id"),
                    "output_id": args.get("output_id"),
                }
                if run.context.get("preview_reservations", {}).get(
                    str(attempt.id)
                ) != selection or entry.get("job_id") not in {None, str(job.id)}:
                    continue  # Never settle another candidate's reservation.
                entries[resource_key] = {**entry, "job_id": str(job.id)}
                run.context = {**run.context, "resource_reservations": entries}
        task.status, task.lease_token, task.lease_expires_at, task.error = (
            "waiting_job",
            None,
            None,
            {},
        )
        task.state = {
            **state,
            "waiting_job_id": str(job.id),
            "waiting_tool": name,
            "recovered_attempt_id": str(attempt.id),
        }
        attempt.status = "reconciled"
        attempt.result = {**attempt.result, "recovered_job_id": str(job.id)}
        changed.append(
            _record(
                db,
                run,
                task,
                "task.job_recovered",
                {
                    "job_id": str(job.id),
                    "attempt_id": str(attempt.id),
                    "resubmitted": False,
                },
            )
        )
    db.flush()
    return changed
