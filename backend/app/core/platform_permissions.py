"""Platform permissions never imply project membership or access to private media."""

from fastapi import Depends

from app.core.deps import get_current_user
from app.core.errors import Forbidden
from app.core.localization import msg
from app.models.identity import User


def role(user):
    if not user.is_platform_admin:
        return "user"
    return user.platform_role or "super"  # pre-migration administrators keep access


CURRENT_USER = Depends(get_current_user)


def platform_admin(user: User = CURRENT_USER):
    if role(user) not in {"super", "admin"}:
        raise Forbidden(msg('core.onlyPlatformAdministratorsCanAccessTheAdministrationConsole'))
    return user


PLATFORM_ADMIN = Depends(platform_admin)


def super_admin(user: User = PLATFORM_ADMIN):
    if role(user) != "super":
        raise Forbidden(msg('core.onlySuperAdministratorsCanChangeAccountPermissionsAndQuotas'))
    return user
