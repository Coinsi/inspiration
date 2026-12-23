"""Site-owned OAuth clients. No access to private grants, tokens, or files."""

import json
from typing import Annotated, Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict, Field, SecretStr, StrictBool
from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.core import audit
from app.core.config import settings
from app.core.database import get_db
from app.core.errors import CapabilityUnsupported, Conflict
from app.core.localization import msg
from app.core.platform_permissions import super_admin
from app.models.cloud_drive import DriveGrant, DriveIntegration
from app.models.identity import User
from app.modules.cloud_drive import feishu_mcp, providers
from app.modules.cloud_drive.providers import Provider

router = APIRouter(prefix="/connections")
DB = Annotated[Session, Depends(get_db, scope="function")]
Super = Annotated[User, Depends(super_admin)]


class Update(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    revision: int = Field(ge=0, strict=True)
    enabled: StrictBool
    transport: Literal["api", "mcp"] = "api"
    client_id: str = Field(default="", max_length=512)
    client_secret: SecretStr | None = Field(default=None, max_length=4096)
    register_client: StrictBool = Field(default=False, alias="register")


def _display(name, row, counts):
    callback = providers.callback_for(name)
    identity = row.client_id if row else getattr(settings, f"cloud_{name}_client_id").strip()
    transport = row.transport if row else "api"
    has_secret = bool(providers.secret_for(name, row))
    return {
        "provider": name,
        "transport": transport,
        "enabled": row.enabled if row else getattr(settings, f"cloud_{name}_enabled"),
        "configured": bool(providers.configured(name, rows={name: row})),
        "revision": row.revision if row else 0,
        "client_id": identity,
        "has_secret": has_secret,
        "callback": callback,
        "ready": bool(callback and providers.cipher()),
        "connected": counts[0],
        "assistant": counts[1],
        "api_scope": providers.SERVICES[name].scope,
        "mcp_scope": providers.FEISHU_DOCS.scope if name == "feishu" else None,
    }


@router.get("")
def overview(db: DB, actor: Super):
    rows = providers.overrides(db)
    counts = {
        key: (total, automatic)
        for key, total, automatic in db.execute(
            select(DriveGrant.provider, func.count(), func.count(DriveGrant.assistant_epoch))
            .where(DriveGrant.epoch.is_not(None))
            .group_by(DriveGrant.provider)
        )
    }
    return [_display(name, rows.get(name), counts.get(name, (0, 0))) for name in providers.SERVICES]


def _validate(provider, item, data):
    identity = data.client_id
    key = data.client_secret.get_secret_value().strip() if data.client_secret else ""
    if any(ord(c) < 33 for c in identity + key):
        raise CapabilityUnsupported(msg("drive.setup"))
    saved = item["transport"] == data.transport and identity == item["client_id"]
    if data.enabled and not item["ready"]:
        raise CapabilityUnsupported(msg("drive.setup"))
    if data.transport == "mcp":
        if provider != "feishu" or key or (not data.register_client and not (identity and saved)):
            raise CapabilityUnsupported(msg("drive.setup"))
        if data.register_client and (identity or not data.enabled or item["transport"] == "mcp"):
            raise Conflict(msg("drive.setup"))
    elif data.register_client or not identity or not (key or (saved and item["has_secret"])):
        raise CapabilityUnsupported(msg("drive.setup"))
    return saved, key


@router.post("/{provider}/check")
def check(provider: Provider, data: Update, db: DB, actor: Super):
    # Local readiness plus public MCP metadata only. This is never a bogus
    # token exchange or a claim to have validated a user's files.
    item = _display(provider, providers.overrides(db).get(provider), (0, 0))
    if item["revision"] != data.revision:
        raise Conflict(msg("drive.staleConfig"))
    _validate(provider, item, data)
    if not item["ready"]:
        raise CapabilityUnsupported(msg("drive.setup"))
    db.commit()
    if data.transport == "mcp":
        feishu_mcp.check_service()
    return {"ready": True, "checked_discovery": data.transport == "mcp"}


@router.put("/{provider}")
def configure(provider: Provider, data: Update, db: DB, actor: Super):
    # One administrator per provider, including first registration. Do not
    # silently retry a registration request on a timeout or a double click.
    if not db.scalar(
        select(func.pg_try_advisory_xact_lock(func.hashtext("drive_integration:" + provider)))
    ):
        raise Conflict(msg("drive.staleConfig"))
    row = providers.overrides(db).get(provider)
    item = _display(provider, row, (0, 0))
    if item["revision"] != data.revision:
        raise Conflict(msg("drive.staleConfig"))
    saved, secret = _validate(provider, item, data)
    identity = data.client_id
    if data.register_client:
        identity = feishu_mcp.register(item["callback"])
    if data.transport == "api":
        secret = secret or providers.secret_for(provider, row)
    if not (box := providers.cipher()):
        raise CapabilityUnsupported(msg("drive.setup"))
    if not row:
        row = DriveIntegration(provider=provider)
        db.add(row)
    row.client_id = identity
    row.secret = (
        box.encrypt(json.dumps(["drive-client", provider, identity, secret]).encode())
        if secret
        else None
    )
    row.enabled, row.transport, row.revision = data.enabled, data.transport, data.revision + 1
    if not saved:
        # A new client must not inherit another app's OAuth grants, in-flight
        # callbacks, refresh leases or assistant permissions.
        db.execute(
            update(DriveGrant)
            .where(DriveGrant.provider == provider)
            .values(
                pending_hash=None,
                credentials=None,
                epoch=None,
                assistant_epoch=None,
                expires_at=None,
                lease_id=None,
                lease_until=None,
            )
        )
    audit.record(
        db,
        user_id=actor.id,
        action="connection.configure",
        target_type="drive_integration",
        detail={
            "provider": provider,
            "enabled": row.enabled,
            "transport": row.transport,
            "changed_client": not saved,
            "revision": row.revision,
        },
    )
    db.flush()
    return {"revision": row.revision}
