"""Shared application resource ceilings; reservations survive worker restarts."""

from sqlalchemy import BigInteger, cast, func, or_, select, text, tuple_

from app.core.config import settings
from app.core.errors import QuotaExceeded, RunLimitExceeded
from app.core.localization import msg
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask

LIMITS = {
    "model_tokens": ("max_model_tokens", 4000000),
    "output_storage_bytes": ("max_output_storage_bytes", 2147483648),
    "media_transfer_bytes": ("max_media_transfer_bytes", 4294967296),
}
_DEFAULTS = {field: default for field, default in LIMITS.values()} | {"max_preview_jobs": 12}


def reserve_units(run, key, amounts, *, job_id=None, pending_jobs=()):
    """Reserve before side effects. Unknown consumption never becomes zero."""
    if not amounts or any(
        unit not in LIMITS or not isinstance(amount, int) or isinstance(amount, bool) or amount < 0
        for unit, amount in amounts.items()
    ):
        raise QuotaExceeded(msg('harness.theResourceReservationMustUseKnownUnitsAndNon'))
    entries = dict(run.context.get("resource_reservations", {}))
    if key in entries:
        if entries[key]["reserved"] != amounts:
            raise QuotaExceeded(
                msg("harness.theSameResourceReservationCannotBeUsedForDifferentOperations")
            )
        if job_id and entries[key].get("job_id") not in {None, str(job_id)}:
            raise QuotaExceeded(msg('harness.theSameResourceCannotBeReservedForAnotherTask'))
        if job_id and not entries[key].get("job_id"):
            entries[key] = {**entries[key], "job_id": str(job_id)}
            run.context = {**run.context, "resource_reservations": entries}
        return
    blocked, waiting = {}, None
    for unit, amount in amounts.items():
        field, default = LIMITS[unit]
        used = sum(
            e.get("actual", {}).get(unit, e["reserved"].get(unit, 0)) for e in entries.values()
        )
        if used + amount > run.policy.get(field, default):
            # Wait only for active sibling jobs that can return this capacity.
            releasable = [
                e
                for e in entries.values()
                if e.get("job_id") in pending_jobs
                and e.get("reserved", {}).get(unit, 0)
                and unit not in e.get("actual", {})
            ]
            if (
                unit != "model_tokens"
                and releasable
                and (
                    used - sum(e["reserved"][unit] for e in releasable) + amount
                    <= run.policy.get(field, default)
                )
            ):
                waiting = waiting or unit
                continue
            blocked[field] = used + amount
    if blocked:
        unit = next(unit for unit in amounts if LIMITS[unit][0] in blocked)
        raise RunLimitExceeded(
            msg("harness.theBudgetForThisProductionIsInsufficientUnitThe", unit=unit), blocked
        )
    if waiting:
        raise QuotaExceeded(
            msg("harness.theBudgetForThisProductionIsInsufficientUnitThe", unit=waiting),
            {"capacity": dict(amounts)},
        )
    entries[key] = {
        "reserved": dict(amounts),
        "actual": {},
        "status": "reserved",
        "job_id": str(job_id) if job_id else None,
    }
    run.context = {**run.context, "resource_reservations": entries}


def ensure_limits(run):
    blocked = {}
    for unit, state in summary(run).items():
        used = state["measured"] + state["reserved_or_unknown"]
        if used > state["limit"]:
            blocked[LIMITS[unit][0]] = used
    if blocked:
        unit = next(unit for unit in LIMITS if LIMITS[unit][0] in blocked)
        raise RunLimitExceeded(
            msg("harness.thisProductionHasExceededTheResourceLimitUnitPlease", unit=unit), blocked
        )


def needs_limit_update(error, policy):
    detail = error.get("detail", {})
    if not isinstance(detail, dict) or "run_limits" not in detail:
        return False
    required = detail["run_limits"]
    return not RunLimitExceeded.valid(required) or any(
        policy.get(field, _DEFAULTS[field]) < minimum for field, minimum in required.items()
    )


def limit_relieved(error, before, after):
    """A policy patch can clear only the resource shortage it actually resolves."""
    if error.get("code") != "QUOTA_EXCEEDED":
        return False
    detail = error.get("detail", {})
    if not isinstance(detail, dict) or detail.keys() - {"run_limits"}:
        return False
    if "run_limits" in detail:
        return needs_limit_update(error, before) and not needs_limit_update(error, after)

    # Older worker receipts carried a template and unit but no numeric threshold.
    # Never infer a resumable shortage from localized prose or an untyped quota.
    key = error.get("message_key")
    if key == "harness.theNumberOfPreviewAttemptsForThisProductionHas":
        field = "max_preview_jobs"
    elif key in (
        "harness.theBudgetForThisProductionIsInsufficientUnitThe",
        "harness.thisProductionHasExceededTheResourceLimitUnitPlease",
    ):
        args = error.get("message_args")
        unit = args.get("unit") if isinstance(args, dict) else None
        if not isinstance(unit, str) or unit not in LIMITS:
            return False
        field = LIMITS[unit][0]
    else:
        return False
    return after[field] > before.get(field, _DEFAULTS[field])


