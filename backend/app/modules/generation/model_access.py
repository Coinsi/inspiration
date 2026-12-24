"""Visibility and authorization shared by discovery, quotes and actual model selection."""

import uuid
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import select

from app.core.errors import CapabilityUnsupported, Forbidden
from app.core.localization import display, msg
from app.core.platform_permissions import role
from app.models.generation import CreativeModel
from app.models.identity import User


class Audience(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: Literal["all", "internal", "selected"]
    users: list[uuid.UUID] = Field(default_factory=list, max_length=500)

    @model_validator(mode="after")
    def validate_users(self):
        if bool(self.users) != (self.mode == "selected") or len(set(self.users)) != len(self.users):
            raise ValueError(display("generation.modelAudience"))
        return self


def audience_value(db, project_id, value):
    if project_id is not None:
        raise Forbidden(msg("generation.modelAudience"))
    if value.users:
        found = set(db.scalars(select(User.id).where(User.id.in_(value.users))))
        if found != set(value.users):
            raise CapabilityUnsupported(msg("generation.modelAudience"))
    return value.model_dump(mode="json")


def actor(db, user_id):
    return db.get(User, user_id) if user_id else None


def brand(config):
    from app.adapters.generation.video_specs import HAPPYWAN_IDS

    if config.get("protocol") == "happywan_video" or str(config.get("model")) in HAPPYWAN_IDS:
        return "bailian"
    return None


def key(name):
    # Both spellings of a routed UUID resolve to the same model.
    if name.startswith("creative_"):
        try:
            return "creative_" + uuid.UUID(name[9:]).hex
        except ValueError:
            pass
    return name


def prefs(user):
    return (user.model_preferences if user else None) or {}


def allows(user, row):
    access = row.audience or {"mode": "all"}
    if access.get("mode") == "all":
        return True
    if not user or not user.is_active:
        return False
    if access.get("mode") == "internal":
        return role(user) in {"admin", "super"}
    return access.get("mode") == "selected" and str(user.id) in access.get("users", ())


def rejected():
    return Forbidden(msg("generation.modelUnavailable"))


def choice_key(name, project_id=None):
    return f"{project_id}/{key(name)}" if project_id else key(name)


def check_choice(user, name, project_id=None):
    if choice_key(name, project_id) in prefs(user).get("disabled", ()):
        raise rejected()


def check_profiles(db, user, scope, profiles):
    """Never expose a route's backing credentials as an unrestricted alternative."""
    bound = {}
    for row in profiles:
        if not allows(user, row):
            raise rejected()
        check_choice(user, row.provider_name, scope)
        if row.config.get("channel_id"):
            bound[str(row.id)] = row
    if not bound:
        return
    # Read the binding list once per scope, even for a batch of many quotes.
    for model in db.scalars(
        select(CreativeModel).where(
            CreativeModel.project_id == scope,
            CreativeModel.modality.in_({row.config.get("modality") for row in bound.values()}),
        )
    ):
        routes = model.definition.get("routes", [])
        for route in routes:
            profile = bound.get(route.get("profile_id"))
            if not profile or not binding(profile, model.modality, model.enabled, route):
                continue
            # Historic plans may use the original ID of a 1:1 channel
            # alias. It must have identical access, pricing and target.
            if (
                len(routes) != 1
                or not model.enabled
                or not route.get("enabled", True)
                or model.definition.get("price_policy", "channel") != "channel"
                or not allows(user, model)
            ):
                raise rejected()
            check_choice(user, "creative_" + model.id.hex, scope)


def binding(profile, modality, enabled, route):
    # Older projects can have an independently selected default text profile
    # and an unrelated inactive route that once referenced it.
    if profile.config.get("modality") != modality:
        return False
    return not (
        profile.project_id is not None
        and modality == "text"
        and profile.config.get("is_default")
        and not (enabled and route.get("enabled", True))
    )


def members(row, directory):
    for route in row.definition.get("routes", []):
        try:
            profile = directory.profiles.get(uuid.UUID(str(route.get("profile_id"))))
        except ValueError:
            continue
        if profile and binding(profile, row.modality, row.enabled, route):
            yield profile


def route_allowed(user, row, directory):
    # Wrapping a restricted channel in another route cannot expand its audience.
    return allows(user, row) and all(allows(user, p) for p in members(row, directory))


def check_route(user, row, directory):
    check_choice(user, "creative_" + row.id.hex, row.project_id)
    if not route_allowed(user, row, directory):
        raise rejected()


def default_key(modality, project_id):
    return f"{project_id}/{modality}" if project_id else modality


def apply_preferences(entries, user, project_id, *, include_disabled=False):
    """Overlay personal defaults only when the chosen model is still available."""
    from app.modules.generation.channels import catalog_modality

    settings = prefs(user)
    disabled = set(settings.get("disabled", ()))
    defaults = settings.get("defaults", {})
    groups = {}
    result = []
    for entry in entries:
        item = entry if isinstance(entry, dict) else entry.model_dump()
        cfg = item["config"] = dict(item["config"])
        if label := brand(cfg):
            cfg["brand"] = label
        name = key(item["provider_name"])
        modality = catalog_modality(item["kind"], name, cfg, item.get("capabilities"))
        if item["kind"] == "generation" and (modality or include_disabled):
            # Only annotate the response. Never tighten a legacy adapter's execution contract.
            cfg["modality"] = modality or "image"
        scope = None if cfg.get("scope") in {"platform", "personal"} else project_id
        off = choice_key(name, scope) in disabled
        if off and not include_disabled:
            continue
        if include_disabled:
            cfg["personal_enabled"] = not off
        result.append(item)
        if not item["enabled"] or cfg.get("hidden_from_catalog") or off:
            continue
        groups.setdefault(modality or "image", {})[name] = cfg
    for modality, models in groups.items():
        preferred = models.get(defaults.get(default_key(modality, project_id)))
        if preferred is None:
            preferred = models.get(defaults.get(modality))
        if preferred is not None:
            preferred["personal_default"] = True
        else:
            # Expose a single effective default to every picker and tool. A
            # project preset overrides a platform preset within the project.
            candidates = [cfg for cfg in models.values() if cfg.get("is_default")]
            if not candidates:
                continue
            preferred = min(
                candidates,
                key=lambda cfg: (bool(cfg.get("scope")), cfg.get("protocol") != "routed"),
            )
        for cfg in models.values():
            cfg["is_default"] = cfg is preferred
    return result
