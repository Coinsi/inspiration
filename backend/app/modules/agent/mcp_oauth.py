"""First-party CLI and desktop authorization with scoped, rotating grants."""

import base64
import hashlib
import re
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated
from urllib.parse import urlencode, urlsplit

from fastapi import APIRouter, Depends, Form, Request, Response
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import BaseModel, Field
from sqlalchemy import delete, or_, select
from sqlalchemy.orm import Session

from app.core.auth_controls import token_hash, validate_user_session
from app.core.database import get_db
from app.core.deps import ProjectContext, get_current_user, get_project_context
from app.core.errors import AppError, Forbidden, Unauthorized
from app.core.localization import msg, render_labels
from app.models.agent import AgentOAuthGrant as Grant
from app.models.agent import UsedRefreshToken
from app.models.identity import Membership, Project, User

router = APIRouter(tags=["Native client authorization"])
DB = Depends(get_db, scope="function")
MEMBER = Depends(get_project_context)
AUTH_USER = Depends(get_current_user)
FormValue = Annotated[str, Form(max_length=1600)]
SCOPE = "project:creative"
READ_SCOPE = "project:read"
NATIVE_CLIENTS = {
    "inspiration-cli": "Inspiration CLI",
    "inspiration-desktop": "Inspiration Desktop",
}
IDLE_WINDOW = timedelta(days=30)
PROFILE_PATH = "/api/v1/oauth/userinfo"
CLI_CLIENT = "inspiration-cli"
PRIVATE = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
RESOURCE_PATH = re.compile(r"/api/v1/projects/([\da-f-]{36})/mcp")


def origin(request):
    # Use the ingress Host, never arbitrary X-Forwarded-Host values.
    return str(request.base_url).rstrip("/")


def resource_url(request, project_id):
    path = f"/api/v1/projects/{project_id}/mcp" if project_id else "/api/v1/mcp"
    return origin(request) + path


class Authorization(BaseModel):
    client_id: str = Field(max_length=300)
    redirect_uri: str = Field(max_length=300)
    resource: str = Field(default="", max_length=600)
    response_type: str
    code_challenge: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")
    code_challenge_method: str
    state: str = Field(default="", max_length=1600)
    scope: str = SCOPE


def validate_request(request, data):
    resource = data.resource or resource_url(request, None)
    profile = resource == origin(request) + PROFILE_PATH
    account = profile or resource == resource_url(request, None)
    scopes = set(data.scope.split())
    allowed = {"profile"} if profile else {SCOPE, READ_SCOPE}
    if not scopes <= allowed | {"offline_access"} or not scopes & allowed:
        raise ValueError("Invalid scope")
    if (
        data.response_type != "code"
        or data.code_challenge_method != "S256"
        or (not account and data.scope != SCOPE)
    ):
        raise ValueError(render_labels(msg("agent.authorizationRequirements")))
    site = origin(request)
    path = data.resource.removeprefix(site)
    target = RESOURCE_PATH.fullmatch(path)
    if not account and (not target or not data.resource.startswith(site + "/")):
        raise ValueError(render_labels(msg("agent.resourceSiteMismatch")))
    project_id = None if account else uuid.UUID(target[1])
    if not profile and resource_url(request, project_id) != resource:
        raise ValueError(render_labels(msg("agent.invalidResourceUrl")))
    if data.client_id not in NATIVE_CLIENTS or (not profile and data.client_id != CLI_CLIENT):
        raise ValueError("Unsupported client")
    callback = urlsplit(data.redirect_uri)
    if (
        not re.fullmatch(r"http://127\.0\.0\.1:[1-9][0-9]{0,4}/callback", data.redirect_uri)
        or not callback.port
        or callback.port < 1024
        or not re.fullmatch(r"[A-Za-z0-9_-]{43,128}", data.state)
    ):
        raise ValueError(render_labels(msg("agent.invalidCliCallback")))
    return project_id


def oauth_error(message, code="invalid_request", status=400):
    return JSONResponse(
        {"error": code, "error_description": message}, status_code=status, headers=PRIVATE
    )


