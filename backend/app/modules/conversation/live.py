"""Authenticated SSE snapshots backed by durable messages, across worker processes."""

import asyncio
import hashlib
import json
import time
import uuid
from dataclasses import dataclass, field
from functools import partial

from fastapi.encoders import jsonable_encoder
from sqlalchemy import and_, func, select, true
from sqlalchemy.dialects.postgresql import aggregate_order_by
from sqlalchemy.orm import load_only

from app.core.auth_controls import revoked_token, validate_user_session
from app.core.database import SessionLocal
from app.core.deps import verified_identity
from app.core.errors import Forbidden, NotFound, Unauthorized
from app.core.localization import msg
from app.models.conversation import Conversation, ConversationMessage
from app.models.identity import Membership, Project, User
from app.modules.conversation import live_sources, service
from app.modules.conversation.live_wake import hints


@dataclass
class StreamState:
    stamp: tuple | None = None
    refresh_at: float = 0
    interval: float = 0.5
    updates: bool = False
    event: str = "snapshot"
    messages: dict = field(default_factory=dict)
    watches: dict = field(default_factory=dict)
    versions: tuple | None = None
    resync_at: float = 0
    anchor: uuid.UUID | None = None
    finished: bool = False


def _encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _changes(db, conversation, state, stamp):
    """Re-read changed or currently active messages only. Retain hashes, never their text."""
    now = time.monotonic()
    previous = state.stamp
    versions = dict(stamp[1])
    old = dict(previous[1]) if previous else {}
    reset = not previous or previous[0] != stamp[0] or tuple(old) != tuple(versions)
    expired = now >= state.refresh_at
    if reset:
        state.watches.clear()
        data = service.conversation_detail(db, conversation, watches=state.watches)
        state.anchor = data.get("live_anchor")
        items = data.pop("messages")
        state.messages.clear()
    else:
        changed = {
            key for key, updated in versions.items()
            if updated != old[key] or (expired and state.messages[str(key)][1] in service.ACTIVE)
        }
        if not changed:
            state.refresh_at = now + 10
            return None
        rows = db.execute(
            select(ConversationMessage.__table__).where(
                ConversationMessage.conversation_id == conversation.id,
                ConversationMessage.id.in_(changed),
            ).order_by(ConversationMessage.ordinal)
        ).mappings().all()
        if len(rows) != len(changed):
            # A concurrent deletion invalidated the page. Rebuild the entire
            # localized snapshot on the next tick without emitting a partial page.
            state.stamp = None
            return None
        for key in changed:
            state.watches.pop(str(key), None)
        items = [
            service.message_out(m)
            for m in service._project_rows(db, conversation, rows, watches=state.watches)
        ]
        data = {"id": conversation.id, "tail_id": next(iter(versions))}

    payload = []
    for message in items:
        value = jsonable_encoder(message)
        digest = hashlib.sha256(_encode(value).encode()).digest()
        entry = (digest, value["status"])
        if state.messages.get(value["id"]) != entry:
            payload.append(value)
        state.messages[value["id"]] = entry
    # Keep the metadata read and full snapshot race benign. An insert between
    # them triggers another complete snapshot, not a patch against the wrong page.
    state.stamp = stamp if set(state.messages) == {str(key) for key in versions} else None
    statuses = {status for _, status in state.messages.values()}
    state.interval = 0.5 if statuses & {"queued", "running"} else 2.0
    if reset or expired or statuses & service.ACTIVE and state.refresh_at > now + 2:
        state.refresh_at = now + (2 if statuses & service.ACTIVE else 10)
    state.event = "snapshot" if reset else "changes"
    if not reset and not payload:
        return None
    return _encode({**jsonable_encoder(data), "messages": payload})


def authorized_project(credentials, project_id, *columns):
    """Every stream poll rechecks the same identity and project in the data query."""
    user_id, payload = verified_identity(credentials)
    query = (
        select(User, revoked_token(credentials.credentials), Project.id, *columns)
        .select_from(User)
        .outerjoin(
            Membership,
            and_(Membership.project_id == project_id, Membership.user_id == User.id),
        )
        .outerjoin(
            Project, and_(Project.id == Membership.project_id, Project.deleted_at.is_(None))
        )
        .options(load_only(User.id, User.auth_version, User.is_active))
        .where(User.id == user_id)
    )
    return query, payload


def checked_row(db, query, payload):
    row = db.execute(query).one_or_none()
    if not row:
        raise Unauthorized(msg("core.userDoesNotExistOrHasBeenDisabled"))
    user, revoked, project, *values = row
    if revoked:
        raise Unauthorized(msg("core.loginFailedPleaseTryAgain"))
    validate_user_session(user, payload)
    if not project:
        raise Forbidden(msg("core.theItemDoesNotExistOrIsNotAccessible"))
    return values