def settle_units(run, key, actual):
    entries = dict(run.context.get("resource_reservations", {}))
    if key not in entries:
        return
    valid = {
        unit: amount
        for unit, amount in actual.items()
        if unit in entries[key]["reserved"]
        and isinstance(amount, int)
        and not isinstance(amount, bool)
        and amount >= 0
    }
    entries[key] = {
        **entries[key],
        "actual": {**entries[key].get("actual", {}), **valid},
        "status": "measured" if valid else "unknown",
    }
    run.context = {**run.context, "resource_reservations": entries}


def reserve_model(run, ticket, packet, media, *, attempt=None, system=None):
    import json

    from app.adapters.model_sdk import json_system
    from app.modules.harness.kernel import SYSTEM

    # Tokenization and media accounting differ by provider. This is an explicit
    # conservative reservation, not an invented billed-token measurement.
    body = json.dumps(packet, ensure_ascii=False, default=str)
    text = len((json_system(system or SYSTEM) + body).encode("utf-8"))
    media_allowance = 32768 * len(media)
    amounts = {
        "model_tokens": text + media_allowance + run.policy.get("max_model_output_tokens", 8192)
    }
    if media:
        # Count the application payload sent for this observation (including
        # base64 expansion), not a claim about provider/CDN billed wire traffic.
        amounts["media_transfer_bytes"] = len(json.dumps(media, default=str).encode("utf-8"))
    key = "model:" + ticket["attempt_id"]
    if attempt is not None:
        if str(attempt.id) != ticket["attempt_id"]:
            raise ValueError("Reservation belongs to a different attempt")
        if prior := attempt.operation.get("model_reservation"):
            if prior["reserved"] != amounts:
                raise QuotaExceeded(
                    msg("harness.theSameResourceReservationCannotBeUsedForDifferentOperations")
                )
            return
    reserve_units(run, key, amounts)
    if attempt is not None:
        attempt.operation = {
            **attempt.operation,
            "model_reservation": run.context["resource_reservations"][key],
        }


def settle_model(run, ticket, usage, *, attempt=None):
    """Keep individual charges on their attempt and only a small live window on the run."""
    key = "model:" + ticket["attempt_id"]
    if attempt is not None:
        if str(attempt.id) != ticket["attempt_id"]:
            raise ValueError("Settlement belongs to a different attempt")
        if attempt.operation.get("model_reservation", {}).get("status") in {"measured", "unknown"}:
            return
    value = (usage or {}).get("total_tokens") if isinstance(usage, dict) else None
    settle_units(run, key, {"model_tokens": value} if isinstance(value, int) else {})
    entries = dict(run.context.get("resource_reservations", {}))
    if attempt is None or key not in entries:
        return
    attempt.operation = {**attempt.operation, "model_reservation": entries[key]}
    # Only fold entries that have an immutable, individual receipt. Existing
    # reservations from earlier versions and calls still in flight stay intact.
    entries[key] = {**entries[key], "on_attempt": True}
    recorded = [name for name, item in entries.items() if item.get("on_attempt")]
    if len(recorded) > 24:
        for name in recorded:
            if name == key:
                continue
            item = entries.pop(name)
            for unit, amount in item["reserved"].items():
                known = unit in item["actual"]
                bucket = "ledger:measured" if known else "ledger:unknown"
                subtotal = dict(entries.get(bucket, {}).get("reserved", {}))
                subtotal[unit] = subtotal.get(unit, 0) + item["actual"].get(unit, amount)
                entries[bucket] = {
                    "reserved": subtotal, "actual": subtotal if known else {},
                    "status": "measured" if known else "unknown", "job_id": None,
                }
    run.context = {**run.context, "resource_reservations": entries}


def settle_media(db, run, job_id, *, outputs=None):
    # The validation worker has just read these under the job lock. Reuse that
    # exact set, keeping the estimate if any output still lacks a byte count.
    if outputs is None:
        from app.modules.harness.media_tools import output_records

        outputs = output_records(db, run.project_id, [job_id]).get(job_id, [])
    if not outputs or any(r["size_bytes"] is None for r in outputs):
        return
    size = sum(r["size_bytes"] for r in outputs)
    for key, entry in list(run.context.get("resource_reservations", {}).items()):
        if entry.get("job_id") == str(job_id):
            settle_units(
                run, key, {"output_storage_bytes": int(size), "media_transfer_bytes": int(size)}
            )


