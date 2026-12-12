"""FastAPI 依赖:当前用户、项目上下文、权限校验。"""
import uuid
from dataclasses import dataclass

from fastapi import Depends, Path
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import and_, select
from sqlalchemy.orm import Session

from app.core.auth_controls import revoked_token, validate_user_session
from app.core.database import get_db
from app.core.errors import Forbidden, Unauthorized
from app.core.localization import msg
from app.core.permissions import require
from app.core.security import decode_access_token
from app.models.enums import Role
from app.models.identity import Membership, Project, User

_bearer = HTTPBearer(auto_error=False)


def verified_identity(cred: HTTPAuthorizationCredentials | None):
    """Verify expiry and signature before using a subject or a revocation key."""
    if cred is None:
        raise Unauthorized(msg('core.authenticationTokenMissing'))
    try:
        payload = decode_access_token(cred.credentials)
        user_id = uuid.UUID(payload["sub"])
    except Exception as exc:  # noqa: BLE001
        raise Unauthorized(msg('core.tokenIsInvalidOrHasExpired')) from exc
    return user_id, payload


def get_current_user(
    cred: HTTPAuthorizationCredentials | None = Depends(_bearer),
    db: Session = Depends(get_db, scope="function"),
) -> User:
    user_id, payload = verified_identity(cred)
    row = db.execute(
        select(User, revoked_token(cred.credentials)).where(User.id == user_id)
        .execution_options(populate_existing=True)
    ).one_or_none()
    user, revoked = row if row else (None, False)
    if revoked:
        raise Unauthorized(msg('core.loginFailedPleaseTryAgain'))
    validate_user_session(user, payload)
    return user


@dataclass
class ProjectContext:
    project: Project
    membership: Membership
    user: User

    @property
    def role(self) -> Role:
        # DB 以字符串存枚举值,读回为 str,统一强制转回 Role
        r = self.membership.role
        return r if isinstance(r, Role) else Role(r)


def current_project_context(db, project_id, user_id):
    """Read live permissions together, including when a worker reuses a session."""
    row = db.execute(
        select(Project, Membership, User)
        .select_from(Membership)
        .join(Project, Project.id == Membership.project_id)
        .join(User, User.id == Membership.user_id)
        .where(
            Membership.project_id == project_id,
            Membership.user_id == user_id,
            Project.deleted_at.is_(None),
            User.is_active.is_(True),
        )
        .execution_options(populate_existing=True)
    ).one_or_none()
    return ProjectContext(*row) if row else None


def get_project_context(
    project_id: uuid.UUID = Path(..., alias="project_id"),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db, scope="function"),
) -> ProjectContext:
    row = db.execute(
        select(Project, Membership)
        .outerjoin(
            Membership,
            and_(Membership.project_id == Project.id, Membership.user_id == user.id),
        )
        .where(Project.id == project_id, Project.deleted_at.is_(None))
        .execution_options(populate_existing=True)
    ).one_or_none()
    if not row:
        raise Forbidden(msg('core.theItemDoesNotExistOrIsNotAccessible'))
    project, membership = row
    if membership is None:
        raise Forbidden(msg('core.youAreNotAMemberOfThisProject'))
    return ProjectContext(project=project, membership=membership, user=user)


def require_action(action: str):
    """依赖工厂:要求当前用户在项目内具备某动作权限。"""

    def _checker(ctx: ProjectContext = Depends(get_project_context)) -> ProjectContext:
        require(ctx.role, action)
        return ctx

    return _checker
