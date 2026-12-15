"""Wallet reservation lifecycle for platform-funded image/video generation.

The durable dispatch marker is written before provider.submit. Once that marker
exists, absence of a receipt is not proof that the provider did not accept work.
Retries that only receive an existing upstream job share its original reservation.
"""

import uuid

from sqlalchemy import literal_column, select

from app.adapters.contracts import GenerationRequest
from app.core.errors import CapabilityUnsupported, Conflict
from app.core.localization import msg
from app.models.billing import CreditReservation
from app.models.generation import GenerationJob, ProviderConfig
from app.modules.billing import wallet
from app.modules.generation.schemas import JobCredits

KEY = "billing"


def _info(job):
    return (job.input_snapshot or {}).get(KEY, {})


def _root(job):
    return uuid.UUID(_info(job)["reservation_job_id"])


def reservations_for_jobs(db, jobs):
    roots = {_root(job) for job in jobs if _info(job)}
    if not roots:
        return {}
    return {
        row.job_id: row
        for row in db.scalars(select(CreditReservation).where(CreditReservation.job_id.in_(roots)))
    }


def credits_for_job(db, job, *, reservations=None):
    """Read the shared reservation, including later recovery or an operator's resolution."""
    if not _info(job):
        return None
    root = _root(job)
    row = db.get(CreditReservation, root) if reservations is None else reservations.get(root)
    if row is None:
        return None
    units = row.settled_units if row.status == "settled" else row.units
    return JobCredits(status=row.status, points=wallet.units_to_points(units))


def _mark(job, phase, **detail):
    job.cost_raw = {
        **(job.cost_raw or {}),
        KEY: {**(job.cost_raw or {}).get(KEY, {}), "phase": phase, **detail},
    }


def active_receivers(job, root):
    # A receiver and the original request share one hold. This predicate is
    # used by both the operator queue and the locked mutation.
    return select(job.id).where(
        job.input_snapshot.op("#>>")(literal_column("'{billing,reservation_job_id}'")) == root,
        job.status.in_(("pending", "submitted", "running", "succeeded")),
    )


def has_active_receiver(db, root_id, *, exclude_job_id=None):
    query = active_receivers(GenerationJob, str(root_id))
    if exclude_job_id is not None:
        query = query.where(GenerationJob.id != exclude_job_id)
    return db.scalar(query.limit(1)) is not None


def platform_funded(db, job):
    if job.request_type not in ("image", "video", "audio"):
        return False
    if job.provider in ("local", "mock", "archive") or job.provider.startswith("personal_"):
        return False
    if job.provider.startswith("creative_"):
        from app.modules.generation.model_catalog import get_model

        return get_model(db, job.project_id, job.provider, allow_global=True).project_id is None
    scope = None if job.provider.startswith("platform_") else job.project_id
    row = db.scalar(
        select(ProviderConfig).where(
            ProviderConfig.provider_name == job.provider,
            ProviderConfig.project_id == scope,
        )
    )
    # A registered adapter with no project-owned configuration uses platform
    # defaults. It must not silently become a free path around priced models.
    return row is None or row.project_id is None


def quoted_units(job):
    snap = job.input_snapshot or {}
    routes = snap.get("routing", {}).get("candidates")
    if routes:
        amounts = [route.get("cost_points") for route in routes]
    else:
        from app.modules.generation.model_catalog import Price

        price = snap.get("model_profile", {}).get("price", {})
        if price.get("mode") not in ("per_request", "per_second"):
            raise CapabilityUnsupported(
                msg("generation.thePlatformModelHasNotConfiguredAnyValidPoints")
            )
        try:
            amounts = [
                Price(**price).quote(
                    GenerationRequest(
                        request_type=job.request_type,
                        prompt=snap.get("prompt", ""),
                        params=snap.get("params", {}),
                        provider_params=snap.get("provider_params", {}),
                        count=snap.get("count", 1),
                    )
                )
            ]
        except (ValueError, TypeError) as exc:
            raise CapabilityUnsupported(msg('generation.platformModelCreditPriceInvalid')) from exc
    if any(value is None or isinstance(value, bool) for value in amounts):
        raise CapabilityUnsupported(
            msg("generation.thePlatformModelHasLinesWithoutConfiguredPointValues")
        )
    units = [wallet.points_to_units(value) for value in amounts]
    if not units or min(units) <= 0:
        raise CapabilityUnsupported(msg('generation.thePlatformModelPointsPriceMustBeGreaterThan'))
    return max(units)


