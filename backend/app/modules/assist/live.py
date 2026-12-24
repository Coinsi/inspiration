"""A writing turn shares the conversation transport, with a narrow, durable task projection."""

import json
import logging
import re
import time

from sqlalchemy import and_, func, select, update
from sqlalchemy.exc import SQLAlchemyError

from app.adapters.assist.streaming import partial_string
from app.core.deps import current_project_context
from app.core.errors import Conflict, Forbidden, NotFound
from app.core.localization import msg
from app.core.permissions import require
from app.models.assist import AssistChat
from app.models.enums import Role
from app.models.identity import Membership, Project, User
from app.models.narrative import CreativeToolTask as Task
from app.modules.assist.targets import get_adapter
from app.modules.conversation.live import authorized_project, checked_row
from app.modules.conversation.live_wake import CHANNEL

log = logging.getLogger(__name__)
# Only the first, top-level reply is displayable. Do not search through an
# operation, a reading note or a quoted passage looking for plausible content.
_REPLY = re.compile(r'^\s*(?:\x60{3}(?:json)?\s*)?\{\s*"reply"\s*:\s*"((?:[^"\\]|\\.)*)')
ACTIVE = ("queued", "running")


def preview(raw):
    match = _REPLY.match(raw[:96000])
    if not match:
        return "", False
    closed = raw[match.end() : match.end() + 1] == '"'
    return partial_string(match.group(1)), closed


def authorize_chat(db, ctx, chat_id):
    kind = db.scalar(
        select(AssistChat.target_type).where(
            AssistChat.id == chat_id,
            AssistChat.project_id == ctx.project.id,
            AssistChat.created_by == ctx.user.id,
        )
    )
    if kind is None:
        raise NotFound(msg("assist.theConversationDoesNotExist"))
    require(ctx.role, get_adapter(kind).edit_action)


def _columns():
    return (
        Task.id,
        Task.target_id,
        Task.status,
        Task.updated_at,
        Task.error,
        Task.result["live"].label("live"),
        Task.result["output"]["message"]["id"].astext.label("message_id"),
    )


def _project(row, *, payload=False):
    task_id, chat_id, status, updated, error, live, message_id, *rest = row
    data = {
        "id": str(task_id),
        "target_id": str(chat_id),
        "status": status,
        "updated_at": updated.isoformat(),
        "error": error,
        "result": {"live": live, "message_id": message_id},
    }
    if payload:
        data["payload"], data["created_at"] = rest[0], rest[1].isoformat()
        data["request_key"] = str(rest[2])
    return data


def _owned(project_id, user_id, chat_id):
    return (
        Task.project_id == project_id,
        Task.target_id == chat_id,
        Task.operation == "assist_message",
        Task.created_by == user_id,
    )


def latest(db, ctx, chat_id):
    """Polling fallback never loads or hashes a manuscript, history or proposed changes."""
    authorize_chat(db, ctx, chat_id)
    row = db.execute(
        select(*_columns(), Task.payload, Task.created_at, Task.request_key)
        .where(*_owned(ctx.project.id, ctx.user.id, chat_id))
        .order_by(Task.created_at.desc())
        .limit(1)
    ).first()
    return _project(row, payload=True) if row else None


def snapshot(sessions, credentials, project_id, chat_id, task_id, state):
    with sessions() as db:
        query, claims = authorized_project(
            credentials, project_id, Membership.role, AssistChat.target_type, *_columns()
        )
        query = query.outerjoin(
            AssistChat,
            and_(
                AssistChat.id == chat_id,
                AssistChat.project_id == Project.id,
                AssistChat.created_by == User.id,
            ),
        ).outerjoin(
            Task,
            and_(
                Task.id == task_id,
                *_owned(Project.id, User.id, AssistChat.id),
            ),
        )
        role, kind, *row = checked_row(db, query, claims)
        if not kind or not row[0]:
            raise NotFound(msg("assist.theConversationDoesNotExist"))
        require(Role(role), get_adapter(kind).edit_action)
        stamp = (row[2], row[3])
        if state.stamp == stamp:
            return None
        state.stamp = stamp
        state.finished = row[2] not in ACTIVE
        state.interval = 2.0 if row[2] == "queued" else 1.0
        return json.dumps(_project(row), ensure_ascii=False, separators=(",", ":"))