def _probe(db, credentials, project_id, conversation_id, keys=None, anchor=None):
    """Authorize and version a bounded window in one read, including idle polls."""
    page = (
        select(ConversationMessage.id, ConversationMessage.updated_at, ConversationMessage.ordinal)
        .where(ConversationMessage.conversation_id == Conversation.id)
        .correlate(Conversation)
        .order_by(ConversationMessage.ordinal.desc())
        .limit(service.PAGE_SIZE)
    )
    if anchor:
        page = page.union(
            select(ConversationMessage.id, ConversationMessage.updated_at, ConversationMessage.ordinal)
            .where(ConversationMessage.conversation_id == Conversation.id, ConversationMessage.id == anchor)
            .correlate(Conversation)
        )
    page = page.subquery()
    order = page.c.ordinal.desc()
    stamp = select(
        func.array_agg(aggregate_order_by(page.c.id, order)).label("ids"),
        func.array_agg(aggregate_order_by(page.c.updated_at, order)).label("versions"),
    ).lateral()
    query, payload = authorized_project(
        credentials, project_id, Conversation, stamp.c.ids, stamp.c.versions, Membership.role
    )
    if keys:
        query = query.add_columns(
            *live_sources.versions(keys, uuid.UUID(payload["sub"]), project_id, conversation_id)
        )
    query = (
        query.outerjoin(
            Conversation,
            and_(
                Conversation.project_id == Project.id, Conversation.created_by == User.id,
                Conversation.id == conversation_id,
            ),
        )
        .outerjoin(stamp, true())
    )
    conversation, ids, versions, *checks = checked_row(db, query, payload)
    if not conversation:
        raise NotFound(msg("conversation.theConversationDoesNotExistOrDoesNotBelongTo"))
    window = tuple(zip(ids or [], versions or [], strict=True))
    return conversation, (conversation.updated_at, window), tuple(checks)


def snapshot(credentials, project_id, conversation_id, state=None):
    with SessionLocal() as db:
        now = time.monotonic()
        keys = None
        if state and state.updates and now >= state.refresh_at:
            keys = live_sources.sources(state.watches, state.messages)
        conversation, stamp, checks = _probe(db, credentials, project_id, conversation_id, keys,
                                              state.anchor if state else None)
        if state is not None:
            # Worker writes invalidate immediately. Standalone job changes may
            # not touch a message, so force periodic active projections.
            if state.stamp == stamp and now < state.refresh_at:
                return None
            if state.updates:
                # A different page or a newly observed job must prime its own
                # versions. Never advance the fallback deadline on a cache hit.
                observed = (keys, checks) if keys else None
                if (
                    observed and observed == state.versions and stamp == state.stamp
                    and now < state.resync_at
                ):
                    # Stable dependencies need no typing-speed checks.
                    # Bound the lag on a new receipt and leave headroom
                    # for the client's 18s timeout after a 10s heartbeat.
                    state.interval = min(4.0, state.interval * 2)
                    state.refresh_at = min(now + max(2, state.interval), state.resync_at)
                    return None
                result = _changes(db, conversation, state, stamp)
                state.versions = observed
                state.resync_at = now + 30
                return result
            state.stamp = stamp
        value = service.conversation_detail(db, conversation)
        if state is not None:
            state.anchor = value.get("live_anchor")
            # Idle tabs do not need a full authorization and history probe twice
            # a second. Pending replies retain low latency while streaming.
            busy = any(
                m["role"] == "assistant" and m["status"] in {"queued", "running"}
                for m in value["messages"]
            )
            state.interval = 0.5 if busy else 2.0
            active = any(m["status"] in service.ACTIVE for m in value["messages"])
            state.refresh_at = time.monotonic() + (2 if active else 10)
        return json.dumps(jsonable_encoder(value), ensure_ascii=False, separators=(",", ":"))


async def events(request, credentials, project_id, conversation_id, *, updates=False):
    read = partial(snapshot, credentials, project_id, conversation_id)
    async for event in stream_events(request, SessionLocal, conversation_id, read, updates=updates):
        yield event


async def stream_events(request, sessions, key, read, *, updates=True):
    """Transport for both a conversation page and an individual writing turn."""
    with hints.watch(sessions, key) as pulse:
        async for event in _events(request, read, updates, pulse):
            yield event


async def _events(request, read, updates, pulse):
    previous, heartbeat = None, time.monotonic()
    state = StreamState(updates=updates)
    # Each probe reauthorizes the request. Limit full page transfers on stable
    # long waits while still periodically rotating the connection. No DB
    # session or pooled connection is retained while waiting.
    deadline = time.monotonic() + (900 if updates else 120)
    while time.monotonic() < deadline:
        if await request.is_disconnected():
            break
        pulse.clear()
        started = time.monotonic()
        try:
            current = await asyncio.to_thread(read, state)
        except Exception:
            yield "event: unavailable\ndata: {}\n\n"
            return
        if current is not None and (updates or current != previous):
            yield f"event: {state.event}\ndata: {current}\n\n"
            if not updates:
                previous = current
        elif time.monotonic() - heartbeat > 10:
            yield ": heartbeat\n\n"
            heartbeat = time.monotonic()
        if state.finished:
            return
        timeout = min(
            state.interval,
            max(0.0, state.resync_at - time.monotonic()) if updates and state.resync_at
            else state.interval,
        )
        # Notifications are hints only. The next iteration reauthorizes and
        # reads the current committed head. Collapse simultaneous worker writes.
        try:
            await asyncio.wait_for(pulse.wait(), timeout)
        except TimeoutError:
            continue
        if (delay := started + 0.25 - time.monotonic()) > 0:
            await asyncio.sleep(delay)
