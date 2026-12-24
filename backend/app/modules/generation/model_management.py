"""An administrator acts on a creator-facing model without rewriting its connection."""

import uuid
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from sqlalchemy import select

from app.core import audit
from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import display, msg
from app.models.generation import CreativeModel, ModelChannel
from app.models.identity import User
from app.modules.generation import model_access as access
from app.modules.generation import model_catalog as catalog
from app.modules.generation.model_scope import lock_model_scope


class Change(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source: Literal["model", "profile", "channel"]
    id: uuid.UUID
    revision: int = Field(ge=0)
    action: Literal["enable", "disable", "default", "clear", "audience"]
    audience: access.Audience | None = None

    @model_validator(mode="after")
    def valid(self):
        if (self.action == "audience") != (self.audience is not None) or (
            self.source == "channel" and self.action != "enable"
        ):
            raise ValueError(display("generation.modelAudience"))
        return self


def _audience(row):
    return row.audience or {"mode": "all", "users": []}


def _revision(row):
    if isinstance(row, (CreativeModel, ModelChannel)):
        return row.revision
    return row.config.get("revision", 1)


def _modality(row):
    from app.modules.generation.channels import profile_modality

    if isinstance(row, CreativeModel):
        return row.modality
    return profile_modality(row)


def _default(row):
    data = row.definition if isinstance(row, CreativeModel) else row.config
    return bool(data.get("is_default"))


def _save(row, default):
    if isinstance(row, CreativeModel):
        row.revision += 1
        row.definition = {**row.definition, "is_default": default}
    else:
        row.config = {**row.config, "is_default": default, "revision": _revision(row) + 1}


def _entry(row, name, source):
    return {
        "id": row.id,
        "revision": _revision(row),
        "name": name,
        "source": source,
        "enabled": row.enabled,
        "modality": _modality(row),
        "is_default": _default(row),
        "audience": _audience(row),
    }


def _directory(db, scope, directory, models):
    from app.modules.generation.service import _scoped_catalog

    entries = _scoped_catalog(db, scope, None, directory=directory, rows=models, management=True)
    public = {}
    for entry in entries:
        data = entry if isinstance(entry, dict) else entry.model_dump()
        public[data["provider_name"]] = data
    profiles = {}
    for row in directory.profiles.values():
        ch = directory.channel(row)
        data = public.get(row.provider_name)
        if not data or (not ch and row.config.get("channel_id")):
            continue
        cfg = data["config"]
        profiles[row.id] = {
            **_entry(row, data["display_name"], "profile"),
            "provider": row.provider_name,
            "model": cfg.get("model"),
            "channel": ch.name if ch else row.provider_name,
            "channel_id": ch.id if ch else None,
            "channel_revision": ch.revision if ch else None,
            "channel_enabled": ch.enabled if ch else None,
            "brand": access.brand(cfg),
            "price": cfg.get("price"),
            "available": data["enabled"] and bool(data.get("catalog_capabilities")),
            "bound": bool(cfg.get("hidden_from_catalog")),
        }
    result = []
    for model in models:
        info = catalog.public(db, model, True, directory=directory)
        data = public[info["provider_name"]]
        routes = []
        for route in info["routes"]:
            item = profiles.get(catalog._identifier(route["profile_id"]))
            if item and item["modality"] == model.modality:
                routes.append(
                    {
                        **item,
                        "available": route["available"],
                        "route_enabled": route["enabled"],
                        "reason": route["reason"],
                        "priority": route["priority"],
                    }
                )
        result.append(
            {
                **_entry(model, model.name, "model"),
                "provider": info["provider_name"],
                "routes": routes,
                "route_count": len(info["routes"]),
                "available": data["enabled"],
                "brand": data["config"].get("brand"),
                "price": data["config"].get("price"),
            }
        )
    return result + [p for p in profiles.values() if not p["bound"]]


def listing(db, ctx):
    scope = ctx.project.id
    directory = catalog.RouteDirectory(db, scope)
    items = _directory(db, scope, directory, catalog.rows(db, scope))
    ids = {
        uuid.UUID(ident)
        for item in items
        for r in (item, *item.get("routes", []))
        for ident in r["audience"].get("users", [])
    }
    users = []
    if ids:
        users = [
            dict(row)
            for row in db.execute(
                select(User.id, User.username, User.display_name, User.email).where(
                    User.id.in_(ids)
                )
            ).mappings()
        ]
    return {"items": items, "users": users}


def _validate_activation(row, channel):
    # Drafts can be saved without all required inputs. Use the same checks
    # as the connection editor, without re-saving the model or credentials.
    from app.modules.generation import channels

    standalone = channel is None
    if standalone:
        # No migration or credential copy is needed to manage an older project.
        channel = ModelChannel(endpoint=row.endpoint or "")
    values = channels.public_model(row, channel.endpoint)
    if standalone and row.kind == "llm":
        values["protocol"] = "cloud_llm"
    if values["modality"] != "text" and "input_capabilities" not in row.config:
        values.pop("input_capabilities", None)
    values.update(enabled=True, is_default=False, parameters=values["configured_parameters"])
    try:
        data = channels.ModelIn.model_validate(
            {key: value for key, value in values.items() if key in channels.ModelIn.model_fields}
        )
    except ValidationError as exc:
        raise CapabilityUnsupported(msg("generation.modelUnavailable")) from exc
    channels.validate_model_output(data, channel.provider_template_id)
    channels.apply_model_facts(channel, data, creating=False)


def change(db, ctx, data):
    scope = ctx.project.id
    lock_model_scope(db, scope)
    directory = catalog.RouteDirectory(db, scope)
    models = catalog.rows(db, scope)
    lookup = {
        "model": {m.id: m for m in models},
        "channel": directory.channels,
        "profile": directory.profiles,
    }
    row = lookup[data.source].get(data.id)
    if not row or (
        data.source == "profile" and row.config.get("channel_id") and not directory.channel(row)
    ):
        raise NotFound(msg("generation.theModelDoesNotExist"))
    if data.revision != _revision(row):
        raise Conflict(msg("generation.theModelHasBeenModifiedPleaseReadTheContent"))
    if data.source == "channel":
        if not row.endpoint or not row.credentials_encrypted:
            raise CapabilityUnsupported(
                msg("generation.modelConnectionLacksAnAddressOrKeyPleaseReconnect")
            )
        row.enabled = True
        row.revision += 1
    else:
        default = _default(row)
        if data.action == "audience":
            row.audience = access.audience_value(db, scope, data.audience)
        elif data.action == "default":
            # Validate the same aggregated contract that end users actually see.
            items = _directory(db, scope, directory, models)
            if not any(
                x["id"] == data.id and x["source"] == data.source and x["available"] for x in items
            ):
                raise CapabilityUnsupported(msg("generation.modelUnavailable"))
            for other in [*models, *directory.profiles.values()]:
                if other is not row and _modality(other) == _modality(row) and _default(other):
                    _save(other, False)
            default = True
        elif data.action == "clear":
            default = False
        elif data.action == "disable":
            if data.source == "model":
                for profile in access.members(row, directory):
                    if _default(profile):
                        _save(profile, False)
            row.enabled = default = False
        else:
            if data.source == "profile":
                _validate_activation(row, directory.channel(row))
            if data.source == "model" and not any(
                r.get("enabled", True) for r in row.definition.get("routes", [])
            ):
                raise CapabilityUnsupported(display("generation.toEnableTheModelYouNeedAtLeastOne"))
            row.enabled = True
        _save(row, default)
    audit.record(
        db,
        action="model.management." + data.action,
        user_id=ctx.user.id,
        project_id=scope,
        target_id=row.id,
        target_type={
            "channel": "model_channel",
            "model": "creative_model",
            "profile": "provider_config",
        }[data.source],
        detail={
            "revision": _revision(row),
            **(
                {"mode": data.audience.mode, "count": len(data.audience.users)}
                if data.audience
                else {}
            ),
        },
    )
    db.flush()
    return {"id": row.id, "revision": _revision(row)}