def cancel(db, ctx, chat_id, task_id):
    """Finish racing a stop returns its real outcome. No new task is submitted."""
    authorize_chat(db, ctx, chat_id)
    query = select(*_columns()).where(
        Task.id == task_id,
        *_owned(ctx.project.id, ctx.user.id, chat_id),
    )
    row = db.execute(query.with_for_update()).first()
    if not row:
        raise NotFound(msg("assist.theConversationDoesNotExist"))
    if row.status in ACTIVE:
        row = db.execute(
            update(Task)
            .where(Task.id == task_id)
            .values(status="cancelled", error=None)
            .returning(*_columns(), func.pg_notify(CHANNEL, str(task_id)))
        ).one()
    return _project(row)


def finish_receipt(db, task_id, status, **values):
    """Wake the thread at commit without another round trip or an extra history read."""
    db.execute(
        update(Task)
        .where(Task.id == task_id, Task.status == "running")
        .values(status=status, **values)
        .returning(Task.id, func.pg_notify(CHANNEL, str(task_id)))
        .execution_options(synchronize_session=False)
    ).one()


class WritingTurn:
    """The task id fences this attempt. Retries always have a new id."""

    def __init__(self, sessions, task):
        self.sessions = sessions
        self.task_id = task.id
        self.project_id = task.project_id
        self.user_id = task.created_by
        self.revision = task.source_revision
        self.last_at = 0
        self.sample_at = 0
        self.last = {}
        self.reading_part = None
        self.skills = []

    def bind_skills(self, refs):
        # Only the validated display labels belong in previews. Leave the
        # skill documents, instructions and provenance out of every frame.
        self.skills = [
            {"id": str(item["id"]), "revision": item["revision"], "name": item["name"]}
            for item in refs
        ]

    def _save(self, value, *, force=False):
        now = time.monotonic()
        if not force and now - self.last_at < (4 if self.last == value else 0.4):
            return
        self.last_at = now
        try:
            with self.sessions() as db:
                row = db.execute(
                    update(Task)
                    .where(Task.id == self.task_id, Task.status == "running")
                    .values(
                        result={"live": {**value, "skills": self.skills} if self.skills else value}
                    )
                    .returning(Task.id, func.pg_notify(CHANNEL, str(self.task_id)))
                ).first()
                db.commit()
        except SQLAlchemyError as exc:
            # The final authorization and row lock remain mandatory even if a
            # preview failed. Never discard a valid model response for that.
            log.warning("Skipping writing preview (%s)", type(exc).__name__)
            return
        if not row:
            raise Conflict(msg("narrative.sceneTaskStatusHasBeenUpdated"))
        self.last = value

    def reading(self, part, offset, length):
        self.reading_part = {"phase": "reading", "part": part, "read": offset, "total": length}
        self._save(self.reading_part, force=True)

    def writing(self):
        self.reading_part = None
        self._save({"phase": "writing"}, force=True)

    def delta(self, raw):
        if self.reading_part:
            self._save(self.reading_part)
            return
        now = time.monotonic()
        if now < self.sample_at or now - self.last_at < 0.4:
            return
        self.sample_at = now + 0.4
        if self.last.get("phase") == "preparing_changes":
            # The first JSON field is closed. Later tokens are private edits.
            self._save(self.last)
            return
        text, closed = preview(raw)
        value = {"phase": "preparing_changes" if closed else "writing"}
        if text:
            value["text"] = text
        self._save(value)

    def finish(self, db):
        # Reclaim the row only for validation and the atomic message/receipt write.
        task = db.get(Task, self.task_id, with_for_update=True, populate_existing=True)
        if not task or task.status != "running":
            raise Conflict(msg("narrative.sceneTaskStatusHasBeenUpdated"))
        ctx = current_project_context(db, self.project_id, self.user_id)
        if not ctx:
            raise Forbidden(msg("narrative.accountOrProjectPermissionsHaveChanged"))
        return ctx
