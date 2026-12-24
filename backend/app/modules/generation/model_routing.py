"""Durable route attempts. Ambiguous submission failures never trigger failover."""

import copy
import hashlib
import uuid
from datetime import UTC, datetime

from sqlalchemy import select

from app.adapters.contracts import GenerationProvider, JobHandle, generation_registry
from app.adapters.generation import MEDIA_ADAPTERS
from app.core.crypto import decrypt
from app.core.errors import CapabilityUnsupported, Conflict, NotFound, ProviderError
from app.core.localization import msg
from app.models.generation import CreativeModel, GenerationJob
from app.modules.generation import model_catalog as catalog
from app.modules.generation.minimax_models import H3_PROTOCOL, frozen_config

RESUMABLE_PROTOCOLS = {"openai_video", "video_v1", "ark_video", "minimax_video", H3_PROTOCOL} | {
    adapter.name for adapter in MEDIA_ADAPTERS if adapter.resumable
}


def resumable_profile(profile):
    return profile.get("protocol") in RESUMABLE_PROTOCOLS or (
        profile.get("protocol") in {"litellm", "jimeng"} and profile.get("modality") == "video"
    )


class SubmissionRejected(ProviderError):
    """Only raised by adapters for an explicit rejection before any upstream job exists."""

    @classmethod
    def for_status(cls, message, status):
        kind = {
            400: "invalid_parameters",
            401: "provider_configuration",
            402: "provider_configuration",
            403: "provider_configuration",
            404: "provider_configuration",
            422: "invalid_parameters",
            429: "provider_capacity",
        }.get(status)
        return cls(message, {"kind": kind} if kind else None)


def remaining_routes(job, state):
    used = {entry.get("provider_name") for entry in state.get("attempts", [])}
    return [
        route
        for route in job.input_snapshot.get("routing", {}).get("candidates", [])
        if route["provider_name"] not in used
    ]


def retry_allowed(job):
    if (job.input_snapshot or {}).get("harness_origin"):
        # Production recovery must retain the same job, budget, and frozen
        # receipt. Generic retry creates a new job and cannot satisfy that.
        return False
    state = job.routing_state or {}
    if state.get("phase") in ("dispatching", "submission_unknown"):
        return False
    if state.get("phase") in ("accepted", "generated"):
        receipt = state.get("poll_receipt", {})
        if state.get("manual_receipt") and receipt:
            return bool(job.external_job_id and state.get("external_job_id") == job.external_job_id)
        # An endpoint alone cannot reconstruct a synchronous image response.
        # Independently resumable protocols can still read their original ID.
        if job.provider == "mock" or (
            receipt.get("endpoint_hash") and not receipt.get("saved_image")
        ):
            return bool(state.get("external_job_id"))
        if job.provider.startswith("personal_"):
            return bool(
                resumable_profile(job.input_snapshot.get("model_profile", {}))
                and state.get("external_job_id")
            )
        route = next(
            (
                r
                for r in job.input_snapshot.get("routing", {}).get("candidates", [])
                if r["provider_name"] == state.get("provider_name")
            ),
            None,
        )
        return bool(
            route and resumable_profile(route["model_profile"]) and state.get("external_job_id")
        )
    return True


def quote_providers(db, project_id, user_id, names, *, direct_snapshots=None):
    """Load only requested profiles and routes for this plan. No credentials decrypted."""
    from app.modules.generation import channels, model_access, personal, service

    names = list(dict.fromkeys(names))
    user = model_access.actor(db, user_id)
    personal_rows = personal.quote_services(
        db, user_id, (key for key in names if key.startswith(personal.PREFIX))
    )
    models, bindings = {}, {}
    direct = {project_id: set(), None: set()}
    for name in names:
        if name.startswith(catalog.PREFIX):
            try:
                bindings[name] = uuid.UUID(name.removeprefix(catalog.PREFIX))
            except ValueError:
                raise NotFound(msg("generation.theCreativeModelDoesNotExist")) from None
        elif not name.startswith(personal.PREFIX):
            direct[None if name.startswith("platform_") else project_id].add(name)
    if bindings:
        models = {
            item.id: item for item in db.scalars(
                select(CreativeModel).where(
                    CreativeModel.id.in_(set(bindings.values())),
                    (CreativeModel.project_id == project_id) | CreativeModel.project_id.is_(None),
                )
            )
        }
        if len(models) != len(set(bindings.values())):
            raise NotFound(msg("generation.theCreativeModelDoesNotExist"))

    result = {}
    for scope, keys in direct.items():
        selected = [model for model in models.values() if model.project_id == scope]
        if not selected and not keys:
            continue
        directory = catalog.RouteDirectory(
            db, scope, [r for m in selected for r in m.definition.get("routes", [])],
            provider_names=keys,
        )
        profiles = {row.provider_name: row for row in directory.profiles.values()}
        model_access.check_profiles(db, user, scope, [profiles[k] for k in keys if k in profiles])
        for name in keys:
            profile = profiles.get(name)
            live = channels.resolved(db, profile, directory=directory) if profile else None
            result[name] = service.configured_provider(name, profile, live, inspect_only=True)
            if direct_snapshots is not None:
                direct_snapshots[name] = (
                    channels.connection_snapshot(live)
                    if profile and profile.config.get("channel_id") else {}
                )
        for name, ident in bindings.items():
            row = models[ident]
            if row.project_id == scope:
                result[name] = RoutedProvider(
                    db, project_id, name, quote_source=(row, directory), user_id=user_id
                )
    for name in names:
        if name.startswith(personal.PREFIX):
            result[name] = personal.PersonalProvider(db, name, user_id, quote_rows=personal_rows)
    return result


