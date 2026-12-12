import hashlib
from datetime import UTC, datetime, timedelta

from fastapi import Request
from jwt.utils import base64url_decode, base64url_encode
from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.core.errors import AppError
from app.core.localization import msg
from app.models.auth import AuthAttempt, RevokedToken


class TooManyAttempts(AppError):
    code, http_status = "TOO_MANY_ATTEMPTS", 429


def token_hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


def revocation_key(token):
    """Call after JWT verification; base64url aliases must identify the same token."""
    return hashlib.sha256(base64url_decode(token.rsplit(".", 1)[1])).hexdigest()


def revoked_token(token):
    """SQL predicate shared by REST, media and live authorization after JWT verification."""
    prefix, encoded = token.rsplit(".", 1)
    signature = base64url_decode(encoded)
    # Older logouts stored a hash of the entire issued token. A different but
    # valid Base64 spelling of the signature must hit those records as well.
    canonical = prefix + "." + base64url_encode(signature).decode("ascii")
    keys = {hashlib.sha256(signature).hexdigest(), token_hash(token), token_hash(canonical)}
    return select(1).select_from(RevokedToken).where(RevokedToken.token_hash.in_(keys)).exists()


def is_revoked(db, token):
    return db.scalar(select(revoked_token(token)))


def validate_user_session(user, payload):
    from app.core.errors import Unauthorized
    if user is None or not user.is_active:
        raise Unauthorized(msg('core.userDoesNotExistOrHasBeenDisabled'))
    if payload.get("ver", 0) != user.auth_version:
        raise Unauthorized(msg('core.accountSecurityInformationHasBeenUpdatedPleaseLogInAgain'))


def limit_auth(db, request: Request, action):
    # Use the trusted ASGI peer address; never trust a caller-supplied forwarding header.
    peer = request.client.host if request.client else "unknown"
    login = action in {"login", "google_start", "google_exchange"}
    window, limit = (60, 30) if login else (3600, 10)
    now = datetime.now(UTC)
    bucket = int(now.timestamp()) // window
    key = token_hash(f"{action}:{peer}:{bucket}")
    expiry = datetime.fromtimestamp((bucket + 1) * window, UTC)
    # Commit attempts even when the enclosing login request fails and rolls back.
    with Session(bind=db.get_bind()) as counter:
        count = counter.scalar(
            insert(AuthAttempt)
            .values(key=key, count=1, expires_at=expiry)
            .on_conflict_do_update(
                index_elements=[AuthAttempt.key], set_={"count": AuthAttempt.count + 1}
            )
            .returning(AuthAttempt.count)
        )
        counter.execute(delete(AuthAttempt).where(AuthAttempt.expires_at < now - timedelta(days=1)))
        counter.execute(delete(RevokedToken).where(RevokedToken.expires_at < now))
        counter.commit()
    if count > limit:
        raise TooManyAttempts(
            msg("core.tryToDoThisTooFrequentlyPleaseTryAgain"),
            {"retry_after": max(1, int((expiry - now).total_seconds()))},
        )


def revoke(db, token, payload):
    db.execute(
        insert(RevokedToken)
        .values(
            token_hash=revocation_key(token), expires_at=datetime.fromtimestamp(payload["exp"], UTC)
        )
        .on_conflict_do_nothing()
    )
