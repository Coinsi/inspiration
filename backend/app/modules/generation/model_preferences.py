"""Account preferences never grant access to a provider or another project's data."""

import uuid
from typing import Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.deps import get_current_user, get_project_context
from app.core.errors import Conflict
from app.core.localization import msg
from app.models.identity import User
from app.modules.generation import model_access as access
from app.modules.generation.service import list_providers

router = APIRouter(prefix="/me/model-preferences", tags=["model-preferences"])
DB = Depends(get_db, scope="function")
USER = Depends(get_current_user)


class Change(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project_id: uuid.UUID | None = None
    provider: str = Field(min_length=1, max_length=128)
    action: Literal["enable", "disable", "default", "clear"]
    revision: int = Field(ge=0)


def _catalog(db, user, project_id):
    if project_id:
        get_project_context(project_id, user, db)
    rows = list_providers(db, project_id, user.id, include_disabled=True)
    items = []
    for row in rows:
        cfg = row["config"]
        if not row["enabled"] or cfg.get("hidden_from_catalog") or not row["catalog_capabilities"]:
            continue
        items.append(
            {
                **row,
                "channel_name": "" if cfg.get("scope") == "platform" else row["channel_name"],
                "endpoint": None,
                "capabilities": {},
                "config": {
                    k: cfg[k]
                    for k in (
                        "model",
                        "modality",
                        "scope",
                        "brand",
                        "price",
                        "audio_kind",
                        "description",
                        "is_default",
                        "personal_enabled",
                        "personal_default",
                    )
                    if k in cfg
                },
            }
        )
    return items


@router.get("")
def preferences(project_id: uuid.UUID | None = None, user: User = USER, db: Session = DB):
    return {
        "revision": access.prefs(user).get("revision", 0),
        "items": _catalog(db, user, project_id),
    }


@router.post("")
def change(data: Change, user: User = USER, db: Session = DB):
    db.execute(
        select(User)
        .where(User.id == user.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    ).scalar_one()
    current = access.prefs(user)
    if data.revision != current.get("revision", 0):
        raise Conflict(msg("generation.preferenceChanged"))
    item = next(
        (
            row
            for row in _catalog(db, user, data.project_id)
            if row["provider_name"] == data.provider
        ),
        None,
    )
    if not item:
        raise access.rejected()
    cfg = item["config"]
    modality = cfg.get("modality") or ("text" if item["kind"] == "llm" else None)
    scope = None if cfg.get("scope") in ("platform", "personal") else data.project_id
    group = access.default_key(modality, scope)
    name = access.key(data.provider)
    choice = access.choice_key(name, scope)
    defaults = dict(current.get("defaults", {}))
    disabled = set(current.get("disabled", []))
    if data.action == "default":
        disabled.discard(choice)
        defaults.pop(access.default_key(modality, data.project_id), None)
        defaults[group] = name
    elif data.action == "enable":
        disabled.discard(choice)
    else:
        if data.action == "disable":
            disabled.add(choice)
        if defaults.get(group) == name:
            defaults.pop(group)
    user.model_preferences = {
        "revision": data.revision + 1,
        "defaults": defaults,
        "disabled": sorted(disabled),
    }
    db.flush()
    return {"revision": data.revision + 1}
