"""Shared application resource ceilings; reservations survive worker restarts."""

from sqlalchemy import Float, and_, case, cast, func, or_, select, text

from app.core.errors import QuotaExceeded
from app.core.localization import msg
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask

USER_CONCURRENCY = 3
PROJECT_CONCURRENCY = 4
PROJECT_PROVIDER_CONCURRENCY = 2

LIMITS = {
    "model_tokens": ("max_model_tokens", 4000000),
    "output_storage_bytes": ("max_output_storage_bytes", 2147483648),
    "media_transfer_bytes": ("max_media_transfer_bytes", 4294967296),
}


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
                raise QuotaExceeded(
                    msg("harness.theBudgetForThisProductionIsInsufficientUnitThe", unit=unit),
                    {"capacity": dict(amounts)},
                )
            raise QuotaExceeded(
                msg("harness.theBudgetForThisProductionIsInsufficientUnitThe", unit=unit)
            )
    entries[key] = {
        "reserved": dict(amounts),
        "actual": {},
        "status": "reserved",
        "job_id": str(job_id) if job_id else None,
    }
    run.context = {**run.context, "resource_reservations": entries}


def ensure_limits(run):
    for unit, state in summary(run).items():
        if state["measured"] + state["reserved_or_unknown"] > state["limit"]:
            raise QuotaExceeded(
                msg("harness.thisProductionHasExceededTheResourceLimitUnitPlease", unit=unit)
            )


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


def reserve_model(run, ticket, packet, media):
    import json

    from app.modules.harness.kernel import SYSTEM

    # Tokenization and media accounting differ by provider. This is an explicit
    # conservative reservation, not an invented billed-token measurement.
    text = len((SYSTEM + json.dumps(packet, ensure_ascii=False, default=str)).encode("utf-8"))
    media_allowance = 32768 * len(media)
    amounts = {
        "model_tokens": text + media_allowance + run.policy.get("max_model_output_tokens", 8192)
    }
    if media:
        # Count the application payload sent for this observation (including
        # base64 expansion), not a claim about provider/CDN billed wire traffic.
        amounts["media_transfer_bytes"] = len(json.dumps(media, default=str).encode("utf-8"))
    reserve_units(
        run,
        "model:" + ticket["attempt_id"],
        amounts,
    )


def settle_model(run, ticket, usage):
    value = (usage or {}).get("total_tokens") if isinstance(usage, dict) else None
    settle_units(
        run,
        "model:" + ticket["attempt_id"],
        {"model_tokens": value} if isinstance(value, int) else {},
    )


def settle_media(db, run, job_id):
    from app.models.generation import Generation
    from app.models.storage import Blob

    size = db.scalar(
        select(func.sum(Blob.size_bytes))
        .select_from(Generation)
        .join(Blob, Blob.hash == Generation.output_blob_hash)
        .where(Generation.job_id == job_id)
    )
    if size is None:
        return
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


def active_seconds(db, run):
    from app.modules.harness.service import now

    elapsed = ProductionAttempt.operation["elapsed_ms"].astext
    active = and_(
        ProductionAttempt.status == "started",
        ProductionAttempt.lease_token == ProductionTask.lease_token,
        ProductionTask.lease_expires_at.is_not(None),
    )
    duration = func.extract(
        "epoch", func.least(now(), ProductionTask.lease_expires_at) - ProductionAttempt.created_at
    )
    seconds = case(
        (elapsed.is_not(None), cast(elapsed, Float) / 1000),
        (active, func.greatest(0, duration)),
        else_=0,
    )
    return float(
        db.scalar(
            select(func.coalesce(func.sum(seconds), 0))
            .select_from(ProductionAttempt)
            .join(ProductionTask)
            .where(ProductionTask.run_id == run.id)
        )
    )


def capacity(db, run):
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
        return active_control == 0
    # Serialize only contenders for the same limits. Fixed namespace/order
    # prevents cross-project/user deadlocks; the impact lane already holds the run.
    db.execute(
        text(
            "WITH owner_gate AS MATERIALIZED ("
            " SELECT pg_advisory_xact_lock(91357, hashtext(:owner))"
            ") SELECT pg_advisory_xact_lock(91358, hashtext(:project)) FROM owner_gate"
        ),
        {"owner": str(run.created_by), "project": str(run.project_id)},
    )
    same_user = ProductionRun.created_by == run.created_by
    same_project = ProductionRun.project_id == run.project_id
    user_count, project_count, provider_count = db.execute(
        select(
            func.count().filter(same_user),
            func.count().filter(same_project),
            func.count().filter(same_project, ProductionRun.model_provider == run.model_provider),
        )
        .select_from(ProductionTask)
        .join(ProductionRun)
        .where(
            ProductionTask.status == "running",
            or_(same_user, same_project),
            or_(
                ProductionTask.lease_expires_at.is_(None),
                ProductionTask.lease_expires_at > func.now(),
            ),
        )
    ).one()
    return (
        user_count < USER_CONCURRENCY
        and project_count < PROJECT_CONCURRENCY
        and (not run.model_provider or provider_count < PROJECT_PROVIDER_CONCURRENCY)
    )


def reserve_preview(db, run, ticket, arguments):
    # Conservatively retain failed/unknown reservations; a crash is not a refund.
    reservations = dict(run.context.get("preview_reservations", {}))
    key = ticket["attempt_id"]
    selected = {
        "change_id": arguments.get("change_id"),
        "output_id": arguments.get("output_id"),
    }
    if key in reservations and reservations[key] != selected:
        raise QuotaExceeded(
            msg("harness.theSamePreviewReservationCannotBeUsedForDifferentCandidates")
        )
    if key not in reservations:
        if len(reservations) >= run.policy.get("max_preview_jobs", 12):
            raise QuotaExceeded(msg('harness.theNumberOfPreviewAttemptsForThisProductionHas'))
        reserve_units(
            run,
            "preview:" + key,
            {"output_storage_bytes": 512 * 1024 * 1024, "media_transfer_bytes": 512 * 1024 * 1024},
        )
        reservations[key] = selected
        run.context = {**run.context, "preview_reservations": reservations}


def record_elapsed(attempt, expires=None):
    from app.modules.harness.service import now

    if "elapsed_ms" in attempt.operation:
        return
    # After a cancellation or replacement there is no longer a matching lease.
    # A late response can only establish work through its last recorded operation.
    end = min(now(), expires or attempt.updated_at or attempt.created_at)
    attempt.operation = {
        **attempt.operation,
        "elapsed_ms": max(0, round((end - attempt.created_at).total_seconds() * 1000)),
    }
