"""Consent, rotation and revocation for per-account cloud storage."""

import json
import secrets
import uuid
from datetime import UTC, datetime, timedelta

from cryptography.fernet import InvalidToken
from sqlalchemy import delete, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import undefer

from app.core.auth_controls import revocation_key, token_hash
from app.core.errors import AppError, CapabilityUnsupported, Conflict
from app.core.localization import msg
from app.core.security import decode_access_token
from app.models.auth import RevokedToken
from app.models.cloud_drive import DriveGrant
from app.models.identity import User
from app.modules.cloud_drive import providers
from app.modules.identity import google


def now():
    return datetime.now(UTC)


def _filter(user_id, provider):
    return DriveGrant.user_id == user_id, DriveGrant.provider == provider


def _box():
    key = providers.cipher()
    if key is None:
        raise CapabilityUnsupported(msg("drive.disabled"))
    return key


def seal(kind, user_id, data):
    payload = json.dumps([kind, str(user_id), data], separators=(",", ":"), ensure_ascii=False)
    return _box().encrypt(payload.encode())


def unseal(kind, user_id, encrypted, ttl=None):
    try:
        actual, owner, data = json.loads(_box().decrypt(encrypted, ttl=ttl))
        if kind != actual or owner != str(user_id):
            raise InvalidToken
        return data
    except (InvalidToken, TypeError, ValueError):
        raise Conflict(msg("drive.expired")) from None


def status(db, user):
    rows = {
        row.provider: row
        for row in db.scalars(select(DriveGrant).where(DriveGrant.user_id == user.id))
    }
    return [
        {
            "provider": provider,
            "configured": bool(providers.configured(provider)),
            "connected": bool(rows.get(provider) and rows[provider].epoch),
        }
        for provider in providers.SERVICES
    ]


def _configuration(client):
    return token_hash(f"{client.client_id}|{client.callback}|{client.service.scope}")


def start(db, user, provider, bearer):
    client = providers.client_for(provider)
    verifier = secrets.token_urlsafe(32)
    state = google.store_transaction(
        db,
        browser=verifier,
        kind="drive_" + provider,
        ttl=providers.BROWSER_TTL,
        payload={
            "user_id": str(user.id),
            "version": user.auth_version,
            "session": revocation_key(bearer),
            "expires": decode_access_token(bearer)["exp"],
            "configuration": _configuration(client),
        },
    )
    # Only the newest tab can finish linking. A cancelled attempt leaves an existing
    # connection intact. Deleting the row also invalidates in-flight callbacks.
    db.execute(
        insert(DriveGrant)
        .values(user_id=user.id, provider=provider, pending_hash=token_hash(state))
        .on_conflict_do_update(
            index_elements=[DriveGrant.user_id, DriveGrant.provider],
            set_={"pending_hash": token_hash(state), "updated_at": now()},
        )
    )
    return client.authorization(state, verifier), verifier


def _live(db, user_id, data):
    return data["expires"] > now().timestamp() and bool(
        db.scalar(
            select(User.id).where(
                User.id == user_id,
                User.is_active.is_(True),
                User.auth_version == data["version"],
                ~select(RevokedToken.token_hash)
                .where(RevokedToken.token_hash == data["session"])
                .exists(),
            )
        )
    )


def _credential(client, user_id, epoch, tokens):
    return seal(
        "grant",
        user_id,
        {
            **tokens,
            "epoch": str(epoch),
            "configuration": _configuration(client),
        },
    )


def finish(db, provider, state, verifier, code):
    client = providers.client_for(provider)
    try:
        data = google.consume_transaction(
            db,
            token=state,
            browser=verifier,
            kind="drive_" + provider,
        )
    except google.GoogleAuthError:
        return False
    if not code or len(code) > 4096 or data["configuration"] != _configuration(client):
        return False
    user_id, pending = uuid.UUID(data["user_id"]), token_hash(state)
    conditions = (*_filter(user_id, provider), DriveGrant.pending_hash == pending)
    if not _live(db, user_id, data) or not db.scalar(select(DriveGrant.user_id).where(*conditions)):
        return False
    db.commit()
    tokens, ttl = providers.exchange(client, code=code, verifier=verifier)
    if not _live(db, user_id, data):
        return False
    epoch = uuid.uuid4()
    result = db.execute(
        update(DriveGrant)
        .where(*conditions)
        .values(
            epoch=epoch,
            credentials=_credential(client, user_id, epoch, tokens),
            expires_at=now() + timedelta(seconds=ttl),
            pending_hash=None,
            lease_id=None,
            lease_until=None,
        )
    )
    return result.rowcount == 1


def disconnect(db, user, provider):
    # Local revocation is unconditional, including while disabled or after key rotation.
    db.execute(delete(DriveGrant).where(*_filter(user.id, provider)))


def check(db, user_id, provider, epoch):
    providers.client_for(provider)
    if not db.scalar(
        select(DriveGrant.user_id)
        .where(
            *_filter(user_id, provider),
            DriveGrant.epoch == epoch,
        )
        .with_for_update(read=True)
    ):
        raise providers.Reconnect()


def access(db, user_id, provider, *, expected=None):
    """Commit before provider I/O. Rotate once across all API processes, fail closed on races."""
    client = providers.client_for(provider)
    filters = _filter(user_id, provider)
    row = db.scalar(
        select(DriveGrant)
        .where(*filters)
        .options(undefer(DriveGrant.credentials))
        .execution_options(populate_existing=True)
        .with_for_update()
    )
    if not row or not row.epoch or (expected and str(row.epoch) != str(expected)):
        raise providers.Reconnect()
    epoch = row.epoch
    try:
        value = unseal("grant", user_id, row.credentials)
    except Conflict:
        raise providers.Reconnect() from None
    if value["configuration"] != _configuration(client) or value["epoch"] != str(epoch):
        raise providers.Reconnect()
    if row.expires_at and row.expires_at > now() + timedelta(seconds=60):
        db.commit()
        return value["access"], epoch
    if row.lease_until and row.lease_until > now():
        raise Conflict(msg("drive.refreshing"))
    lease = uuid.uuid4()
    row.lease_id, row.lease_until = lease, now() + timedelta(seconds=45)
    db.commit()
    owned = (*filters, DriveGrant.epoch == epoch, DriveGrant.lease_id == lease)
    try:
        tokens, ttl = providers.exchange(client, refresh=value["refresh"])
    except AppError as exc:
        if isinstance(exc, providers.Reconnect):
            db.execute(
                update(DriveGrant)
                .where(*owned)
                .values(
                    epoch=None,
                    credentials=None,
                    expires_at=None,
                    lease_id=None,
                    lease_until=None,
                )
            )
        else:
            db.execute(update(DriveGrant).where(*owned).values(lease_id=None, lease_until=None))
        db.commit()
        raise
    result = db.execute(
        update(DriveGrant)
        .where(*owned)
        .values(
            credentials=_credential(client, user_id, epoch, tokens),
            expires_at=now() + timedelta(seconds=ttl),
            lease_id=None,
            lease_until=None,
        )
    )
    db.commit()
    if result.rowcount != 1:
        raise providers.Reconnect()
    return tokens["access"], epoch