@router.get("/agent-oauth/authorize")
def authorize(request: Request):
    try:
        data = Authorization.model_validate(dict(request.query_params))
        project_id = validate_request(request, data)
    except ValueError:
        return oauth_error(render_labels(msg("agent.invalidAuthorizationParameters")))
    query = urlencode(data.model_dump())
    destination = f"/projects/{project_id}/agent-consent" if project_id else "/oauth/consent"
    return RedirectResponse(f"{destination}?{query}", 302, headers=PRIVATE)


class Decision(BaseModel):
    request: Authorization
    allow: bool
    project_ids: list[uuid.UUID] = Field(default_factory=list)
    read_only: bool = False


@router.post("/projects/{project_id}/agent/connection/cli/consent")
def consent(
    data: Decision, request: Request, ctx: ProjectContext = MEMBER, db: Session = DB
):
    auth = data.request
    try:
        if validate_request(request, auth) != ctx.project.id:
            raise ValueError
    except ValueError:
        return oauth_error(render_labels(msg("agent.authorizationProjectMismatch")))
    return finish_consent(db, request, ctx.user, data, ctx.project.id)


@router.get("/agent-oauth/client")
def client_details(client_id: str, user: User = AUTH_USER):
    if client_id not in NATIVE_CLIENTS:
        return oauth_error("Unsupported client", "invalid_client")
    return {"name": NATIVE_CLIENTS[client_id]}


def shared_projects(db, user, project_ids):
    rows = db.execute(
        select(Project.id, Project.name)
        .join(Membership, Membership.project_id == Project.id)
        .where(
            Membership.user_id == user.id,
            Project.deleted_at.is_(None),
            Project.id.in_(project_ids),
        )
        .order_by(Project.name, Project.id)
    )
    return [{"project_id": str(row.id), "name": row.name} for row in rows]


@router.post("/agent-oauth/consent")
def account_consent(data: Decision, request: Request, db: Session = DB, user: User = AUTH_USER):
    try:
        if validate_request(request, data.request) is not None:
            raise ValueError
    except ValueError:
        return oauth_error("Invalid account authorization request")
    if "profile" in data.request.scope.split() and data.project_ids:
        return oauth_error("An identity grant cannot include projects")
    if data.allow and data.project_ids:
        requested = set(data.project_ids)
        if len(shared_projects(db, user, requested)) != len(requested):
            raise Forbidden(msg("core.theItemDoesNotExistOrIsNotAccessible"))
    return finish_consent(db, request, user, data, None)


def finish_consent(db, request, user, data, project_id):
    auth = data.request
    result = {"iss": origin(request)}
    if auth.state:
        result["state"] = auth.state
    if data.allow:
        now = datetime.now(UTC)
        db.execute(
            delete(Grant).where(
                Grant.user_id == user.id,
                or_(
                    Grant.expires_at <= now,
                    (Grant.code_hash.is_not(None)) & (Grant.code_expires_at <= now),
                ),
            )
        )
        scope = auth.scope.split()
        if data.read_only and SCOPE in scope and project_id is None:
            scope = [READ_SCOPE if s == SCOPE else s for s in scope]
        code = secrets.token_urlsafe(32)
        resource = auth.resource or resource_url(request, project_id)
        db.add(
            Grant(
                project_id=project_id,
                project_ids=list(dict.fromkeys(map(str, data.project_ids)))
                if project_id is None
                else [],
                user_id=user.id,
                auth_version=user.auth_version,
                client_id=auth.client_id,
                redirect_uri=auth.redirect_uri,
                resource=resource,
                scope=" ".join(dict.fromkeys(scope)),
                challenge=auth.code_challenge,
                code_hash=token_hash(code),
                code_expires_at=now + timedelta(minutes=5),
                expires_at=now + IDLE_WINDOW,
            )
        )
        result["code"] = code
        result["resource"] = resource
        if data.project_ids and project_id is None:
            result["project"] = str(data.project_ids[0])
    else:
        result["error"] = "access_denied"
    separator = "&" if "?" in auth.redirect_uri else "?"
    return JSONResponse(
        {"redirect": auth.redirect_uri + separator + urlencode(result)}, headers=PRIVATE
    )