def prepare(db, job):
    """Called after job flush and again before execution; never commits."""
    if _info(job):
        if wallet.generation_reservation_status(db, _root(job)) != "reserved":
            raise Conflict(
                msg("generation.missingIntegrationReservationRecordsPleaseContactTheAdministrator")
            )
        return
    if not wallet.payment_required(db) or not platform_funded(db, job):
        return
    if not job.created_by:
        raise CapabilityUnsupported(msg('generation.theTaskWasGeneratedWithNoPaymentUsersInvolved'))
    units = quoted_units(job)
    wallet.reserve_generation(db, job.created_by, job.id, units)
    job.input_snapshot = {
        **(job.input_snapshot or {}),
        KEY: {
            "reservation_job_id": str(job.id),
            "user_id": str(job.created_by),
            "reserved_units": units,
            "resume": False,
        },
    }
    _mark(job, "reserved", reservation_job_id=str(job.id), reserved_units=units)


def retry_snapshot(db, old, snapshot, *, resuming):
    info = _info(old)
    if not info:
        if (
            wallet.payment_required(db)
            and old.external_job_id
            and not resuming
            and not (old.routing_state or {}).get("failure")
        ):
            raise Conflict(msg('generation.theUpstreamTaskMayHaveIncurredChargesPleaseCheck'))
        return
    root_id = _root(old)
    db.scalar(select(GenerationJob).where(GenerationJob.id == root_id).with_for_update())
    status = wallet.generation_reservation_status(db, root_id)
    if resuming:
        if status != "reserved":
            raise Conflict(msg('generation.theOriginalTaskDoesNotHaveAnyReservedPoints'))
        if has_active_receiver(db, root_id):
            raise Conflict(msg('generation.theOriginalUpstreamTaskHasAlreadyBeenRecoveredOr'))
        snapshot[KEY] = {**info, "resume": True}
    else:
        if status != "released":
            raise Conflict(msg('generation.theTaskPointsAreStillBeingVerifiedPleaseRestore'))
        snapshot.pop(KEY, None)


def awaiting_route(job):
    if _info(job):
        _mark(job, "reserved", reservation_job_id=str(_root(job)))


def dispatching(db, job):
    prepare(db, job)
    if _info(job):
        _mark(job, "dispatching", reservation_job_id=str(_root(job)))


def accepted(job):
    if _info(job):
        _mark(
            job,
            "held" if job.status == "canceled" else "accepted",
            external_job_id=job.external_job_id,
        )


def unsuccessful(db, job, *, explicitly_rejected=False, confirmed_failure=False):
    if not _info(job):
        return
    phase = (job.cost_raw or {}).get(KEY, {}).get("phase")
    routing = job.routing_state or {}
    attempts = routing.get("attempts", [])
    all_rejected = routing.get("phase") in ("skipped", "rejected") and all(
        attempt.get("phase") in ("dispatching", "rejected", "skipped") for attempt in attempts
    )
    never_accepted = (
        not _info(job).get("resume")
        and not job.external_job_id
        and (phase in (None, "reserved", "released") or explicitly_rejected or all_rejected)
    )
    root_id = _root(job)
    if confirmed_failure or never_accepted:
        # Receipt recovery and manual resolution serialize on the original job.
        db.scalar(select(GenerationJob.id).where(GenerationJob.id == root_id).with_for_update())
        if not confirmed_failure or not has_active_receiver(db, root_id, exclude_job_id=job.id):
            wallet.release_generation(db, root_id)
        status = wallet.generation_reservation_status(db, root_id)
        if status == "released":
            reason = (
                "provider_confirmed_failure" if confirmed_failure else "definitely_not_accepted"
            )
            _mark(job, "released", reason=reason)
            return
        if status == "settled":
            _mark(job, "settled")
            return
    _mark(job, "held", reason="upstream_acceptance_or_charge_uncertain")


def settle(db, job, points):
    if not _info(job):
        return
    units = wallet.points_to_units(points)
    if not 0 < units <= _info(job)["reserved_units"]:
        raise Conflict(msg('generation.theSettlementAndReservedQuotesDoNotMatchPoints'))
    wallet.settle_generation(db, _root(job), units)
    _mark(job, "settled", settled_units=units, reservation_job_id=str(_root(job)))
