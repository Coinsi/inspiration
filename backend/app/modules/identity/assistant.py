"""Private defaults on the account and sparse exceptions on its membership.

Never store paid generation grants here. Follow-ups use their existing run snapshot.
"""

from typing import Annotated, Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from sqlalchemy import select
from sqlalchemy.orm import Session, undefer

from app.core.database import get_db
from app.core.deps import ProjectContext, get_current_user, get_project_context
from app.core.errors import Conflict, NotFound
from app.core.localization import msg
from app.models.identity import Membership, User

router = APIRouter(tags=["account"])


class Options(BaseModel):
    model_config = ConfigDict(extra="forbid")
    profile: Literal["standard", "extended", "auto"] | None = None
    allow_web: StrictBool | None = None
    use_memory: StrictBool | None = None
    use_history: StrictBool | None = None
    auto_memory: StrictBool | None = None
    allow_sandbox: StrictBool | None = None


class Change(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(strict=True, ge=0)
    options: Options


def _read(value):
    return Change.model_validate(value or {"revision": 0, "options": {}})


def _snapshot(account, project=None):
    from app.modules.conversation.schemas import AgentOptions

    personal, overrides = _read(account), _read(project)
    raw = {
        **personal.options.model_dump(exclude_none=True),
        **overrides.options.model_dump(exclude_none=True),
    }
    resolved = AgentOptions(**raw)
    return {
        "personal": personal.model_dump(exclude_none=True),
        "project": overrides.model_dump(exclude_none=True),
        # AgentOptions excludes default-valued fields on the wire for old fingerprints.
        "effective": {key: getattr(resolved, key) for key in Options.model_fields},
    }


def snapshot(db, ctx):
    row = db.execute(
        select(User.assistant_defaults, Membership.assistant_overrides)
        .join(Membership, Membership.user_id == User.id)
        .where(User.id == ctx.user.id, Membership.project_id == ctx.project.id)
    ).one_or_none()
    if not row:
        raise NotFound(msg("identity.assistantChanged"))
    return _snapshot(*row)


def resolve_turn(db, ctx, data):
    """Resolve at submission, after the replay check. A stale tab cannot restore old grants."""
    from app.modules.conversation.schemas import AgentOptions

    if data.production or (data.agent_options and not data.assistant_revision):
        return data
    view = snapshot(db, ctx)
    version = (view["personal"]["revision"], view["project"]["revision"])
    if data.assistant_revision and data.assistant_revision != version:
        raise Conflict(msg("identity.assistantChanged"))
    if data.agent_options or version == (0, 0):
        return data
    options = AgentOptions(**view["effective"])
    if not options.use_memory or data.media:
        options.auto_memory = False
    if data.media:
        options.allow_web = options.allow_sandbox = False
        options.profile = "standard"
    return data.model_copy(update={"agent_options": options})


def _save(db, column, conditions, data):
    entity = column.class_
    row = db.scalar(
        select(entity)
        .where(*conditions)
        .options(undefer(column))
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if not row:
        raise NotFound(msg("identity.assistantChanged"))
    old = _read(getattr(row, column.key))
    if old.options != data.options:
        if old.revision != data.revision:
            raise Conflict(msg("identity.assistantChanged"))
        new = Change(revision=old.revision + 1, options=data.options)
        setattr(row, column.key, new.model_dump(exclude_none=True))
        db.flush()
    return getattr(row, column.key)


@router.get("/me/assistant-settings")
def personal_settings(user: Annotated[User, Depends(get_current_user)]):
    return _snapshot(user.assistant_defaults)


@router.put("/me/assistant-settings")
def save_personal_settings(
    data: Change,
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db, scope="function")],
):
    return _snapshot(_save(db, User.assistant_defaults, (User.id == user.id,), data))


@router.get("/projects/{project_id}/assistant-settings")
def project_settings(
    ctx: Annotated[ProjectContext, Depends(get_project_context)],
    db: Annotated[Session, Depends(get_db, scope="function")],
):
    return snapshot(db, ctx)


@router.put("/projects/{project_id}/assistant-settings")
def save_project_settings(
    data: Change,
    ctx: Annotated[ProjectContext, Depends(get_project_context)],
    db: Annotated[Session, Depends(get_db, scope="function")],
):
    _save(
        db, Membership.assistant_overrides,
        (Membership.project_id == ctx.project.id, Membership.user_id == ctx.user.id),
        data,
    )
    return snapshot(db, ctx)