def summary(run):
    entries = run.context.get("resource_reservations", {})
    result = {}
    for unit, (field, default) in LIMITS.items():
        measured = sum(e.get("actual", {}).get(unit, 0) for e in entries.values())
        reserved = sum(
            e["reserved"].get(unit, 0) for e in entries.values() if unit not in e.get("actual", {})
        )
        limit = run.policy.get(field, default)
        result[unit] = {
            "measured": measured,
            "reserved_or_unknown": reserved,
            "limit": limit,
            "remaining": max(0, limit - measured - reserved),
        }
    return result


def execution_summary(run, rows):
    """Use the same counters as admission, including replaced steps and failed attempts.

    Do not calculate wall time since creation or load attempt history on reads.
    Active work is included when a lease closes. Legacy runs without a counter
    expose null until their first admission backfills the ledger under lock.
    """
    attempts = [row.attempts for row in rows]
    return {
        "actions": sum(attempts),
        "peak_attempts": max(attempts, default=0),
        "active_ms": run.active_elapsed_ms,
        "preview_jobs": len(run.context.get("preview_reservations") or {}),
        "tasks": len(attempts),
    }


EXECUTION_STOPS = frozenset({"TOTAL_ACTION_LIMIT", "ACTIVE_TIME_LIMIT"})
MODEL_STOP = "MODEL_CONFIGURATION_REQUIRED"
DISPATCH_STOPS = EXECUTION_STOPS | {MODEL_STOP, "PERMISSION_REVOKED", "FORMAT_VERSION_UNSUPPORTED"}


def execution_stop(db, run, rows):
    """Shared between claim and manual recovery while holding the run lock."""
    if sum(t.attempts for t in rows) >= run.policy.get("max_total_actions", 240):
        return "TOTAL_ACTION_LIMIT", msg("worker.TOTAL_ACTION_LIMIT.reached")
    if active_seconds(db, run, rows) >= run.policy.get("max_active_seconds", 7200):
        return "ACTIVE_TIME_LIMIT", msg("worker.ACTIVE_TIME_LIMIT.reached")
    return None


def active_seconds(db, run, rows=None):
    """Closed work is charged once under the run lock. Waiting is always free."""
    from app.modules.harness.service import now

    if run.active_elapsed_ms is None:
        # Only for pre-upgrade runs. This also accounts for just-expired leases.
        db.flush()
        run.active_elapsed_ms = int(
            db.scalar(
                select(func.sum(cast(ProductionAttempt.operation["elapsed_ms"].astext, BigInteger)))
                .select_from(ProductionAttempt)
                .join(ProductionTask)
                .where(ProductionTask.run_id == run.id)
            ) or 0
        )
    elapsed = run.active_elapsed_ms / 1000
    if rows is None:
        rows = db.execute(
            select(
                ProductionTask.id, ProductionTask.attempts, ProductionTask.lease_token,
                ProductionTask.status, ProductionTask.lease_expires_at,
            ).where(ProductionTask.run_id == run.id, ProductionTask.status == "running")
        )
    running = {
        (t.id, t.attempts): t for t in rows
        if t.status == "running" and t.lease_token and t.lease_expires_at
    }
    if not running:
        return elapsed
    # Use the unique (task_id, number) index. Never fetch operation JSON or results.
    current = now()
    for attempt in db.execute(
        select(
            ProductionAttempt.task_id, ProductionAttempt.number, ProductionAttempt.lease_token,
            ProductionAttempt.created_at,
        ).where(
            tuple_(ProductionAttempt.task_id, ProductionAttempt.number).in_(list(running)),
            ProductionAttempt.status == "started",
        )
    ):
        task = running[(attempt.task_id, attempt.number)]
        if task.lease_token == attempt.lease_token:
            end = min(current, task.lease_expires_at)
            elapsed += max(0, (end - attempt.created_at).total_seconds())
    return elapsed


def capacity(db, run):
    return available_slots(db, run, lock=True) > 0