class RoutedProvider(GenerationProvider):
    def __init__(
        self, db, project_id, name, snapshot=None, *, quote_source=None, user_id=None,
        receipt_only=False,
    ):
        self.db, self.project_id, self.name = db, project_id, name
        if quote_source is None:
            self.row = catalog.get_model(db, project_id, name, allow_global=True)
            self._directory = None
        else:
            self.row, self._directory = quote_source
        self.plan = copy.deepcopy((snapshot or {}).get("routing"))
        if not receipt_only:
            from app.modules.generation import model_access

            routes = self.row.definition.get("routes", [])
            if self._directory is None:
                self._directory = catalog.RouteDirectory(
                    db, self.row.project_id, routes
                )
            model_access.check_route(model_access.actor(db, user_id), self.row, self._directory)
            if self.plan:
                active_ids = {r["profile_id"] for r in routes if r.get("enabled", True)}
                if not self.row.enabled or any(
                    r["profile_id"] not in active_ids for r in self.plan["candidates"]
                ):
                    raise CapabilityUnsupported(msg("generation.modelUnavailable"))
        self.job_id = None
        self.active = None
        self.actual_route = None

    def capabilities(self):
        if not self.row.enabled and not self.plan:
            raise CapabilityUnsupported(msg('generation.theCreationModelHasBeenDiscontinued'))
        return catalog.aggregate(self.db, self.row, directory=self._directory)

    def estimate_cost(self, req):
        self.plan = catalog.plan(self.db, self.row, req, directory=self._directory)
        return catalog.estimate_plan(self.plan)

    def snapshot(self):
        return {"routing": copy.deepcopy(self.plan)}

    def bind_job(self, job_id):
        self.job_id = job_id

    def _record(self, phase, route, message="", external_job_id=None):
        if not self.job_id:
            raise Conflict(msg('generation.theGeneratedRouteMustBeBoundToAPersistent'))
        job = self.db.scalar(
            select(GenerationJob)
            .where(GenerationJob.id == self.job_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        from app.modules.engineering.delivery import fence

        fence(self.db, self.job_id)
        state = copy.deepcopy(job.routing_state or {})
        # A transient output download may prompt many reads of the same completed
        # upstream job. The route transitioned to generated only once.
        if (
            phase == "generated"
            and state.get("phase") == phase
            and state.get("provider_name") == route["provider_name"]
        ):
            self.db.commit()
            return
        # Recording a returned handle must still work after a concurrent local cancel.
        if phase == "dispatching" and job.status == "canceled":
            from app.modules.generation.media_engine import Canceled

            self.db.rollback()
            raise Canceled()
        state.update(
            phase=phase,
            provider_name=route["provider_name"],
            channel_name=route["channel_name"],
            model_name=route["model_name"],
            cost_points=route.get("cost_points"),
        )
        if external_job_id:
            state["external_job_id"] = external_job_id
            job.external_job_id = external_job_id
        state.setdefault("attempts", []).append(
            {
                "phase": phase,
                "provider_name": route["provider_name"],
                "channel_name": route["channel_name"],
                "message": message,
                "at": datetime.now(UTC).isoformat(),
            }
        )
        job.routing_state = state
        # The worker commits the receipt payload and its handle together.
        from app.modules.engineering.delivery import LEASE_CONTEXT

        if (
            phase == "accepted"
            and job.request_type == "image"
            and job.id in self.db.info.get(LEASE_CONTEXT, {})
        ):
            self.db.flush()
        else:
            self.db.commit()

    def _instance(self, route, resume=False):
        p, ch, reason = catalog.route_profile(self.db, self.row.project_id, route)
        if not p or not ch:
            raise CapabilityUnsupported(reason)
        if reason and not resume:
            raise CapabilityUnsupported(reason)
        if (
            str(ch.id) != route["channel_id"]
            or hashlib.sha256(ch.endpoint.encode()).hexdigest() != route["endpoint_hash"]
        ):
            raise CapabilityUnsupported(
                msg("generation.channelAddressHasChangedPleaseCheckTheOriginalTask")
            )
        config = frozen_config(route["model_profile"])
        if not resume and (p.config.get("revision", 1) != config.get("revision", 1)):
            from app.modules.generation.channels import video_profile

            # Audience was checked above. Changing a default cannot invalidate
            # an already queued request with an identical execution profile.
            current = video_profile(p.config, ch.endpoint)
            ignored = {"is_default", "revision"}
            if {k: v for k, v in current.items() if k not in ignored} != {
                k: v for k, v in config.items() if k not in ignored
            }:
                raise CapabilityUnsupported(
                    msg("generation.theRouteModelConfigurationHasBeenModifiedPleaseResubmit")
                )
        return generation_registry.create(
            config["protocol"],
            endpoint=ch.endpoint,
            token=decrypt(ch.credentials_encrypted),
            config=config,
        )

    def bind_receipt(self, provider_name, *, saved_image=False):
        route = next(
            (item for item in self.plan["candidates"] if item["provider_name"] == provider_name),
            None,
        )
        if not route or not (saved_image or resumable_profile(route["model_profile"])):
            raise Conflict(
                msg("generation.theOriginalVideoStreamCannotContinueReceivingTheResults")
            )
        self.active, self.actual_route = self._instance(route, resume=True), route

    def submit(self, req):
        if not self.plan or not self.job_id:
            raise Conflict(msg('generation.missingFrozenModelRoute'))
        job = self.db.get(GenerationJob, self.job_id)
        resume = (job.routing_state or {}).get("resume")
        self.db.commit()
        if (job.routing_state or {}).get("harness_receipt_recovery"):
            from app.modules.harness.recovery_tools import validate_resume_guard

            validate_resume_guard(self.db, job)
        if resume:
            self.bind_receipt(resume["provider_name"])
            route = self.actual_route
            self._record(
                "accepted", route, "继续查询原视频任务，不重新生成", resume["external_job_id"]
            )
            return JobHandle(external_job_id=resume["external_job_id"])
        if not self.row.enabled:
            raise SubmissionRejected(
                msg("generation.theCreationModelHasBeenDiscontinuedPleaseSelectA")
            )
        last_error = "没有可继续提交的线路，请检查渠道状态或参数"
        rejections = []
        routes = (
            remaining_routes(job, job.routing_state)
            if (job.routing_state or {}).get("retry_route")
            else self.plan["candidates"]
        )
        for route in routes:
            try:
                self.active = self._instance(route)
            except CapabilityUnsupported as exc:
                self._record("skipped", route, exc.message)
                continue
            self.actual_route = route
            self._record("dispatching", route, "正在提交")
            try:
                handle = self.active.submit(req)
                if not handle.external_job_id:
                    raise ProviderError(
                        msg("generation.taskNumberHasNotBeenReturnedFromUpstreamPlease")
                    )
            except SubmissionRejected as exc:
                self._record("rejected", route, exc.message)
                last_error = exc.message
                rejections.append(exc)
                continue
            except Exception:
                self._record(
                    "submission_unknown", route, "无法确认上游是否创建任务，已停止自动切换"
                )
                raise ProviderError(
                    msg('generation.unableToConfirmWhetherTheUpstreamHasCreatedA')
                ) from None
            self._record("accepted", route, "上游已接受，后续只查询此任务", handle.external_job_id)
            return handle
        if rejections:
            details = (
                rejections[-1].detail
                if all(e.detail == rejections[-1].detail for e in rejections)
                else None
            )
            raise SubmissionRejected(last_error, details)
        raise SubmissionRejected(last_error)

    def poll(self, handle):
        result = self.active.poll(handle)
        if result.status == "succeeded":
            self._record("generated", self.actual_route, "上游已完成，正在保存结果")
        return result

    def cancel(self, handle):
        if self.active:
            self.active.cancel(handle)

    def actual_cost(self):
        return (self.actual_route or {}).get("cost_points") or 0