def member(db, row):
    user = db.get(User, row.user_id)
    validate_user_session(user, {"ver": row.auth_version})
    return get_project_context(row.project_id, user, db) if row.project_id else user


@router.post("/agent-oauth/token")
def issue_token(
    request: Request,
    grant_type: FormValue,
    client_id: FormValue,
    resource: FormValue = "",
    code: FormValue = "",
    redirect_uri: FormValue = "",
    code_verifier: FormValue = "",
    refresh_token: FormValue = "",
    scope: FormValue = "",
    db: Session = DB,
):
    now = datetime.now(UTC)
    if client_id not in NATIVE_CLIENTS:
        return oauth_error("Unsupported client", "invalid_client")
    if grant_type == "authorization_code" and code:
        query = Grant.code_hash == token_hash(code)
    elif grant_type == "refresh_token" and refresh_token:
        query = Grant.refresh_hash == token_hash(refresh_token)
    else:
        return oauth_error(render_labels(msg("agent.unsupportedGrant")), "unsupported_grant_type")
    grant = db.scalar(select(Grant).where(query).with_for_update())
    if grant is None and grant_type == "refresh_token":
        used = db.get(UsedRefreshToken, token_hash(refresh_token))
        if used:
            db.execute(delete(Grant).where(Grant.id == used.grant_id, Grant.client_id == client_id))
    if (
        not grant
        or grant.client_id != client_id
        or (client_id != CLI_CLIENT and grant.resource != origin(request) + PROFILE_PATH)
        or (grant_type == "authorization_code" and grant.project_id and not resource)
        or (resource and grant.resource != resource)
        or grant.resource
        not in (
            {resource_url(request, None), origin(request) + PROFILE_PATH}
            if grant.project_id is None
            else {resource_url(request, grant.project_id)}
        )
        or grant.expires_at <= now
    ):
        return oauth_error(render_labels(msg("agent.authorizationExpired")), "invalid_grant")
    if scope and set(scope.split()) != set(grant.scope.split()):
        return oauth_error(render_labels(msg("agent.scopeMismatch")), "invalid_scope")
    if grant_type == "authorization_code":
        if not re.fullmatch(r"[A-Za-z0-9._~-]{43,128}", code_verifier):
            return oauth_error(render_labels(msg("agent.pkceFailed")), "invalid_grant")
        proof = (
            base64.urlsafe_b64encode(hashlib.sha256(code_verifier.encode()).digest())
            .decode()
            .rstrip("=")
        )
        if (
            grant.redirect_uri != redirect_uri
            or grant.code_expires_at <= now
            or not secrets.compare_digest(grant.challenge, proof)
        ):
            return oauth_error(render_labels(msg("agent.codeOrPkceFailed")), "invalid_grant")
    try:
        member(db, grant)
    except AppError:
        return oauth_error(render_labels(msg("agent.projectGrantInvalid")), "invalid_grant")
    access = "insp_oauth_" + secrets.token_urlsafe(32)
    # Older CLI binaries do not persist refresh tokens for their project-specific logins.
    native = client_id == CLI_CLIENT and grant.project_id is not None
    if not native:
        grant.expires_at = now + IDLE_WINDOW
    if grant_type == "refresh_token":
        db.add(UsedRefreshToken(digest=grant.refresh_hash, grant_id=grant.id))
    refresh = None if native else secrets.token_urlsafe(42)
    grant.code_hash = None
    grant.access_hash = token_hash(access)
    grant.refresh_hash = token_hash(refresh) if refresh else None
    grant.access_expires_at = (
        grant.expires_at if native else min(now + timedelta(hours=1), grant.expires_at)
    )
    return JSONResponse(
        {
            "access_token": access,
            **({"refresh_token": refresh} if refresh else {}),
            "token_type": "Bearer",
            "scope": grant.scope,
            "expires_in": int((grant.access_expires_at - now).total_seconds()),
        },
        headers=PRIVATE,
    )


