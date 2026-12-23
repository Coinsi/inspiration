"""Browser-bound, read-only personal cloud connectors."""

import json
import logging
import secrets
import uuid
from html import escape
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import HTMLResponse
from fastapi.security import HTTPAuthorizationCredentials
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.auth_controls import limit_auth
from app.core.database import get_db
from app.core.deps import ProjectContext, _bearer, get_current_user, require_action
from app.core.errors import AppError, Forbidden
from app.core.localization import msg, render_labels
from app.models.cloud_drive import DriveGrant
from app.models.identity import User
from app.modules.cloud_drive import continuations, files, grants, imports, providers
from app.modules.cloud_drive.providers import Provider

router = APIRouter(tags=["personal-cloud-storage"])
DB = Annotated[Session, Depends(get_db, scope="function")]
Owner = Annotated[User, Depends(get_current_user)]
_TOKEN = "__Host-inspiration-drive-"


class AccessFilter(logging.Filter):
    def filter(self, record):
        args = record.args
        return not (
            isinstance(args, tuple)
            and len(args) >= 3
            and isinstance(args[2], str)
            and args[2].startswith(providers.CALLBACK + "/")
        )


logging.getLogger("uvicorn.access").addFilter(AccessFilter())


class Browse(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    query: str = Field(default="", max_length=100)
    cursor: str | None = Field(default=None, max_length=16384)
    folder: str | None = Field(default=None, max_length=8192)


class Link(BaseModel):
    model_config = ConfigDict(extra="forbid")
    assistant: StrictBool = False
    channel: uuid.UUID | None = None
    continuation: continuations.Continuation | None = None


class Access(BaseModel):
    model_config = ConfigDict(extra="forbid")
    assistant: StrictBool
    continuation: continuations.Continuation | None = None


class Import(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ticket: str = Field(min_length=32, max_length=8192)
    request_key: uuid.UUID


@router.get("/me/drives")
def list_drives(db: DB, user: Owner, response: Response):
    response.headers["Cache-Control"] = "private, no-store"
    return grants.status(db, user)


@router.post("/me/drives/{provider}/authorize")
def authorize(
    provider: Provider,
    request: Request,
    response: Response,
    user: Owner,
    db: DB,
    cred: Annotated[HTTPAuthorizationCredentials, Depends(_bearer)],
    data: Link | None = None,
):
    data = data or Link()
    if data.continuation:
        if not data.assistant:
            raise Forbidden(msg("drive.consentRequired"))
        continuations.locate(db, user.id, provider, data.continuation)
    limit_auth(db, request, "drive_" + str(user.id))
    url, browser = grants.start(
        db, user, provider, cred.credentials,
        assistant=data.assistant,
        channel=str(data.channel) if data.channel else None,
        continuation=data.continuation.model_dump(mode="json") if data.continuation else None,
    )
    response.set_cookie(
        _TOKEN + provider,
        browser,
        max_age=providers.BROWSER_TTL,
        httponly=True,
        secure=True,
        samesite="lax",
        path="/",
    )
    response.headers["Cache-Control"] = "no-store"
    return {"url": url}


@router.get("/cloud/oauth/{provider}/callback", include_in_schema=False)
def callback(provider: Provider, request: Request, db: DB):
    success = False
    linked = {}
    destination = "/projects?account=drives"
    try:
        query = request.query_params
        success = grants.finish(
            db,
            provider,
            query.get("state", ""),
            request.cookies.get(_TOKEN + provider, ""),
            "" if query.get("error") else query.get("code", ""),
            linked=linked,
        )
        db.commit()
    except AppError:
        success = False
        db.rollback()
    destination = linked.get("destination", destination)
    channel = "inspiration-drive"
    if linked.get("channel"):
        channel += "-" + str(uuid.UUID(linked["channel"]))
    # No provider text, state, code, credentials, external URLs or analytics in the response.
    nonce = secrets.token_urlsafe(24)
    message = escape(render_labels(msg("drive.linked" if success else "drive.linkFailed")))
    target = json.dumps(destination)
    result = HTMLResponse(
        '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
        f"<title>{message}</title><p>{message}</p>"
        f'<script nonce="{nonce}">history.replaceState(null,"",{target});'
        'if ("BroadcastChannel" in window) { const c = new BroadcastChannel('
        f'{json.dumps(channel)});'
        f'c.postMessage("{("linked" if success else "failed")}");c.close();}}'
        f'window.close();setTimeout(()=>location.replace({target}),300);</script>',
        headers={
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": (
                f"default-src 'none'; script-src 'nonce-{nonce}'; "
                "frame-ancestors 'none'; base-uri 'none'"
            ),
        },
    )
    if linked.get("matched"):
        # A stale callback from a different tab must not clear the active browser cookie.
        result.delete_cookie(
            _TOKEN + provider, secure=True, httponly=True, samesite="lax", path="/",
        )
    return result


@router.put("/me/drives/{provider}/assistant", status_code=204)
def set_access(provider: Provider, data: Access, db: DB, user: Owner):
    pair = (
        continuations.locate(db, user.id, provider, data.continuation)
        if data.continuation else None
    )
    if pair and not data.assistant:
        continuations.release(db, pair, None)
        return
    if data.assistant:
        providers.client_for(provider, db)
    row = db.scalar(select(DriveGrant).where(
        DriveGrant.user_id == user.id, DriveGrant.provider == provider,
    ).with_for_update())
    if not row or not row.epoch:
        raise providers.Reconnect()
    row.assistant_epoch = (row.assistant_epoch or uuid.uuid4()) if data.assistant else None
    row.pending_hash = None
    if pair:
        continuations.release(db, pair, row.assistant_epoch)


@router.delete("/me/drives/{provider}", status_code=204)
def disconnect(provider: Provider, db: DB, user: Owner):
    grants.disconnect(db, user, provider)


@router.post("/me/drives/{provider}/files")
def browse(provider: Provider, data: Browse, db: DB, user: Owner, response: Response):
    response.headers["Cache-Control"] = "private, no-store"
    return files.listing(db, user.id, provider, data)


@router.post("/projects/{project_id}/drives/{provider}/import")
def select_file(
    provider: Provider,
    data: Import,
    db: DB,
    response: Response,
    ctx: Annotated[ProjectContext, Depends(require_action("agent.run"))],
):
    response.headers["Cache-Control"] = "private, no-store"
    return imports.import_file(db, ctx, provider, data)
