"""Creator models route to project-owned channel profiles, never to user supplied URLs."""

import copy
import hashlib
import secrets
import uuid
from decimal import ROUND_HALF_UP, Decimal
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import select
from sqlalchemy.orm import defer

from app.adapters.contracts import Capabilities, CostEstimate
from app.core import audit
from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import display, msg
from app.models.generation import CreativeModel, ModelChannel, ProviderConfig
from app.modules.generation.model_access import Audience, audience_value
from app.modules.generation.model_scope import lock_model_scope

PREFIX = "creative_"


class Price(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: Literal["unconfigured", "per_request", "per_second"] = "unconfigured"
    amount: Decimal = Field(default=Decimal(0), ge=0, le=1000000, decimal_places=4)

    def quote(self, req):
        if self.mode == "unconfigured":
            return None
        quantity = req.count
        if self.mode == "per_second":
            duration = req.provider_params.get("duration")
            if (
                isinstance(duration, bool)
                or not isinstance(duration, (int, float))
                or duration <= 0
            ):
                raise CapabilityUnsupported(
                    msg("generation.theModelBasedOnSecondsRequiresAClearSelection")
                )
            quantity *= Decimal(str(duration))
        return float((self.amount * quantity).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


class RouteIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    profile_id: uuid.UUID
    enabled: bool = True
    priority: int = Field(default=100, ge=0, le=10000)
    weight: int = Field(default=100, ge=1, le=10000)


class CreativeModelIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=500)
    modality: Literal["image", "video", "text", "audio"]
    enabled: bool = True
    audience: Audience | None = None
    is_default: bool = False
    revision: int | None = None
    request_id: uuid.UUID | None = None
    routes: list[RouteIn] = Field(min_length=1, max_length=30)
    price_policy: Literal["channel", "unified"] = "channel"
    price: Price = Field(default_factory=Price)

    @model_validator(mode="after")
    def validate_routes(self):
        if len({r.profile_id for r in self.routes}) != len(self.routes):
            raise ValueError(display('generation.theSameChannelModelCanOnlyBeBoundOnce'))
        if self.enabled and not any(r.enabled for r in self.routes):
            raise ValueError(display('generation.toEnableTheModelYouNeedAtLeastOne'))
        if self.is_default and not self.enabled:
            raise ValueError(display('generation.theDefaultModelMustBeEnabled'))
        if self.price.mode == "per_second" and self.modality != "video":
            raise ValueError(display('generation.pricingPerSecondIsUsedOnlyForVideos'))
        if self.modality == "text" and self.price.mode != "unconfigured":
            raise ValueError(display('generation.textUsagePricingHasNotBeenIntegratedYetPlease'))
        return self


def get_model(db, project_id, identity, lock=False, *, allow_global=False):
    try:
        ident = uuid.UUID(str(identity).removeprefix(PREFIX))
    except ValueError:
        raise NotFound(msg('generation.theCreativeModelDoesNotExist')) from None
    query = select(CreativeModel).where(
        CreativeModel.id == ident,
        ((CreativeModel.project_id == project_id) | CreativeModel.project_id.is_(None))
        if allow_global
        else CreativeModel.project_id == project_id,
    )
    row = db.scalar(query.with_for_update() if lock else query)
    if not row:
        raise NotFound(msg('generation.theCreativeModelDoesNotExist'))
    return row


def rows(db, project_id):
    return list(
        db.scalars(
            select(CreativeModel)
            .where(CreativeModel.project_id == project_id)
            .order_by(CreativeModel.created_at, CreativeModel.id)
        )
    )


def _identifier(raw):
    try:
        return uuid.UUID(str(raw))
    except ValueError:
        # A stale JSON binding must not block the rest of the directory.
        return None


class RouteDirectory:
    """One scope, one read. Never retain channel objects across transactions."""

    def __init__(self, db, project_id, routes=None, *, kind=None, provider_names=()):
        self.project_id = uuid.UUID(str(project_id)) if project_id is not None else None
        profiles = select(ProviderConfig).where(
            ProviderConfig.project_id == project_id,
            ProviderConfig.channel_profile(),
        )
        if kind:
            profiles = profiles.where(ProviderConfig.kind == kind)
        if routes is not None:
            ids = {ident for r in routes if (ident := _identifier(r.get("profile_id")))}
            matched = ProviderConfig.id.in_(ids)
            if provider_names:
                matched = matched | ProviderConfig.provider_name.in_(provider_names)
            profiles = profiles.where(matched)
        profiles = profiles.order_by(ProviderConfig.created_at, ProviderConfig.id)
        self.profiles = {row.id: row for row in db.scalars(profiles)}
        channel_ids = {
            ident
            for p in self.profiles.values()
            if (ident := _identifier(p.config.get("channel_id")))
        }
        self.channels = {}
        if channel_ids:
            self.channels = {
                ch.id: ch for ch in db.scalars(
                    select(ModelChannel).options(defer(ModelChannel.directory_capabilities)).where(
                        ModelChannel.project_id == project_id, ModelChannel.id.in_(channel_ids)
                    )
                )
            }
        self._capabilities = {}

    def channel(self, profile):
        ident = profile.config.get("channel_id")
        return self.channels.get(_identifier(ident)) if ident else None

    def text_contract(self, profile):
        from app.modules.generation.channels import resolved
        from app.modules.harness.kernel_modalities import input_contract

        live = resolved(None, profile, directory=self)
        if not (
            profile.kind == "llm" and live.enabled and live.endpoint
            and live.credentials_encrypted and live.config.get("model")
        ):
            raise CapabilityUnsupported(
                msg("generation.theSelectedTextModelHasNotBeenConnectedOrHas")
            )
        return input_contract("cloud_llm", live.config)

    def routed_text_contract(self, routes):
        # Tied routes are randomly weighted at execution. Advertise only inputs
        # supported regardless of which eligible primary route is selected.
        priority = max(r["priority"] for r in routes if r["available"])
        contracts = [
            self.text_contract(self.profiles[_identifier(r["profile_id"])])
            for r in routes if r["available"] and r["priority"] == priority
        ]
        common = dict(contracts[0])
        common["modalities"] = [
            m for m in common["modalities"] if all(m in c["modalities"] for c in contracts)
        ]
        for key in ("max_images", "max_audio_clips", "max_audio_seconds", "max_media_bytes"):
            common[key] = min(c[key] for c in contracts)
        return common

    def describe(self, profile):
        from app.modules.generation.channels import resolved
        from app.modules.generation.model_capabilities import creator_capabilities
        from app.modules.generation.service import configured_provider

        if profile.id not in self._capabilities:
            live = resolved(None, profile, directory=self)
            adapter = configured_provider(profile.provider_name, profile, live, inspect_only=True)
            self._capabilities[profile.id] = creator_capabilities(adapter)
        return self._capabilities[profile.id]


def route_profile(db, project_id, route, *, directory=None):
    if directory is None:
        directory = RouteDirectory(db, project_id, [route])
    if directory.project_id != _identifier(project_id):
        raise NotFound(msg("generation.theChannelDoesNotExist"))
    row = directory.profiles.get(_identifier(route.get("profile_id")))
    if not row or not row.config.get("channel_id"):
        return None, None, display("generation.profileMissing")
    channel = directory.channel(row)
    if not channel:
        return row, None, display("generation.channelMissing")
    return _route_status(row, channel, route)


def _route_status(row, channel, route):
    reason = ""
    if not route.get("enabled", True):
        reason = display("generation.routeDisabled")
    elif not channel.enabled or not row.enabled:
        reason = display("generation.channelModelDisabled")
    elif row.config.get("protocol") != "mock" and (
        not channel.endpoint or not channel.credentials_encrypted
    ):
        reason = display("generation.channelUnconfigured")
    return row, channel, reason


def public(db, row, admin=False, *, directory=None):
    definition = row.definition
    directory = directory or RouteDirectory(db, row.project_id, definition.get("routes", []))
    routes = []
    for route in definition.get("routes", []):
        p, ch, reason = route_profile(db, row.project_id, route, directory=directory)
        if p and p.config.get("modality") != row.modality:
            reason = display("generation.channelTypeChanged")
        elif (
            p
            and row.modality == "audio"
            and row.definition.get("audio_kind") != p.config["protocol"].rsplit("_", 1)[-1]
        ):
            reason = display("generation.channelAudioPurposeChanged")
        routes.append(
            {
                **route,
                "available": not reason,
                "reason": reason,
                "channel_name": ch.name if ch else display("generation.removedChannel"),
                "model_name": p.config.get("display_name", p.provider_name)
                if p
                else display("generation.removedModel"),
                "model": p.config.get("model", "") if p else "",
            }
        )
    result = {
        "id": row.id,
        "provider_name": PREFIX + row.id.hex,
        "name": row.name,
        "modality": row.modality,
        "enabled": row.enabled,
        "revision": row.revision,
        "description": definition.get("description", ""),
        "is_default": definition.get("is_default", False),
        "price_policy": definition.get("price_policy", "channel"),
        "price": definition.get("price", {}),
        "route_count": len(routes),
        "available_routes": sum(r["available"] for r in routes),
        "available": row.enabled and any(r["available"] for r in routes),
    }
    if admin:
        result["routes"] = routes
    return result


def save(db, ctx, data, model_id=None):
    lock_model_scope(db, ctx.project.id)
    row = get_model(db, ctx.project.id, model_id, True) if model_id else None
    if not row and data.request_id:
        existing = db.get(CreativeModel, data.request_id)
        if existing:
            if existing.project_id != ctx.project.id:
                raise Conflict(msg('generation.createAMarkerForUsed'))
            return existing
    directory = RouteDirectory(db, ctx.project.id, [r.model_dump() for r in data.routes])
    models = rows(db, ctx.project.id) if data.is_default else []
    row = write_model(db, ctx, data, row, directory, models)
    if data.is_default:
        clear_profile_defaults(db, ctx.project.id, data.modality)
    db.flush()
    return row


def write_model(db, ctx, data, row, directory, models):
    """Write under the existing scope lock. The caller flushes the whole batch."""
    if row and (row.project_id != ctx.project.id or row.revision != data.revision):
        raise Conflict(msg("generation.theModelHasBeenModifiedPleaseReadTheContent"))
    audio_kinds = set()
    for route in (r.model_dump(mode="json") for r in data.routes):
        p, _, _ = route_profile(db, ctx.project.id, route, directory=directory)
        if not p:
            raise NotFound(msg('generation.theBoundChannelModelDoesNotBelongToTheCurrent'))
        if p.config.get("modality") != data.modality:
            raise CapabilityUnsupported(msg("generation.routeTypeMismatch"))
        if data.modality == "audio":
            audio_kinds.add(p.config["protocol"].rsplit("_", 1)[-1])
    if len(audio_kinds) > 1:
        raise CapabilityUnsupported(msg("generation.backupAudioPurposeMismatch"))
    if row and row.modality != data.modality:
        raise Conflict(msg('generation.theModelHasBeenCreatedAndCannotBeChanged'))
    if not row:
        row = CreativeModel(
            id=data.request_id or uuid.uuid4(), project_id=ctx.project.id, revision=0
        )
        db.add(row)
        models.append(row)
    if data.is_default:
        for other in models:
            if (
                other.id != row.id
                and other.modality == data.modality
                and other.definition.get("is_default")
            ):
                other.definition = {**other.definition, "is_default": False}
                other.revision += 1
    if data.audience is not None:
        row.audience = audience_value(db, ctx.project.id, data.audience)
    row.name, row.modality, row.enabled = data.name, data.modality, data.enabled
    row.revision += 1
    row.definition = data.model_dump(
        mode="json", exclude={"name", "modality", "enabled", "revision", "request_id", "audience"}
    )
    if audio_kinds:
        row.definition = {**row.definition, "audio_kind": audio_kinds.pop()}
    audit.record(
        db,
        action="creative_model.save",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="creative_model",
        target_id=row.id,
        detail={"revision": row.revision, "routes": len(data.routes)},
    )
    return row


def import_profiles(db, ctx):
    """Explicit, idempotent adoption; never infer that equal names imply equal models."""
    lock_model_scope(db, ctx.project.id)
    models = rows(db, ctx.project.id)
    directory = RouteDirectory(db, ctx.project.id)
    bound = {
        r["profile_id"] for m in models for r in m.definition.get("routes", [])
    }
    count = 0
    for p in directory.profiles.values():
        if str(p.id) in bound or not directory.channel(p):
            continue
        modality = p.config.get("modality")
        if modality not in ("image", "video", "text", "audio"):
            continue
        write_model(
            db,
            ctx,
            CreativeModelIn(
                name=p.config.get("display_name", p.provider_name),
                modality=modality,
                enabled=p.enabled,
                routes=[RouteIn(profile_id=p.id)],
                is_default=bool(p.config.get("is_default")) and p.enabled,
            ),
            None,
            directory,
            models,
        )
        count += 1
    db.flush()
    return {"imported": count}


class ClearDefaultIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    modality: Literal["text", "image", "video", "audio"]


def clear_profile_defaults(db, project_id, modality):
    from app.modules.generation.channels import profile_modality

    for profile in db.scalars(
        select(ProviderConfig).where(
            ProviderConfig.project_id == project_id,
            ProviderConfig.channel_profile(),
            ProviderConfig.config["is_default"].as_boolean().is_(True),
        )
    ):
        if profile_modality(profile) == modality and profile.config.get("is_default"):
            profile.config = {
                **profile.config,
                "is_default": False,
                "revision": profile.config.get("revision", 0) + 1,
            }


def clear_default(db, ctx, modality):
    """Clear both routed and channel defaults without disabling any model."""
    lock_model_scope(db, ctx.project.id)
    for row in rows(db, ctx.project.id):
        if row.modality == modality and row.definition.get("is_default"):
            row.definition = {**row.definition, "is_default": False}
            row.revision += 1
    clear_profile_defaults(db, ctx.project.id, modality)
    audit.record(
        db,
        action="model.default.clear",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        detail={"modality": modality},
    )
    db.flush()
    return {"modality": modality, "is_default": False}


class DefaultModelIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: uuid.UUID
    source: Literal["model", "profile"]


def select_default(db, ctx, data):
    """Choose a default without making creators manually assemble a route."""
    lock_model_scope(db, ctx.project.id)
    if data.source == "model":
        row = get_model(db, ctx.project.id, data.id, True)
    else:
        profile, channel, reason = route_profile(db, ctx.project.id, {"profile_id": data.id})
        if not profile or not channel:
            raise NotFound(msg('generation.theModelDoesNotBelongToTheCurrentProjectOr'))
        if reason:
            raise CapabilityUnsupported(reason)
        row = next(
            (
                m
                for m in rows(db, ctx.project.id)
                if m.enabled
                and m.modality == profile.config.get("modality")
                and any(
                    r["profile_id"] == str(data.id) and r.get("enabled", True)
                    for r in m.definition.get("routes", [])
                )
            ),
            None,
        )
        if not row:
            modality = profile.config.get("modality")
            if modality not in ("image", "video", "text", "audio"):
                raise CapabilityUnsupported(msg("generation.modelTypeRequired"))
            row = save(
                db,
                ctx,
                CreativeModelIn(
                    name=profile.config.get("display_name", profile.provider_name),
                    modality=modality,
                    routes=[RouteIn(profile_id=profile.id)],
                ),
            )
    if not public(db, row)["available"]:
        raise CapabilityUnsupported(
            msg("generation.thisModelIsNotConnectedOrHasBeenDisabledPlease")
        )
    value = CreativeModelIn(
        **{k: v for k, v in row.definition.items() if k not in {"audio_kind", "is_default"}},
        is_default=True,
        name=row.name,
        modality=row.modality,
        revision=row.revision,
    )
    return save(db, ctx, value, row.id)


def all_candidates(db, row, *, directory=None):
    from app.modules.generation.channels import video_profile

    directory = directory or RouteDirectory(db, row.project_id, row.definition.get("routes", []))
    candidates, rejected = [], []
    for route in row.definition.get("routes", []):
        p, ch, reason = route_profile(db, row.project_id, route, directory=directory)
        if p and p.config.get("modality") != row.modality:
            reason = display("generation.channelTypeChanged")
        elif (
            p
            and row.modality == "audio"
            and row.definition.get("audio_kind") != p.config["protocol"].rsplit("_", 1)[-1]
        ):
            reason = display("generation.channelAudioPurposeChanged")
        caps = None
        if not reason and row.modality != "text":
            try:
                caps = directory.describe(p)
            except CapabilityUnsupported as exc:
                reason = exc.message
            except (ValueError, TypeError, KeyError):
                reason = display("models.configurationUnavailable")
            else:
                if row.modality not in caps.modalities:
                    reason = display("models.adapterModalityMismatch")
        if reason:
            rejected.append({"profile_id": route["profile_id"], "reason": reason})
            continue
        candidates.append(
            {
                **route,
                "provider_name": p.provider_name,
                "channel_name": ch.name,
                "channel_id": str(ch.id),
                "channel_revision": ch.revision,
                "endpoint_hash": hashlib.sha256(ch.endpoint.encode()).hexdigest(),
                "model_name": p.config.get("display_name", p.provider_name),
                "model_profile": copy.deepcopy(video_profile(p.config, ch.endpoint)),
                "capabilities": caps.model_dump(mode="json") if caps else None,
            }
        )
    return candidates, rejected


def mismatch(req, caps):
    if req.request_type not in caps.modalities:
        return msg("generation.mediaTypeUnsupported")
    if req.mask and "inpaint" not in caps.features:
        return msg("generation.inpaintUnsupported")
    if req.references:
        from app.adapters.contracts import reference_error

        if problem := reference_error(req.references, caps):
            return problem
    for key, value in req.provider_params.items():
        if value not in caps.param_schema.get(key, {}).get("enum", []):
            return msg("generation.parameterUnsupported", name=key, value=value)
    return ""


def ordered(candidates):
    pending, result = list(candidates), []
    while pending:
        priority = max(c["priority"] for c in pending)
        group = [c for c in pending if c["priority"] == priority]
        pick = secrets.randbelow(sum(c["weight"] for c in group))
        for candidate in group:
            pick -= candidate["weight"]
            if pick < 0:
                result.append(candidate)
                pending.remove(candidate)
                break
    return result


def plan(db, row, req, *, directory=None):
    if row.modality == "text":
        raise CapabilityUnsupported(msg('generation.theTextModelIsUsedThroughTheDefaultText'))
    if not row.enabled:
        raise CapabilityUnsupported(msg('generation.theCreationModelHasBeenDiscontinued'))
    candidates, rejected = all_candidates(db, row, directory=directory)
    eligible = []
    for c in candidates:
        caps = Capabilities(**c["capabilities"])
        reason = mismatch(req, caps)
        if c["model_profile"].get("protocol") in ("openai_video", "video_v1") and req.count != 1:
            reason = msg("generation.singleVideo")
        if not reason:
            from app.adapters.contracts import generation_registry

            try:
                generation_registry.create(
                    c["model_profile"]["protocol"], config=c["model_profile"]
                ).validate_request(req)
            except CapabilityUnsupported as exc:
                reason = exc.message
        if reason:
            rejected.append({"profile_id": c["profile_id"], "reason": reason})
            continue
        price = Price(
            **(
                row.definition.get("price", {})
                if row.definition.get("price_policy") == "unified"
                else c["model_profile"].get("price", {})
            )
        )
        try:
            amount = price.quote(req)
        except CapabilityUnsupported as exc:
            rejected.append({"profile_id": c["profile_id"], "reason": exc.message})
            continue
        eligible.append({**c, "cost_points": amount})
    if not eligible:
        reasons = list(dict.fromkeys(route["reason"] for route in rejected))
        message = msg("generation.noAvailableRoute")
        if len(reasons) == 1:
            message = reasons[0]
        elif len(reasons) == 2:
            message = msg("generation.twoRouteProblems", first=reasons[0], second=reasons[1])
        elif len(reasons) > 2:
            message = msg(
                "generation.threeRouteProblems",
                first=reasons[0],
                second=reasons[1],
                third=reasons[2],
            )
        raise CapabilityUnsupported(message, {"routes": rejected})
    return {
        "model_id": str(row.id),
        "name": row.name,
        "revision": row.revision,
        "candidates": ordered(eligible),
        "rejected": rejected,
    }


def aggregate(db, row, *, directory=None):
    candidates, _ = all_candidates(db, row, directory=directory)
    caps = Capabilities(
        modalities={row.modality} if candidates and row.modality != "text" else set(),
        strict_parameters=True,
        max_reference_only_images=0,
        supports_frame_pair=False,
    )
    image_ratio_policies: set[bool] = set()
    frame_ratio_policies: set[bool] = set()
    frame_policies = []
    reference_limits = []
    omni_only = True
    adaptive_policies = []
    for item in candidates:
        if not item["capabilities"]:
            continue
        c = Capabilities(**item["capabilities"])
        if c.max_reference_images or c.max_reference_videos or c.max_reference_audios:
            reference_limits.append(c.max_reference_files)
            omni_only &= "omni_reference" in c.features
        if "adaptive" in c.param_schema.get("aspect_ratio", {}).get("enum", []):
            adaptive_policies.append(c.adaptive_reference_only)
        if c.max_reference_images:
            image_ratio_policies.add(c.aspect_ratio_from_image)
            frame_policies.append(c.exclusive_frame_references)
            if c.features.intersection({"first_frame", "last_frame"}):
                frame_ratio_policies.add(
                    c.aspect_ratio_from_image or c.aspect_ratio_from_first_frame
                )
        if c.reference_unavailable_reason:
            caps.reference_unavailable_reason = c.reference_unavailable_reason
        caps.standalone_last_frame |= c.standalone_last_frame
        caps.supports_frame_pair = caps.supports_frame_pair or bool(c.supports_frame_pair)
        caps.features |= c.features
        for kind, transports in c.reference_transports.items():
            caps.reference_transports[kind] = sorted(
                set(caps.reference_transports.get(kind, [])) | set(transports)
            )
        caps.max_reference_images = max(caps.max_reference_images, c.max_reference_images)
        caps.max_reference_only_images = max(
            caps.max_reference_only_images, c.max_reference_only_images or 0
        )
        caps.max_reference_videos = max(caps.max_reference_videos, c.max_reference_videos)
        caps.max_reference_audios = max(caps.max_reference_audios, c.max_reference_audios)
        caps.max_video_seconds = max(caps.max_video_seconds or 0, c.max_video_seconds or 0)
        for key, spec in c.param_schema.items():
            current = caps.param_schema.setdefault(key, {"enum": []})["enum"]
            current.extend(v for v in spec.get("enum", []) if v not in current)
    if caps.max_reference_videos or caps.max_reference_audios:
        caps.reference_unavailable_reason = None
    if reference_limits:
        caps.max_reference_files = max(reference_limits)
    # A mixed group can still use ordinary references. Don't impose H3's file rules
    # or default sound parameter on another capable provider in that group.
    if not omni_only:
        caps.features.discard("omni_reference")
    if any(
        "generate_audio" not in (r.get("capabilities") or {}).get("param_schema", {})
        for r in candidates
    ):
        caps.param_schema.pop("generate_audio", None)
    caps.adaptive_reference_only = bool(adaptive_policies) and all(adaptive_policies)
    # A fixed ratio must still be routable when another image-capable channel accepts it.
    caps.aspect_ratio_from_image = image_ratio_policies == {True}
    caps.aspect_ratio_from_first_frame = frame_ratio_policies == {True}
    caps.exclusive_frame_references = bool(frame_policies) and all(frame_policies)
    return caps


def estimate_plan(route_plan):
    amounts = [c["cost_points"] for c in route_plan["candidates"]]
    return CostEstimate(
        points=max((a or 0 for a in amounts), default=0),
        detail={
            "pricing": "configured" if all(a is not None for a in amounts) else "unconfigured",
            "min_points": min((a or 0 for a in amounts), default=0),
            "max_points": max((a or 0 for a in amounts), default=0),
            "message": display("generation.routedCreditEstimate")
            if all(a is not None for a in amounts)
            else display("generation.routeMissingPrice"),
            "model_name": route_plan["name"],
            "available_routes": len(amounts),
        },
    )
