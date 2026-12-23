"""Fixed, server-side provider definitions. Sign-in never implies file access."""

import json
import logging
import time
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Literal
from urllib.parse import urlencode, urlsplit

import httpx
from cryptography.fernet import Fernet, InvalidToken
from sqlalchemy import select
from sqlalchemy.orm import undefer

from app.core.config import settings
from app.core.errors import CapabilityUnsupported, Conflict
from app.core.localization import msg
from app.models.cloud_drive import DriveIntegration
from app.modules.identity.google import pkce_challenge

Provider = Literal["baidu", "feishu", "google"]
CALLBACK = "/api/v1/cloud/oauth"
BROWSER_TTL = 600
MAX_MEDIA = 256 * 1024**2
MAX_DOCUMENT = 2 * 1024**2


@dataclass(frozen=True)
class Service:
    authorize: str
    token: str
    scope: str
    pkce: bool = True


SERVICES = {
    "baidu": Service(
        "https://openapi.baidu.com/oauth/2.0/authorize",
        "https://openapi.baidu.com/oauth/2.0/token",
        "basic,netdisk",
        pkce=False,
    ),
    "feishu": Service(
        "https://accounts.feishu.cn/open-apis/authen/v1/authorize",
        "https://accounts.feishu.cn/oauth/v3/token",
        "drive:drive:readonly docx:document:readonly offline_access",
    ),
    "google": Service(
        "https://accounts.google.com/o/oauth2/v2/auth",
        "https://oauth2.googleapis.com/token",
        "https://www.googleapis.com/auth/drive.readonly",
    ),
}


FEISHU_MCP = "https://mcp.feishu.cn/mcp"
FEISHU_DOCS = Service(
    "https://accounts.feishu.cn/oauth/v2/mcp/authorize",
    "https://accounts.feishu.cn/oauth/v3/token",
    "mcp-tool:docs:search-doc mcp-tool:docs:fetch-doc offline_access",
)


@dataclass(frozen=True)
class Client:
    provider: str
    client_id: str
    client_secret: str = field(repr=False)
    callback: str
    transport: Literal["api", "mcp"] = "api"

    @property
    def service(self):
        return FEISHU_DOCS if self.transport == "mcp" else SERVICES[self.provider]

    def authorization(self, state, verifier):
        params = {
            "client_id": self.client_id,
            "response_type": "code",
            "scope": self.service.scope,
            "redirect_uri": self.callback,
            "state": state,
        }
        if self.service.pkce:
            params.update(code_challenge=pkce_challenge(verifier), code_challenge_method="S256")
        if self.transport == "mcp":
            params["resource"] = FEISHU_MCP
        if self.provider == "google":
            params.update(access_type="offline", prompt="consent")
        return self.service.authorize + "?" + urlencode(params)


def cipher():
    # Unlike dev model credentials, personal grants must never use a plaintext fallback.
    if not settings.credentials_fernet_key:
        return None
    try:
        return Fernet(settings.credentials_fernet_key.encode())
    except (TypeError, ValueError):
        return None


def public_origin():
    # Only operator-provided origins. Never derive a redirect URI from a request header.
    public = settings.cloud_drive_origin.strip().rstrip("/")
    try:
        target = urlsplit(public)
        if (
            not target.hostname
            or target.scheme != "https"
            or target.username
            or target.password
            or target.path
            or target.query
            or target.fragment
            or target.port not in (443, None)
            or "@" in public
            or "\\" in public
            or any(ord(c) < 33 for c in public)
        ):
            return None
    except ValueError:
        return None
    return public


def callback_for(provider):
    origin = public_origin()
    return f"{origin}{CALLBACK}/{provider}/callback" if origin else None


def overrides(db):
    if db is None:
        return {}
    return {r.provider: r for r in db.scalars(
        select(DriveIntegration).options(undefer(DriveIntegration.secret))
        .execution_options(populate_existing=True)
    )}


def secret_for(provider, row):
    if row is None:
        return getattr(settings, f"cloud_{provider}_client_secret").strip()
    if not row.secret or not (box := cipher()):
        return ""
    try:
        value = json.loads(box.decrypt(row.secret))
        if value[:3] == ["drive-client", provider, row.client_id]:
            return value[3]
    except (InvalidToken, ValueError, TypeError, IndexError):
        pass
    return ""


