"""Authenticated SSE snapshots backed by durable messages, across worker processes."""

import asyncio
import json
import time
from dataclasses import dataclass

from fastapi.encoders import jsonable_encoder
from sqlalchemy import select

from app.core.database import SessionLocal
from app.core.deps import current_project_context, get_current_user
from app.core.errors import Forbidden
from app.core.localization import msg
from app.models.conversation import ConversationMessage
from app.modules.conversation import service


@dataclass
class StreamState:
    stamp: tuple | None = None
    refresh_at: float = 0
    interval: float = 0.5


def snapshot(credentials, project_id, conversation_id, state=None):
    with SessionLocal() as db:
        user = get_current_user(cred=credentials, db=db)
        ctx = current_project_context(db, project_id, user.id)
        if not ctx:
            raise Forbidden(msg("core.theItemDoesNotExistOrIsNotAccessible"))
        conversation = service.get(db, ctx, conversation_id)
        if state is not None:
            # Stream-local and checked only after fresh authorization. Worker
            # writes invalidate immediately. Standalone job changes may not
            # touch a message, so force a fresh projection every two seconds.
            page = db.execute(
                select(ConversationMessage.id, ConversationMessage.updated_at)
                .where(ConversationMessage.conversation_id == conversation.id)
                .order_by(ConversationMessage.ordinal.desc())
                .limit(100)
            )
            stamp = (conversation.updated_at, tuple(page))
            if state.stamp == stamp and time.monotonic() < state.refresh_at:
                return None
            state.stamp = stamp
        value = service.conversation_detail(db, conversation)
        if state is not None:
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


async def events(request, credentials, project_id, conversation_id):
    previous, heartbeat = None, time.monotonic()
    state = StreamState()
    # Reconnect periodically to re-establish proxy/auth state. No DB session held while waiting.
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        if await request.is_disconnected():
            break
        try:
            current = await asyncio.to_thread(
                snapshot, credentials, project_id, conversation_id, state
            )
        except Exception:
            yield "event: unavailable\ndata: {}\n\n"
            return
        if current is not None and current != previous:
            yield f"event: snapshot\ndata: {current}\n\n"
            previous = current
        elif time.monotonic() - heartbeat > 10:
            yield ": heartbeat\n\n"
            heartbeat = time.monotonic()
        await asyncio.sleep(state.interval)