def get_access_grant(db, project_id, digest, resource, record=False):
    now = datetime.now(UTC)
    query = select(Grant).where(
        Grant.client_id.in_(NATIVE_CLIENTS) if resource.endswith(PROFILE_PATH) else Grant.client_id == CLI_CLIENT,
        Grant.project_id == project_id,
        Grant.access_hash == digest,
        Grant.resource == resource,
        Grant.access_expires_at > now,
        Grant.expires_at > now,
    )
    grant = db.scalar(query.with_for_update() if record else query)
    if not grant:
        raise Unauthorized(msg("agent.projectGrantRevoked"))
    if record:
        grant.last_used_at = now
    return grant


def authenticate(db, project_id, digest, resource, record=False):
    return member(db, get_access_grant(db, project_id, digest, resource, record))


@router.get("/projects/{project_id}/agent/connection/cli")
def status(response: Response, ctx: ProjectContext = MEMBER, db: Session = DB):
    response.headers.update(PRIVATE)
    grant = db.scalar(
        select(Grant)
        .where(
            Grant.project_id == ctx.project.id,
            Grant.user_id == ctx.user.id,
            Grant.client_id == CLI_CLIENT,
            Grant.auth_version == ctx.user.auth_version,
            Grant.expires_at > datetime.now(UTC),
            Grant.access_hash.is_not(None),
        )
        .order_by(Grant.last_used_at.desc().nullslast(), Grant.expires_at.desc())
        .limit(1)
    )
    return {
        "active": bool(grant),
        "expires_at": grant.expires_at if grant else None,
        "last_used_at": grant.last_used_at if grant else None,
    }


@router.delete("/projects/{project_id}/agent/connection/cli", status_code=204)
def revoke(ctx: ProjectContext = MEMBER, db: Session = DB):
    db.execute(
        delete(Grant).where(
            Grant.project_id == ctx.project.id, Grant.user_id == ctx.user.id, Grant.client_id == CLI_CLIENT
        )
    )


@router.get("/oauth/userinfo")
def userinfo(request: Request, db: Session = DB):
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer" or not token:
        raise Unauthorized("A profile grant is required")
    grant = get_access_grant(
        db, None, token_hash(token), origin(request) + PROFILE_PATH, record=True
    )
    if "profile" not in grant.scope.split():
        raise Unauthorized("A profile grant is required")
    user = member(db, grant)
    return JSONResponse({"sub": str(user.id), "name": user.display_name}, headers=PRIVATE)


@router.get("/agent-oauth/connections")
def account_connections(response: Response, user: User = AUTH_USER, db: Session = DB):
    response.headers.update(PRIVATE)
    rows = db.scalars(
        select(Grant)
        .where(
            Grant.user_id == user.id,
            Grant.client_id.in_(NATIVE_CLIENTS),
            Grant.access_hash.is_not(None),
            Grant.auth_version == user.auth_version,
            Grant.expires_at > datetime.now(UTC),
        )
        .order_by(Grant.expires_at.desc())
    )
    return [
        {
            "id": row.id,
            "client": NATIVE_CLIENTS[row.client_id],
            "callback": row.redirect_uri,
            "projects": [str(row.project_id)] if row.project_id else row.project_ids,
            "scope": row.scope,
            "last_used_at": row.last_used_at,
        }
        for row in rows
    ]


@router.delete("/agent-oauth/connections/{grant_id}", status_code=204)
def revoke_connection(grant_id: uuid.UUID, user: User = AUTH_USER, db: Session = DB):
    db.execute(
        delete(Grant).where(
            Grant.id == grant_id, Grant.user_id == user.id, Grant.client_id.in_(NATIVE_CLIENTS)
        )
    )


@router.post("/agent-oauth/revoke")
def revoke_token(token: FormValue, client_id: FormValue, db: Session = DB):
    digest = token_hash(token)
    db.execute(
        delete(Grant).where(
            Grant.client_id == client_id,
            or_(Grant.refresh_hash == digest, Grant.access_hash == digest),
        )
    )
    return Response(status_code=200, headers=PRIVATE)


@router.post("/agent-oauth/cli/logout", status_code=204)
def cli_logout(request: Request, db: Session = DB):
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer" or not token:
        raise Unauthorized(msg("agent.cliGrantRequired"))
    db.execute(
        delete(Grant).where(Grant.client_id == CLI_CLIENT, Grant.access_hash == token_hash(token))
    )
    return Response(status_code=204, headers=PRIVATE)
