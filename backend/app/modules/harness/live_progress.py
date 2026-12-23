"""Persist only user-facing finish text, fenced by the active attempt lease."""

import json
import logging
import re
import time
import uuid
from functools import cache

from sqlalchemy.exc import SQLAlchemyError

log = logging.getLogger(__name__)

_KIND = r'"kind"\s*:\s*"finish"\s*,\s*'
_INTENT = r'"intent"\s*:\s*"(?:answer|draft)"\s*,\s*'
_NONE = r'"search"\s*:\s*\{\s*\}\s*,\s*'
_PREFIX = rf'(?:{_KIND}(?:{_INTENT})?|{_INTENT}{_KIND})'
_MESSAGE = r'"message"\s*:\s*"((?:[^"\\]|\\.)*)'
PREFIX = re.compile(rf'^\s*\{{\s*{_PREFIX}' + _MESSAGE)
# Allow only the exact no-search decision, in any position before the text.
# Never stream the model's speculative answer before a public search.
NO_SEARCH = re.compile(
    rf'^\s*\{{\s*(?:{_NONE}{_PREFIX}|{_PREFIX}{_NONE}'
    rf'|{_KIND}{_NONE}{_INTENT}|{_INTENT}{_NONE}{_KIND})' + _MESSAGE
)


def preview(raw, *, require_search=False):
    match = NO_SEARCH.match(raw) or (not require_search and PREFIX.match(raw))
    if not match or (match.end() < len(raw) and raw[match.end()] == '"'):
        # A closed JSON string is the complete proposal. Only the committed
        # finish may display it, after result checks and the final state change.
        return ""
    text = match.group(1)
    # A split escape/unicode sequence is not displayable until the next delta.
    for count in range(min(6, len(text)) + 1):
        try:
            value = json.loads('"' + (text[:-count] if count else text) + '"')[:16000]
            # JSON permits a high surrogate at the end of a partial delta.
            # PostgreSQL and UTF-8 do not. Wait for the following escape.
            value.encode("utf-8")
            return value
        except ValueError:
            pass
    return ""


@cache
def _statement():
    """One small write, even when the graph carries large receipts and inputs.

    Lock the run first, then the latest assistant turn and its executing task.
    Competing controls, heartbeats and final output always win over a preview.
    The conversation reader projects in-flight tasks dynamically; touching the
    message cursor invalidates the SSE snapshot without copying that projection.
    """
    from sqlalchemy import Text, Uuid, bindparam, cast, func, select, update

    from app.models.conversation import ConversationMessage as Message
    from app.models.harness import ProductionAttempt as Attempt
    from app.models.harness import ProductionRun as Run
    from app.models.harness import ProductionTask as Task
    from app.modules.conversation.live_wake import CHANNEL
    from app.modules.conversation.production import KIND

    run_id = bindparam("live_run_id", type_=Uuid)
    task_id = bindparam("live_task_id", type_=Uuid)
    attempt_id = bindparam("live_attempt_id", type_=Uuid)
    token = bindparam("live_token", type_=Uuid)
    value = bindparam("live_text", type_=Text)
    run = (
        select(Run.id, Run.conversation_id)
        .where(Run.id == run_id, Run.status == "running", Run.conversation_id.is_not(None))
        .with_for_update(skip_locked=True)
        .cte("live_run")
    )
    # Select the head *before* SKIP LOCKED, never fall back to an older turn.
    head = (
        select(Message.id)
        .join(run, Message.execution_id == run.c.id)
        .where(
            Message.conversation_id == run.c.conversation_id,
            Message.execution_kind == KIND,
            Message.role == "assistant",
        )
        .order_by(Message.ordinal.desc())
        .limit(1)
        .cte("head")
    )
    turn = (
        select(Message.id)
        .join(head, head.c.id == Message.id)
        .where(Message.context["production"]["is_current"].astext.is_distinct_from("false"))
        .with_for_update(of=Message, skip_locked=True)
        .cte("live_turn")
    )
    current = (
        select(Task.id)
        .join(Attempt, Attempt.task_id == Task.id)
        .where(
            select(turn.c.id).exists(),
            Task.id == task_id,
            Task.run_id == run_id,
            Task.parent_id.is_(None),
            Task.status == "running",
            Task.lease_token == token,
            Task.lease_expires_at > func.clock_timestamp(),
            Attempt.id == attempt_id,
            Attempt.lease_token == token,
            Attempt.status == "started",
            Task.model_preview.is_distinct_from(value),
        )
        .with_for_update(of=Task, skip_locked=True)
        .cte("executing")
    )
    changed = (
        update(Task)
        .where(Task.id == current.c.id)
        .values(model_preview=value, updated_at=Task.updated_at)
        .returning(Task.id)
        .cte("preview")
    )
    return (
        update(Message)
        .where(Message.id == turn.c.id, select(changed.c.id).exists())
        .values(updated_at=func.clock_timestamp())
        .returning(func.pg_notify(CHANNEL, cast(Message.conversation_id, Text)))
        .execution_options(synchronize_session=False)
    )


def writer(sessions, ticket, *, min_interval=0, require_search=False):
    bound = {
        "live_run_id": uuid.UUID(ticket["run_id"]),
        "live_task_id": uuid.UUID(ticket["task_id"]),
        "live_attempt_id": uuid.UUID(ticket["attempt_id"]),
        "live_token": uuid.UUID(ticket["lease_token"]),
    }
    last = ""
    last_at = None
    first_at = None

    def update(raw):
        nonlocal last, last_at, first_at
        now = time.monotonic()
        if len(raw) > 96000 or last_at is not None and now - last_at < min_interval:
            return
        text = preview(raw, require_search=require_search)
        if not text or text == last or "\0" in text:
            return
        if first_at is None:
            first_at = now
        # Do not spend the first write slot on a single character or half
        # a Markdown opener. Slow sources still get a bounded initial wait.
        if min_interval and len(text) < 4 and now - first_at < 0.14:
            return
        last_at = now
        try:
            with sessions() as db:
                changed = db.execute(_statement(), {**bound, "live_text": text}).first()
                db.commit()
            if changed is not None:
                last = text
        except SQLAlchemyError as exc:
            # An optional preview failure may not discard a paid model reply.
            log.warning("Skipping model preview (%s)", type(exc).__name__)

    return update
