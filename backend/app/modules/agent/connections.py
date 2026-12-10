"""A project member can issue one revocable external-assistant credential."""

import secrets
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, Response
from sqlalchemy import delete, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.core.auth_controls import token_hash, validate_user_session
from app.core.database import get_db
from app.core.deps import ProjectContext, get_project_context
from app.core.errors import Unauthorized
from app.core.localization import msg
from app.models.agent import AgentConnection
from app.models.identity import User

router = APIRouter(prefix="/projects/{project_id}/agent/connection", tags=["agent"])
DB = Depends(get_db, scope="function")
MEMBER = Depends(get_project_context)


@router.get("")
def status(response: Response, ctx: ProjectContext = MEMBER, db: Session = DB):
    response.headers["Cache-Control"] = "no-store"
    row = db.get(AgentConnection, (ctx.project.id, ctx.user.id))
    if not row or row.auth_version != ctx.user.auth_version:
        return {"active": False, "expires_at": None, "last_used_at": None}
    return {
        "active": row.expires_at > datetime.now(UTC),
        "expires_at": row.expires_at,
        "last_used_at": row.last_used_at,
    }


@router.post("")
def issue(response: Response, ctx: ProjectContext = MEMBER, db: Session = DB):
    secret = "insp_mcp_" + secrets.token_urlsafe(32)
    expires = datetime.now(UTC) + timedelta(days=30)
    values = {
        "token_hash": token_hash(secret),
        "auth_version": ctx.user.auth_version,
        "expires_at": expires,
        "last_used_at": None,
    }
    db.execute(
        insert(AgentConnection)
        .values(project_id=ctx.project.id, user_id=ctx.user.id, **values)
        .on_conflict_do_update(index_elements=["project_id", "user_id"], set_=values)
    )
    response.headers["Cache-Control"] = "no-store"
    return {"token": secret, "expires_at": expires}


@router.delete("", status_code=204)
def revoke(ctx: ProjectContext = MEMBER, db: Session = DB):
    db.execute(
        delete(AgentConnection).where(
            AgentConnection.project_id == ctx.project.id, AgentConnection.user_id == ctx.user.id
        )
    )


def authenticate(db, project_id, digest):
    row = db.scalar(
        select(AgentConnection).where(
            AgentConnection.token_hash == digest, AgentConnection.project_id == project_id
        )
    )
    if not row or row.expires_at <= datetime.now(UTC):
        raise Unauthorized(msg("agent.connectionTokenExpired"))
    user = db.get(User, row.user_id)
    validate_user_session(user, {"ver": row.auth_version})
    return get_project_context(project_id, user, db)


def record_use(db, project_id, digest):
    now = datetime.now(UTC)
    result = db.execute(
        update(AgentConnection)
        .where(
            AgentConnection.project_id == project_id,
            AgentConnection.token_hash == digest,
            AgentConnection.expires_at > now,
        )
        .values(last_used_at=now)
    )
    if not result.rowcount:
        raise Unauthorized(msg("agent.connectionTokenChanged"))
