"""User-owned, project-isolated creative memory.

Only an explicit user command or approval can write. Dynamic recall is read from
the current database, never from a frozen model chat, and never expands grants.
"""

import hashlib
import json
import re
import uuid
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import case, func, or_, select, text, tuple_

from app.core.errors import Conflict, Forbidden, NotFound
from app.core.localization import msg, render_labels
from app.core.permissions import require
from app.models.conversation import Conversation, ConversationMessage
from app.models.harness import AgentMemory as Memory
from app.models.harness import MemoryRequest

MAX_NOTES = 100
MAX_PINS = 4
MAX_RECALL = 8
SECRET = re.compile(
    r"(?i)(?:-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk|e2b)[-_][a-z0-9_-]{18,}"
    r"|\bbearer\s+[a-z0-9._-]{12,}|(?:api[_ -]?key|password|secret[_ -]?key|密码|密钥)"
    r"\s*[:=：]\s*\S{4,})"
)


class Note(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    title: str = Field(min_length=1, max_length=72)
    content: str = Field(min_length=1, max_length=800)

    @model_validator(mode="after")
    def safe_text(self):
        value = f"{self.title}\n{self.content}"
        if "\0" in value or SECRET.search(value):
            raise ValueError(render_labels(msg("memory.noSecrets")))
        return self


class Save(Note):
    action: Literal["save"]
    request_key: uuid.UUID
    id: uuid.UUID | None = None
    expected_revision: int | None = Field(default=None, ge=1)
    work_id: uuid.UUID | None = None
    source_message_id: uuid.UUID | None = None
    pinned: bool = False

    @model_validator(mode="after")
    def paired(self):
        if (self.id is None) != (self.expected_revision is None):
            raise ValueError(render_labels(msg("memory.changed")))
        return self


class Forget(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["forget"]
    request_key: uuid.UUID
    id: uuid.UUID
    expected_revision: int = Field(ge=1)


Mutation = Annotated[Save | Forget, Field(discriminator="action")]


def _owned(ctx):
    return (Memory.project_id == ctx.project.id, Memory.created_by == ctx.user.id)


def _visible(ctx, work_id):
    scope = Memory.work_id.is_(None)
    if work_id:
        scope = or_(scope, Memory.work_id == work_id)
    return (*_owned(ctx), scope)


def listing(db, ctx, work_id=None):
    require(ctx.role, "agent.run")
    if work_id:
        from app.modules.conversation.works import get as get_work

        get_work(db, ctx.project.id, work_id)
    query = (
        select(Memory)
        .where(*_visible(ctx, work_id))
        .order_by(Memory.pinned.desc(), Memory.updated_at.desc(), Memory.id)
        .limit(MAX_NOTES)
    )
    return [
        {
            key: getattr(row, key)
            for key in (
                "id",
                "title",
                "content",
                "pinned",
                "revision",
                "updated_at",
                "work_id",
                "source_message_id",
            )
        }
        for row in db.scalars(query)
    ]


def _validate_save(db, ctx, data):
    if data.work_id:
        from app.modules.conversation.works import get as get_work

        get_work(db, ctx.project.id, data.work_id)
    if data.source_message_id:
        source = db.scalar(
            select(ConversationMessage.id)
            .join(Conversation)
            .where(
                ConversationMessage.id == data.source_message_id,
                Conversation.created_by == ctx.user.id,
                Conversation.project_id == ctx.project.id,
                Conversation.archived_at.is_(None),
            )
        )
        if not source:
            raise NotFound(msg("memory.sourceMissing"))
    query = select(
        func.count(),
        func.count().filter(Memory.pinned.is_(True)),
        func.count().filter(
            Memory.work_id == data.work_id, func.lower(Memory.title) == data.title.lower()
        ),
    ).where(*_owned(ctx))
    if data.id:
        query = query.where(Memory.id != data.id)
    total, pinned, duplicates = db.execute(query).one()
    if duplicates:
        raise Conflict(msg("memory.duplicate"))
    if total >= MAX_NOTES or (data.pinned and pinned >= MAX_PINS):
        raise Conflict(msg("memory.limit", total=MAX_NOTES, pins=MAX_PINS))


def mutate(db, ctx, data):
    require(ctx.role, "agent.run")
    fingerprint = hashlib.sha256(
        json.dumps(data.model_dump(mode="json"), sort_keys=True).encode()
    ).hexdigest()
    # Serialize only this user's memory writes, never model or media execution.
    db.execute(
        text("SELECT pg_advisory_xact_lock(91359, hashtext(:owner))"),
        {"owner": f"{ctx.project.id}:{ctx.user.id}"},
    )
    receipt = db.get(MemoryRequest, (ctx.project.id, ctx.user.id, data.request_key))
    if receipt:
        if receipt.fingerprint != fingerprint:
            raise Conflict(msg("memory.keyReused"))
        return {"id": receipt.memory_id, "revision": receipt.revision, "action": data.action}
    if data.id:
        row = db.scalar(
            select(Memory)
            .where(*_owned(ctx), Memory.id == data.id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if not row:
            raise NotFound(msg("memory.missing"))
        if data.expected_revision != row.revision:
            raise Conflict(msg("memory.changed"))
        revision = row.revision + 1
    else:
        row = Memory(id=uuid.uuid4(), project_id=ctx.project.id, created_by=ctx.user.id)
        revision = 1
    if isinstance(data, Save):
        _validate_save(db, ctx, data)
        row.title, row.content, row.pinned = data.title, data.content, data.pinned
        row.work_id, row.source_message_id, row.revision = (
            data.work_id,
            data.source_message_id,
            revision,
        )
        db.add(row)
    else:
        db.delete(row)
    db.add(
        MemoryRequest(
            project_id=ctx.project.id,
            created_by=ctx.user.id,
            request_key=data.request_key,
            fingerprint=fingerprint,
            memory_id=row.id,
            revision=revision,
        )
    )
    db.flush()
    return {"id": row.id, "revision": revision, "action": data.action}


def enabled(run):
    # Non-chat production runs may be shared with teammates. Never attach private
    # context to them. Old conversations do not opt into new context mid-run.
    return bool(run.conversation_id and run.context.get("use_memory"))


def _terms(goal):
    # Explicit title terms and Chinese bigrams also work on a plain PostgreSQL
    # installation. Limit CPU/parameters independent of transcript length.
    words = re.findall(r"[a-z0-9_-]{2,40}|[\u3400-\u9fff]{2,}", goal.lower()[:400])
    terms = []
    for word in words:
        if len(word) > 3 and word[0] >= "\u3400":
            terms.extend(word[i : i + 2] for i in range(len(word) - 1))
        else:
            terms.append(word)
    return list(dict.fromkeys(terms))[:12]


def recall(db, ctx, run, goal, selected=()):
    if not enabled(run) or ctx.user.id != run.created_by or ctx.project.id != run.project_id:
        return []
    return _ranked(db, ctx, run.work_id, goal, selected=selected)


def _ranked(db, ctx, work_id, query, *, selected=(), search=False):
    matches = [
        func.strpos(func.lower(Memory.title + " " + Memory.content), term) > 0
        for term in _terms(query)
    ]
    score = sum((case((match, 1), else_=0) for match in matches), start=0)
    statement = select(
        Memory.id,
        Memory.revision,
        Memory.work_id,
        Memory.title,
        Memory.content,
        Memory.pinned,
        Memory.source_message_id,
    ).where(*_visible(ctx, work_id))
    if search:
        if not matches:
            return []
        statement = statement.where(or_(*matches))
    else:
        statement = statement.order_by(Memory.pinned.desc())
        if selected:
            statement = statement.order_by(Memory.id.in_(selected).desc())
    if matches:
        statement = statement.order_by(score.desc())
    statement = statement.order_by(
        Memory.work_id.is_not(None).desc(), Memory.updated_at.desc(), Memory.id
    ).limit(MAX_RECALL)
    return [
        {
            "id": str(row.id),
            "revision": row.revision,
            "scope": "work" if row.work_id else "project",
            "title": row.title,
            "content": row.content,
            "pinned": row.pinned,
            "source_message_id": str(row.source_message_id) if row.source_message_id else None,
        }
        for row in db.execute(statement)
    ]


def current(db, ctx, run, versions):
    if not versions:
        return True
    if not enabled(run):
        return False
    keys = [(uuid.UUID(ident), rev) for ident, rev in versions.items()]
    return db.scalar(
        select(func.count())
        .select_from(Memory)
        .where(*_visible(ctx, run.work_id), tuple_(Memory.id, Memory.revision).in_(keys))
    ) == len(keys)


class Proposal(Note):
    scope: Literal["project", "work"] = "project"


class Search(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    query: str = Field(min_length=1, max_length=100)


def _ensure_context(ctx, context):
    require(ctx.role, "agent.run")
    if not context.input_context.get("use_memory") or not context.input_context.get(
        "conversation_id"
    ):
        raise Forbidden(msg("memory.disabled"))


def propose(db, ctx, context, args):
    _ensure_context(ctx, context)
    if args.scope == "work" and not context.work_id:
        raise Conflict(msg("memory.needsWork"))
    return {
        "title": args.title,
        "content": args.content,
        "work_id": str(context.work_id) if args.scope == "work" else None,
    }


def approve(db, ctx, context, args, proposal):
    _ensure_context(ctx, context)
    key = context.input_context.get("approval_key")
    if not key or propose(db, ctx, context, args) != proposal:
        raise Conflict(msg("memory.changed"))
    return mutate(db, ctx, Save(action="save", request_key=key, **proposal))


def search(db, ctx, context, args):
    _ensure_context(ctx, context)
    notes = _ranked(db, ctx, context.work_id, args.query, search=True)
    # Use ids only in durable receipts. Hydrate fresh content for the next decision.
    return {"matches": [note["id"] for note in notes[: MAX_RECALL - MAX_PINS]]}


def register_tools():
    from app.core.localization import label_ref
    from app.modules.tools import capabilities, registry

    for name, description, schema, handler, adoption in (
        ("memory.search", "tools.memorySearch", Search, search, None),
        ("memory.propose", "tools.memoryPropose", Proposal, propose, approve),
    ):
        if name in registry.CATALOG:
            continue
        registry.register(
            registry.Tool(
                name, label_ref(description), schema, review=bool(adoption), group="memory"
            ),
            handler,
            adoption,
        )
        capabilities.register_contract(
            name,
            capabilities.ToolPolicy(
                effect="candidate" if adoption else "read",
                permissions=("agent.run",),
                scope="conversation",
                idempotency="proposal_only" if adoption else "read_only",
                cancellation="not_applicable",
                recovery="repeat_proposal" if adoption else "repeat_read",
                output_kind="memory_proposal" if adoption else "memory_matches",
            ),
        )