def available_slots(db, run, *, lock=False):
    """Use a read-only estimate before dispatch. Only a locked check can admit work."""
    if run.context.get("guidance_pending"):
        # One reserved read-only control lane per run. It cannot generate/edit.
        active_control = db.scalar(
            select(func.count())
            .select_from(ProductionTask)
            .where(
                ProductionTask.run_id == run.id,
                ProductionTask.role == "impact",
                ProductionTask.status == "running",
            )
        )
        return int(active_control == 0)
    gates = shared_capacity(db, run, lock=lock)
    if not gates:
        # dispatchable already deducts the active actions from the per-run policy.
        return run.policy["max_parallel"]
    return max(0, min(g["limit"] - g["active"] for g in gates.values()))


def shared_capacity(db, run, *, lock=False):
    """Only count active leases at enabled boundaries, in one indexed query."""
    owner = settings.production_user_concurrency
    project = settings.production_project_concurrency
    provider = settings.production_project_provider_concurrency if run.model_provider else 0
    if not (owner or project or provider):
        return {}
    if lock:
        # Acquire only the gates in use. Keep the fixed owner -> project order
        # and take a fresh READ COMMITTED snapshot *after* the lock statement.
        if owner and (project or provider):
            db.execute(
                text(
                    "WITH owner_gate AS MATERIALIZED ("
                    " SELECT pg_advisory_xact_lock(91357, hashtext(:owner))"
                    ") SELECT pg_advisory_xact_lock(91358, hashtext(:project)) FROM owner_gate"
                ),
                {"owner": str(run.created_by), "project": str(run.project_id)},
            )
        elif owner:
            db.execute(
                text("SELECT pg_advisory_xact_lock(91357, hashtext(:owner))"),
                {"owner": str(run.created_by)},
            )
        else:
            db.execute(
                text("SELECT pg_advisory_xact_lock(91358, hashtext(:project))"),
                {"project": str(run.project_id)},
            )
    same_user = ProductionRun.created_by == run.created_by
    same_project = ProductionRun.project_id == run.project_id
    gates = {}
    if owner:
        gates["user"] = owner, same_user
    if project:
        gates["project"] = project, same_project
    if provider:
        same_provider = ProductionRun.model_provider == run.model_provider
        gates["project_provider"] = provider, same_project & same_provider
    counts = db.execute(
        select(*(func.count().filter(condition) for _, condition in gates.values()))
        .select_from(ProductionTask)
        .join(ProductionRun)
        .where(
            ProductionTask.status == "running",
            or_(*(condition for _, condition in gates.values())),
            or_(
                ProductionTask.lease_expires_at.is_(None),
                ProductionTask.lease_expires_at > func.now(),
            ),
        )
    ).one()
    return {
        name: {"limit": limit, "active": count}
        for (name, (limit, _)), count in zip(gates.items(), counts, strict=True)
    }


def reserve_preview(db, run, ticket, arguments):
    reserve_render(run, ticket["attempt_id"], {
        "change_id": arguments.get("change_id"), "output_id": arguments.get("output_id")
    })


def reserve_render(run, key, selected, *, job_id=None, cap=512 * 1024 * 1024):
    # Conservatively retain failed/unknown reservations; a crash is not a refund.
    reservations = dict(run.context.get("preview_reservations", {}))
    if key in reservations and reservations[key] != selected:
        raise QuotaExceeded(
            msg("harness.theSamePreviewReservationCannotBeUsedForDifferentCandidates")
        )
    if key in reservations and job_id:
        # Timeline exports insert the job and both reservations atomically.
        # Only a previously bound exact match may reuse that reservation.
        entry = run.context.get("resource_reservations", {}).get("preview:" + key, {})
        if entry.get("job_id") != str(job_id):
            raise QuotaExceeded(msg("harness.theSameResourceCannotBeReservedForAnotherTask"))
    if key not in reservations:
        if len(reservations) >= run.policy.get("max_preview_jobs", 12):
            raise RunLimitExceeded(
                msg("harness.theNumberOfPreviewAttemptsForThisProductionHas"),
                {"max_preview_jobs": len(reservations) + 1},
            )
        reserve_units(
            run,
            "preview:" + key,
            {"output_storage_bytes": cap, "media_transfer_bytes": cap},
            job_id=job_id,
        )
        reservations[key] = selected
        run.context = {**run.context, "preview_reservations": reservations}


def record_elapsed(attempt, expires=None, *, run=None):
    from app.modules.harness.service import now

    if "elapsed_ms" in attempt.operation:
        return
    # After a cancellation or replacement there is no longer a matching lease.
    # A late response can only establish work through its last recorded operation.
    end = min(now(), expires or attempt.updated_at or attempt.created_at)
    duration = max(0, round((end - attempt.created_at).total_seconds() * 1000))
    attempt.operation = {**attempt.operation, "elapsed_ms": duration}
    if run is not None and run.active_elapsed_ms is not None:
        run.active_elapsed_ms += duration
