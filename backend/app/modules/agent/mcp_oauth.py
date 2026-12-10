"""OAuth authorization code + PKCE for native clients and remote MCP connections."""

import base64
import hashlib
import re
import secrets
import time
import uuid
from datetime import UTC, datetime, timedelta
from functools import lru_cache
from typing import Annotated, Literal
from urllib.parse import parse_qsl, urlencode, urlsplit

import httpx
from fastapi import APIRouter, Depends, Form, Request, Response
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import BaseModel, Field
from sqlalchemy import delete, or_, select
from sqlalchemy.orm import Session

from app.core.auth_controls import limit_auth, token_hash, validate_user_session
from app.core.database import get_db
from app.core.deps import ProjectContext, get_current_user, get_project_context
from app.core.errors import AppError, Forbidden, Unauthorized
from app.core.localization import msg, render_labels
from app.models.agent import AgentOAuthGrant as Grant
from app.models.agent import OAuthClient, UsedRefreshToken
from app.models.identity import Membership, Project, User

router = APIRouter(tags=["MCP authorization"])
discovery = APIRouter(include_in_schema=False)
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
Client = Literal["chatgpt", "cli"]
PRIVATE = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
CLIENT = re.compile(
    r"https://chatgpt\.com/oauth/(?:(?P<callback>[A-Za-z0-9_-]{1,128})/)?client\.json"
)
RESOURCE_PATH = re.compile(r"/api/v1/projects/([\da-f-]{36})/mcp")


def origin(request):
    # Use the ingress Host, never arbitrary X-Forwarded-Host values.
    return str(request.base_url).rstrip("/")


def resource_url(request, project_id):
    path = f"/api/v1/projects/{project_id}/mcp" if project_id else "/api/v1/mcp"
    return origin(request) + path


def metapath(project_id):
    path = f"/api/v1/projects/{project_id}/mcp" if project_id else "/api/v1/mcp"
    return "/.well-known/oauth-protected-resource" + path


def challenge(request, project_id):
    metadata = origin(request) + metapath(project_id)
    return Response(
        status_code=401,
        headers={
            **PRIVATE,
            "WWW-Authenticate": f'Bearer resource_metadata="{metadata}", scope="{SCOPE}"',
        },
    )


@discovery.get("/.well-known/oauth-protected-resource/api/v1/projects/{project_id}/mcp")
def resource_metadata(project_id: uuid.UUID, request: Request):
    return {
        "resource": resource_url(request, project_id),
        "authorization_servers": [origin(request)],
        "scopes_supported": [SCOPE],
        "bearer_methods_supported": ["header"],
    }


@discovery.get("/.well-known/oauth-protected-resource/api/v1/mcp")
def account_metadata(request: Request):
    return {
        "resource": resource_url(request, None),
        "authorization_servers": [origin(request)],
        "scopes_supported": [READ_SCOPE, SCOPE, "offline_access"],
        "bearer_methods_supported": ["header"],
    }


@discovery.get("/.well-known/oauth-authorization-server")
def issuer_metadata(request: Request):
    site = origin(request)
    return {
        "issuer": site,
        "authorization_endpoint": site + "/api/v1/agent-oauth/authorize",
        "token_endpoint": site + "/api/v1/agent-oauth/token",
        "registration_endpoint": site + "/api/v1/agent-oauth/register",
        "revocation_endpoint": site + "/api/v1/agent-oauth/revoke",
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "token_endpoint_auth_methods_supported": ["none"],
        "code_challenge_methods_supported": ["S256"],
        "client_id_metadata_document_supported": True,
        "authorization_response_iss_parameter_supported": True,
        "scopes_supported": [READ_SCOPE, SCOPE, "profile", "offline_access"],
    }


class Authorization(BaseModel):
    client_id: str = Field(max_length=300)
    redirect_uri: str = Field(max_length=300)
    resource: str = Field(default="", max_length=600)
    response_type: str
    code_challenge: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")
    code_challenge_method: str
    state: str = Field(default="", max_length=1600)
    scope: str = SCOPE


@lru_cache(maxsize=32)
def client_metadata(url: str, hour: int):
    # The caller accepts only exact HTTPS documents on chatgpt.com before any network IO.
    response = httpx.get(url, timeout=5, follow_redirects=False)
    response.raise_for_status()
    return response.json()


