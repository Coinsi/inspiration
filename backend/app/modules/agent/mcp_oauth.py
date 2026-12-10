"""Project-scoped PKCE authorization for ChatGPT and the native Inspiration CLI."""

import base64
import hashlib
import re
import secrets
import time
import uuid
from datetime import UTC, datetime, timedelta
from functools import lru_cache
from typing import Annotated, Literal
from urllib.parse import urlencode, urlsplit

import httpx
from fastapi import APIRouter, Depends, Form, Request, Response
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import BaseModel, Field
from sqlalchemy import delete, or_, select
from sqlalchemy.orm import Session

from app.core.auth_controls import token_hash, validate_user_session
from app.core.database import get_db
from app.core.deps import ProjectContext, get_project_context
from app.core.errors import AppError, Unauthorized
from app.core.localization import msg, render_labels
from app.models.agent import AgentOAuthGrant as Grant
from app.models.identity import User

router = APIRouter(tags=["MCP authorization"])
discovery = APIRouter(include_in_schema=False)
DB = Depends(get_db, scope="function")
MEMBER = Depends(get_project_context)
FormValue = Annotated[str, Form(max_length=1600)]
SCOPE = "project:creative"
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
    return f"{origin(request)}/api/v1/projects/{project_id}/mcp"


def metapath(project_id):
    return f"/.well-known/oauth-protected-resource/api/v1/projects/{project_id}/mcp"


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


@discovery.get("/.well-known/oauth-authorization-server")
def issuer_metadata(request: Request):
    site = origin(request)
    return {
        "issuer": site,
        "authorization_endpoint": site + "/api/v1/agent-oauth/authorize",
        "token_endpoint": site + "/api/v1/agent-oauth/token",
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "token_endpoint_auth_methods_supported": ["none"],
        "code_challenge_methods_supported": ["S256"],
        "client_id_metadata_document_supported": True,
        "authorization_response_iss_parameter_supported": True,
        "scopes_supported": [SCOPE],
    }


class Authorization(BaseModel):
    client_id: str = Field(max_length=300)
    redirect_uri: str = Field(max_length=300)
    resource: str = Field(max_length=600)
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


def validate_request(request, data):
    if data.response_type != "code" or data.code_challenge_method != "S256" or data.scope != SCOPE:
        raise ValueError(render_labels(msg("agent.authorizationRequirements")))
    site = origin(request)
    path = data.resource.removeprefix(site)
    target = RESOURCE_PATH.fullmatch(path)
    if not target or not data.resource.startswith(site + "/"):
        raise ValueError(render_labels(msg("agent.resourceSiteMismatch")))
    project_id = uuid.UUID(target[1])
    if resource_url(request, project_id) != data.resource:
        raise ValueError(render_labels(msg("agent.invalidResourceUrl")))
    if data.client_id == CLI_CLIENT:
        callback = urlsplit(data.redirect_uri)
        if (
            not re.fullmatch(r"http://127\.0\.0\.1:[1-9][0-9]{0,4}/callback", data.redirect_uri)
            or not callback.port
            or callback.port < 1024
            or not re.fullmatch(r"[A-Za-z0-9_-]{43,128}", data.state)
        ):
            raise ValueError(render_labels(msg("agent.invalidCliCallback")))
    else:
        validate_chatgpt_client(data)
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
    except httpx.HTTPError:
        return oauth_error(render_labels(msg("agent.metadataUnavailable")), "temporarily_unavailable", 503)
    query = urlencode(data.model_dump())
    return RedirectResponse(f"/projects/{project_id}/agent-consent?{query}", 302, headers=PRIVATE)


class Decision(BaseModel):
    request: Authorization
    allow: bool


@router.post("/projects/{project_id}/agent/connection/{client}/consent")
def consent(
    client: Client, data: Decision, request: Request, ctx: ProjectContext = MEMBER, db: Session = DB
):
    auth = data.request
    try:
        if (auth.client_id == CLI_CLIENT) != (client == "cli") or validate_request(
            request, auth
        ) != ctx.project.id:
            raise ValueError
    except ValueError:
        return oauth_error(render_labels(msg("agent.authorizationProjectMismatch")))
    except httpx.HTTPError:
        return oauth_error(render_labels(msg("agent.clientVerificationUnavailable")), "temporarily_unavailable", 503)
    result = {"iss": origin(request)}
    if auth.state:
        result["state"] = auth.state
    if data.allow:
        now = datetime.now(UTC)
        db.execute(
            delete(Grant).where(
                Grant.project_id == ctx.project.id,
                Grant.user_id == ctx.user.id,
                or_(
                    Grant.expires_at <= now,
                    (Grant.code_hash.is_not(None)) & (Grant.code_expires_at <= now),
                ),
            )
        )
        code = secrets.token_urlsafe(32)
        db.add(
            Grant(
                project_id=ctx.project.id,
                user_id=ctx.user.id,
                auth_version=ctx.user.auth_version,
                client_id=auth.client_id,
                redirect_uri=auth.redirect_uri,
                resource=auth.resource,
                challenge=auth.code_challenge,
                code_hash=token_hash(code),
                code_expires_at=now + timedelta(minutes=5),
                expires_at=now + timedelta(days=30),
            )
        )
        result["code"] = code
        if client == "cli":
            result["resource"] = auth.resource
    else:
        result["error"] = "access_denied"
    return JSONResponse({"redirect": auth.redirect_uri + "?" + urlencode(result)}, headers=PRIVATE)


def member(db, row):
    user = db.get(User, row.user_id)
    validate_user_session(user, {"ver": row.auth_version})
    return get_project_context(row.project_id, user, db)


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
    if (
        not grant
        or grant.client_id != client_id
        or (grant_type == "authorization_code" and not resource)
        or (resource and grant.resource != resource)
        or resource_url(request, grant.project_id) != grant.resource
        or grant.expires_at <= now
    ):
        return oauth_error(render_labels(msg("agent.authorizationExpired")), "invalid_grant")
    if scope and scope != SCOPE:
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
    # The CLI stores one revocable project grant per device. Parallel commands only read it.
    native = client_id == CLI_CLIENT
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
            "scope": SCOPE,
            "expires_in": int((grant.access_expires_at - now).total_seconds()),
        },
        headers=PRIVATE,
    )


def authenticate(db, project_id, digest, resource, record=False):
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
    ctx = member(db, grant)
    if record:
        grant.last_used_at = now
    return ctx


def client_grants(client: Client):
    return Grant.client_id == CLI_CLIENT if client == "cli" else Grant.client_id != CLI_CLIENT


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


@router.post("/agent-oauth/cli/logout", status_code=204)
def cli_logout(request: Request, db: Session = DB):
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer" or not token:
        raise Unauthorized(msg("agent.cliGrantRequired"))
    db.execute(
        delete(Grant).where(Grant.client_id == CLI_CLIENT, Grant.access_hash == token_hash(token))
    )
    return Response(status_code=204, headers=PRIVATE)
