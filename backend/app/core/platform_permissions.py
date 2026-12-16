"""Platform permissions never imply project membership or access to private media."""

from fastapi import Depends
from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.deps import get_current_user
from app.core.errors import Forbidden
from app.core.localization import msg
from app.models.identity import User


class ConsolePrivacyMiddleware:
    """Handle streamed content and errors as well as JSON, across all admin routers."""

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send):
        if scope["type"] != "http" or not scope["path"].startswith(
            ("/api/v1/admin/", "/api/v1/announcements", "/api/v1/creative")
        ):
            return await self.app(scope, receive, send)

        async def private(message: Message):
            if message["type"] == "http.response.start":
                MutableHeaders(scope=message)["Cache-Control"] = "private, no-store"
            await send(message)

        await self.app(scope, receive, private)


def role(user):
    if not user.is_platform_admin:
        return "user"
    return user.platform_role or "super"  # pre-migration administrators keep access


CURRENT_USER = Depends(get_current_user)


def platform_admin(user: User = CURRENT_USER):
    if role(user) not in {"super", "admin"}:
        raise Forbidden(msg("core.onlyPlatformAdministratorsCanAccessTheAdministrationConsole"))
    return user


def console_member(user: User = CURRENT_USER):
    if role(user) not in {"super", "admin", "support", "editor", "finance"}:
        raise Forbidden(msg("core.onlyPlatformAdministratorsCanAccessTheAdministrationConsole"))
    return user


CONSOLE_MEMBER = Depends(console_member)


def operations_member(user: User = CONSOLE_MEMBER):
    if role(user) == "editor":
        raise Forbidden(msg("core.onlyPlatformAdministratorsCanAccessTheAdministrationConsole"))
    return user


def content_editor(user: User = CONSOLE_MEMBER):
    if role(user) not in {"super", "admin", "editor"}:
        raise Forbidden(msg("core.onlyPlatformAdministratorsCanAccessTheAdministrationConsole"))
    return user


def can_view_finance(user: User):
    return role(user) in {"super", "finance"}


def financial_reader(user: User = CONSOLE_MEMBER):
    if not can_view_finance(user):
        raise Forbidden(msg("core.onlyPlatformAdministratorsCanAccessTheAdministrationConsole"))
    return user


PLATFORM_ADMIN = Depends(platform_admin)


def super_admin(user: User = PLATFORM_ADMIN):
    if role(user) != "super":
        raise Forbidden(msg("core.onlySuperAdministratorsCanChangeAccountPermissionsAndQuotas"))
    return user