def validate_chatgpt_client(data):
    match = CLIENT.fullmatch(data.client_id)
    if not match:
        raise ValueError(render_labels(msg("agent.chatgptMetadataRequired")))
    callback = match["callback"]
    redirect = (
        "https://chatgpt.com/connector/oauth/" + callback
        if callback
        else "https://chatgpt.com/connector_platform_oauth_redirect"
    )
    if data.redirect_uri != redirect:
        raise ValueError(render_labels(msg("agent.invalidChatgptCallback")))
    document = client_metadata(data.client_id, int(time.time() // 3600))
    methods = document.get(
        "token_endpoint_auth_methods_supported", [document.get("token_endpoint_auth_method")]
    )
    if (
        document.get("client_id") != data.client_id
        or redirect not in document.get("redirect_uris", [])
        or "none" not in methods
    ):
        raise ValueError(render_labels(msg("agent.undeclaredChatgptCallback")))


class Registration(BaseModel):
    client_name: str = Field(default="MCP client", min_length=1, max_length=100)
    redirect_uris: list[str] = Field(min_length=1, max_length=10)
    token_endpoint_auth_method: Literal["none"] = "none"


def callback_parts(uri):
    if len(uri) > 300 or not uri.isascii() or any(ord(c) < 33 for c in uri) or "\\" in uri:
        raise ValueError("Invalid callback")
    u = urlsplit(uri)
    if not u.hostname or u.username is not None or u.password is not None or "#" in uri:
        raise ValueError("Invalid callback")
    if u.scheme != "https" and not (
        u.scheme == "http" and u.hostname in {"localhost", "127.0.0.1", "::1"}
    ):
        raise ValueError("HTTPS or loopback required")
    if any(k in {"code", "state", "iss", "error", "resource"} for k, _ in parse_qsl(u.query)):
        raise ValueError("Reserved callback parameter")
    _ = u.port
    return u


@router.post("/agent-oauth/register", status_code=201)
def register_client(data: Registration, request: Request, db: Session = DB):
    limit_auth(db, request, "oauth_register")
    try:
        for uri in data.redirect_uris:
            callback_parts(uri)
    except ValueError:
        return oauth_error("Invalid redirect URI", "invalid_redirect_uri")
    row = OAuthClient(name=data.client_name, redirect_uris=data.redirect_uris)
    db.add(row)
    db.flush()
    return {
        **data.model_dump(),
        "client_id": str(row.id),
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
    }


def registered_client(db, value):
    try:
        return db.get(OAuthClient, uuid.UUID(value))
    except ValueError:
        return None


def redirect_matches(expected, received):
    if received == expected:
        return True
    # RFC 8252 permits an ephemeral port on a registered loopback IP redirect.
    first, second = callback_parts(expected), callback_parts(received)
    return (
        first.scheme == second.scheme == "http"
        and first.hostname in {"127.0.0.1", "::1"}
        and first.hostname == second.hostname
        and first.path == second.path
        and first.query == second.query
    )


def validate_request(request, data, db):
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
    if data.client_id in NATIVE_CLIENTS:
        if not account and data.client_id != CLI_CLIENT:
            raise ValueError("Unsupported legacy client")
        callback = urlsplit(data.redirect_uri)
        if (
            not re.fullmatch(r"http://127\.0\.0\.1:[1-9][0-9]{0,4}/callback", data.redirect_uri)
            or not callback.port
            or callback.port < 1024
            or not re.fullmatch(r"[A-Za-z0-9_-]{43,128}", data.state)
        ):
            raise ValueError(render_labels(msg("agent.invalidCliCallback")))
    elif CLIENT.fullmatch(data.client_id):
        validate_chatgpt_client(data)
    elif account:
        row = registered_client(db, data.client_id)
        if not row or not any(
            redirect_matches(uri, data.redirect_uri) for uri in row.redirect_uris
        ):
            raise ValueError("Unknown client or callback")
    else:
        raise ValueError("Unknown project client")
    return project_id


def oauth_error(message, code="invalid_request", status=400):
    return JSONResponse(
        {"error": code, "error_description": message}, status_code=status, headers=PRIVATE
    )


@router.get("/agent-oauth/authorize")
def authorize(request: Request, db: Session = DB):
    try:
        data = Authorization.model_validate(dict(request.query_params))
        project_id = validate_request(request, data, db)
    except ValueError:
        return oauth_error(render_labels(msg("agent.invalidAuthorizationParameters")))
    except httpx.HTTPError:
        return oauth_error(
            render_labels(msg("agent.metadataUnavailable")), "temporarily_unavailable", 503
        )
    query = urlencode(data.model_dump())
    destination = f"/projects/{project_id}/agent-consent" if project_id else "/oauth/consent"
    return RedirectResponse(f"{destination}?{query}", 302, headers=PRIVATE)


class Decision(BaseModel):
    request: Authorization
    allow: bool
    project_ids: list[uuid.UUID] = Field(default_factory=list)
    read_only: bool = False


@router.post("/projects/{project_id}/agent/connection/{client}/consent")
def consent(
    client: Client, data: Decision, request: Request, ctx: ProjectContext = MEMBER, db: Session = DB
):
    auth = data.request
    try:
        if (auth.client_id == CLI_CLIENT) != (client == "cli") or validate_request(
            request, auth, db
        ) != ctx.project.id:
            raise ValueError
    except ValueError:
        return oauth_error(render_labels(msg("agent.authorizationProjectMismatch")))
    except httpx.HTTPError:
        return oauth_error(
            render_labels(msg("agent.clientVerificationUnavailable")),
            "temporarily_unavailable",
            503,
        )
    return finish_consent(db, request, ctx.user, data, ctx.project.id)


def display_client(db, client_id):
    if client_id in NATIVE_CLIENTS:
        return NATIVE_CLIENTS[client_id]
    if CLIENT.fullmatch(client_id):
        return "ChatGPT"
    row = registered_client(db, client_id)
    return row.name if row else client_id


@router.get("/agent-oauth/client")
def client_details(client_id: str, db: Session = DB, user: User = AUTH_USER):
    return {"name": display_client(db, client_id)}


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
        if validate_request(request, data.request, db) is not None:
            raise ValueError
    except ValueError:
        return oauth_error("Invalid account authorization request")
    except httpx.HTTPError:
        return oauth_error("Client verification unavailable", "temporarily_unavailable", 503)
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
        if auth.client_id in NATIVE_CLIENTS:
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


def client_grants(client: Client):
    return (
        Grant.client_id == CLI_CLIENT
        if client == "cli"
        else Grant.client_id.like("https://chatgpt.com/oauth/%")
    )


@router.get("/projects/{project_id}/agent/connection/{client}")
def status(client: Client, response: Response, ctx: ProjectContext = MEMBER, db: Session = DB):
    response.headers.update(PRIVATE)
    grant = db.scalar(
        select(Grant)
        .where(
            Grant.project_id == ctx.project.id,
            Grant.user_id == ctx.user.id,
            client_grants(client),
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


@router.delete("/projects/{project_id}/agent/connection/{client}", status_code=204)
def revoke(client: Client, ctx: ProjectContext = MEMBER, db: Session = DB):
    db.execute(
        delete(Grant).where(
            Grant.project_id == ctx.project.id, Grant.user_id == ctx.user.id, client_grants(client)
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
            Grant.project_id.is_(None),
            Grant.access_hash.is_not(None),
            Grant.auth_version == user.auth_version,
            Grant.expires_at > datetime.now(UTC),
        )
        .order_by(Grant.expires_at.desc())
    )
    return [
        {
            "id": row.id,
            "client": display_client(db, row.client_id),
            "callback": row.redirect_uri,
            "projects": row.project_ids,
            "scope": row.scope,
            "last_used_at": row.last_used_at,
        }
        for row in rows
    ]


@router.delete("/agent-oauth/connections/{grant_id}", status_code=204)
def revoke_connection(grant_id: uuid.UUID, user: User = AUTH_USER, db: Session = DB):
    db.execute(
        delete(Grant).where(
            Grant.id == grant_id, Grant.user_id == user.id, Grant.project_id.is_(None)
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