def configured(provider, db=None, *, rows=None):
    if provider not in SERVICES:
        return None
    row = (rows if rows is not None else overrides(db)).get(provider)
    enabled = row.enabled if row else getattr(settings, f"cloud_{provider}_enabled")
    if not enabled or not (callback := callback_for(provider)) or not cipher():
        return None
    identity = row.client_id if row else getattr(settings, f"cloud_{provider}_client_id").strip()
    transport = row.transport if row else "api"
    secret = secret_for(provider, row)
    if not identity or not (
        (transport == "api" and secret) or (transport == "mcp" and provider == "feishu")
    ):
        return None
    return Client(provider, identity, secret, callback, transport)


def client_for(provider, db=None):
    client = configured(provider, db)
    if not client:
        raise CapabilityUnsupported(msg("drive.disabled"))
    return client


class Reconnect(Conflict):
    def __init__(self):
        super().__init__(msg("drive.reconnect"))


# Some providers require an access token in query parameters. Neither debug logs
# nor exception details may contain those URLs, download tickets or search terms.
_in_drive_request = ContextVar("in_drive_request", default=False)
for _name in ("httpx", "httpcore.http11", "httpcore.http2", "httpcore.connection"):
    logging.getLogger(_name).addFilter(lambda record: not _in_drive_request.get())


@contextmanager
def request(method, endpoint, **kwargs):
    guard = _in_drive_request.set(True)
    headers = {"Accept-Encoding": "identity", **kwargs.pop("headers", {})}
    try:
        with httpx.Client(trust_env=False, timeout=12, follow_redirects=False) as client:
            with client.stream(method, endpoint, headers=headers, **kwargs) as response:
                yield response
    except (httpx.HTTPError, httpx.InvalidURL, ValueError, TypeError, KeyError, OSError):
        raise CapabilityUnsupported(msg("drive.unavailable")) from None
    finally:
        _in_drive_request.reset(guard)


def chunks(response, limit, deadline, *, accepted=(200,)):
    if response.status_code == 401:
        raise Reconnect()
    if (
        response.status_code not in accepted
        or response.headers.get("content-encoding", "identity").lower() != "identity"
    ):
        raise CapabilityUnsupported(msg("drive.unavailable"))
    if int(response.headers.get("content-length", 0)) > limit:
        raise CapabilityUnsupported(msg("drive.tooLarge"))
    size = 0
    for block in response.iter_raw(128 * 1024):
        if time.monotonic() > deadline:
            raise CapabilityUnsupported(msg("drive.timeout"))
        size += len(block)
        if size > limit:
            raise CapabilityUnsupported(msg("drive.tooLarge"))
        yield block


def api(method, url, **kwargs):
    with request(method, url, **kwargs) as response:
        # A missing file permission or malformed query must not revoke the whole account.
        payload = json.loads(
            b"".join(
                chunks(
                    response,
                    4 * 1024**2,
                    time.monotonic() + 15,
                    accepted=(200, 400, 403),
                )
            )
        )
        if not isinstance(payload, dict):
            raise ValueError
        if (
            payload.get("errno") in {-6, 110, 111}
            or payload.get("code")
            in {
                99991663,
                99991668,
                99991677,
            }
            or payload.get("error") in ("invalid_grant", "expired_token", "invalid_token")
        ):
            raise Reconnect()
        if (
            response.status_code != 200
            or payload.get("errno")
            or payload.get("code")
            or payload.get("error")
        ):
            raise CapabilityUnsupported(msg("drive.unavailable"))
        return payload


def exchange(client, *, code=None, verifier=None, refresh=None):
    fields = {"client_id": client.client_id}
    if client.transport == "mcp":
        fields["resource"] = FEISHU_MCP
    else:
        fields["client_secret"] = client.client_secret
    if refresh:
        fields.update(grant_type="refresh_token", refresh_token=refresh)
    else:
        fields.update(grant_type="authorization_code", code=code, redirect_uri=client.callback)
        if client.service.pkce:
            fields["code_verifier"] = verifier
    value = api("POST", client.service.token, data=fields)
    access, renewal = value.get("access_token"), value.get("refresh_token") or refresh
    if not isinstance(access, str) or not access or not isinstance(renewal, str) or not renewal:
        raise Reconnect()
    try:
        ttl = int(value["expires_in"])
    except (KeyError, ValueError, TypeError, OverflowError):
        raise Reconnect() from None
    if not 60 < ttl <= 366 * 86400:
        raise Reconnect()
    if (
        client.provider == "google"
        and value.get("scope")
        and client.service.scope not in value["scope"].split()
    ):
        raise Reconnect()
    return {"access": access, "refresh": renewal}, ttl
