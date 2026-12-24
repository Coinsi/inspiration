"""User-owned, project-isolated creative memory.

Only an explicit user command, opt-in capture or approval can write. Recall is read from
the current database, never from a frozen model chat, and never expands grants.
"""

import hashlib
import json
import re
import uuid
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import and_, case, func, or_, select, text, tuple_, update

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
    aliases: list[Annotated[str, Field(min_length=2, max_length=32)]] | None = Field(
        default=None, max_length=5, exclude_if=lambda value: value is None,
    )
    request_key: uuid.UUID
    id: uuid.UUID | None = None
    expected_revision: int | None = Field(default=None, ge=1)
    work_id: uuid.UUID | None = None
    source_message_id: uuid.UUID | None = None
    pinned: bool = False

    @model_validator(mode="after")
    def paired(self):
        if self.aliases and any(
            SECRET.search(word) or not re.fullmatch(r"[\w· .-]{2,32}", word)
            for word in self.aliases
        ):
            raise ValueError(render_labels(msg("memory.invalidTerms")))
        if (self.id is None) != (self.expected_revision is None):
            raise ValueError(render_labels(msg("memory.changed")))
        return self


class Forget(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["forget"]
    request_key: uuid.UUID
    id: uuid.UUID
    expected_revision: int = Field(ge=1)


class Availability(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["pause", "resume"]
    request_key: uuid.UUID
    id: uuid.UUID
    expected_revision: int = Field(ge=1)


Mutation = Annotated[Save | Forget | Availability, Field(discriminator="action")]


def _owned(ctx):
    return (Memory.project_id == ctx.project.id, Memory.created_by == ctx.user.id)


def _visible(ctx, work_id):
    scope = Memory.work_id.is_(None)
    if work_id:
        scope = or_(scope, Memory.work_id == work_id)
    return (*_owned(ctx), scope)


def _active(ctx, work_id):
    return (*_visible(ctx, work_id), Memory.retrieval["paused"].astext.is_distinct_from("true"))


def capture_status(db, ctx, source_id):
    """Check one suggestion without loading all the user's memory contents into chat."""
    require(ctx.role, "agent.run")
    hint = ConversationMessage.context["memory_hint"]
    same = Memory.source_message_id == source_id
    count, saved = db.execute(
        select(func.count(), func.count().filter(same))
        .select_from(ConversationMessage)
        .join(Conversation)
        .join(Memory, Memory.work_id.is_not_distinct_from(Conversation.work_id))
        .where(
            ConversationMessage.id == source_id,
            ConversationMessage.role == "user",
            Conversation.project_id == ctx.project.id,
            Conversation.created_by == ctx.user.id,
            Conversation.archived_at.is_(None),
            *_owned(ctx),
            or_(same, func.lower(Memory.title) == func.lower(hint["title"].astext),
                Memory.content == hint["content"].astext),
        )
    ).one()
    return {"saved": bool(saved), "duplicate": bool(count and not saved)}


def listing(db, ctx, work_id=None):
    require(ctx.role, "agent.run")
    if work_id:
        from app.modules.conversation.works import get as get_work

        get_work(db, ctx.project.id, work_id)
    query = (
        select(Memory, Conversation.id, ConversationMessage.ordinal)
        .outerjoin(ConversationMessage, ConversationMessage.id == Memory.source_message_id)
        .outerjoin(Conversation, and_(
            Conversation.id == ConversationMessage.conversation_id,
            Conversation.project_id == ctx.project.id,
            Conversation.created_by == ctx.user.id,
            Conversation.archived_at.is_(None),
        ))
        .where(*_visible(ctx, work_id))
        .order_by(Memory.pinned.desc(), Memory.updated_at.desc(), Memory.id)
        .limit(MAX_NOTES)
    )
    return [
        {
            **{key: getattr(row, key) for key in (
                "id", "title", "content", "pinned", "revision", "updated_at",
                "work_id", "source_message_id",
            )},
            "automatic": bool(row.capture_key),
            "paused": bool((row.retrieval or {}).get("paused")),
            "aliases": (row.retrieval or {}).get("aliases", []),
            "source": {"conversation_id": chat_id, "ordinal": ordinal} if chat_id else None,
        }
        for row, chat_id, ordinal in db.execute(query)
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


def lock_owner(db, ctx):
    # Serialize only this user's memory writes, never model or media execution.
    db.execute(
        text("SELECT pg_advisory_xact_lock(91359, hashtext(:owner))"),
        {"owner": f"{ctx.project.id}:{ctx.user.id}"},
    )


def mutate(db, ctx, data, *, capture_key=None, retrieval=None):
    require(ctx.role, "agent.run")
    fingerprint = hashlib.sha256(
        json.dumps(data.model_dump(mode="json"), sort_keys=True).encode()
    ).hexdigest()
    lock_owner(db, ctx)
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
    source_id = row.source_message_id
    changed_text = isinstance(data, Save) and bool(data.id) and (
        row.content != data.content or row.title != data.title or row.work_id != data.work_id
    )
    if isinstance(data, Availability):
        row.retrieval = {**(row.retrieval or {}), "paused": data.action == "pause"}
        row.revision = revision
    elif isinstance(data, Save):
        _validate_save(db, ctx, data)
        if retrieval is not None:
            row.retrieval = retrieval
        elif changed_text:
            row.retrieval = {"paused": bool((row.retrieval or {}).get("paused"))}
        if data.aliases is not None:
            terms = list(dict.fromkeys(data.aliases))
            row.retrieval = {**(row.retrieval or {}), "aliases": terms, "index": " ".join(terms)}
        row.title, row.content, row.pinned = data.title, data.content, data.pinned
        row.capture_key = capture_key if not data.pinned else None
        row.work_id, row.source_message_id, row.revision = (
            data.work_id,
            data.source_message_id,
            revision,
        )
        db.add(row)
    else:
        db.delete(row)
    if source_id and (
        data.action in {"forget", "pause"} or changed_text
        or (isinstance(data, Save) and data.source_message_id != source_id)
    ):
        # Preserve the transcript. Do not re-inject a deleted or superseded
        # preference through another conversation.
        db.execute(
            update(ConversationMessage)
            .where(ConversationMessage.id == source_id)
            .values(
                context=ConversationMessage.context.op("-")("memory_hint")
                .op("-")("dialogue_decision").concat({"exclude_recall": True}),
                recall_text=None,
            )
            .execution_options(synchronize_session=False)
        )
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
    # A coordinator goal can be 8,000 characters. Sample distinct terms across
    # the whole instruction while keeping a fixed bound on SQL expressions.
    words = re.findall(r"[a-z0-9_-]{2,40}|[\u3400-\u9fff]{2,}", goal.lower()[:8000])
    terms = []
    for word in words:
        if len(word) > 2 and word[0] >= "\u3400":
            terms.extend(word[i : i + 2] for i in range(len(word) - 1))
        else:
            terms.append(word)
    unique = list(dict.fromkeys(terms))
    if len(unique) <= 12:
        return unique
    return [unique[i * (len(unique) - 1) // 11] for i in range(12)]


def _phrases(goal):
    # Text in quotation marks is a retrieval hint, never an authorization.
    values = re.findall(r'[“「『《"]([^”」』》"\n]{1,72})[”」』》"]', goal.lower()[:8000])
    return list(dict.fromkeys(s.strip() for s in values if s.strip()))[-4:]


def recall(db, ctx, run, goal, selected=(), *, sources=()):
    if not enabled(run) or ctx.user.id != run.created_by or ctx.project.id != run.project_id:
        return []
    return for_author(db, ctx, run.work_id, goal, selected=selected, sources=sources)


def for_author(db, ctx, work_id, goal, *, selected=(), sources=()):
    """Use only for a private conversation after checking the author's memory setting."""
    return _ranked(db, ctx, work_id, goal, selected=selected, sources=sources)


def _ranked(
    db, ctx, work_id, query, *, selected=(), search=False, sources=(), probe=False, related=(),
    offset=0, page=False,
):
    # Only the original note may reach the prompt. Aliases broaden retrieval,
    # including for media briefs, without sending a user's memory to another provider.
    value = func.lower(
        Memory.title + " " + Memory.content + " "
        + func.coalesce(Memory.retrieval["index"].astext, "")
    )
    needle = query[:8000].replace("\x00", " ").lower()
    terms = _terms(needle)
    if not search:
        terms = [t for t in terms if t not in {
            "上次", "一次", "之前", "以后", "一个", "这个", "一下", "怎么", "请问",
            "需要", "可以", "记得", "what", "the", "to", "for", "of", "is", "and", "in",
        }]
    matches = [func.strpos(value, term) > 0 for term in terms]
    phrases = [func.strpos(value, phrase) > 0 for phrase in _phrases(needle)]
    expansions = [
        func.strpos(value, phrase.lower()) > 0 for phrase in dict.fromkeys(related)
        if phrase.strip() and "\x00" not in phrase
    ]
    # An exact name late in a long brief outranks generic words repeated in
    # earlier notes. Restrict ownership and work before selecting any content.
    named = func.strpos(needle, func.lower(Memory.title)) > 0
    if len(needle) > 1:
        named = named & (func.length(Memory.title) > 1)
    statement = select(Memory.id).where(*_active(ctx, work_id))
    if search:
        if needle:
            statement = statement.where(or_(named, *phrases, *matches, *expansions))
        else:
            # A deliberate browse is useful when there is no shared vocabulary.
            # Pinned notes are already present in every enabled prompt.
            statement = statement.where(Memory.pinned.is_(False))
    else:
        filters = [Memory.pinned, named, *phrases, *matches]
        if selected:
            filters.append(Memory.id.in_(selected))
        if sources:
            filters.append(Memory.source_message_id.in_(sources))
        statement = statement.where(or_(*filters))
        if probe:
            return db.scalar(statement.limit(1)) is not None
        statement = statement.add_columns(
            Memory.revision, Memory.work_id, Memory.title, Memory.content,
            Memory.pinned, Memory.source_message_id, Memory.capture_key,
        ).order_by(Memory.pinned.desc())
        if selected:
            statement = statement.order_by(Memory.id.in_(selected).desc())
    statement = statement.order_by(named.desc())
    for group in (phrases, expansions, matches):
        if group:
            score = sum((case((match, 1), else_=0) for match in group), start=0)
            statement = statement.order_by(score.desc())
    statement = statement.order_by(
        Memory.work_id.is_not(None).desc(), Memory.updated_at.desc(), Memory.id
    )
    if search:
        window = statement.offset(offset).limit(MAX_RECALL - MAX_PINS + int(page))
        return [{"id": str(key)} for key in db.scalars(window)]
    statement = statement.limit(MAX_RECALL)
    return [
        {
            "id": str(row.id),
            "revision": row.revision,
            "scope": "work" if row.work_id else "project",
            "title": row.title,
            "content": row.content,
            "pinned": row.pinned,
            "automatic": bool(row.capture_key),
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
        .where(*_active(ctx, run.work_id), tuple_(Memory.id, Memory.revision).in_(keys))
    ) == len(keys)


class Proposal(Note):
    scope: Literal["project", "work"] = "project"


class Search(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    query: str = Field(default="", max_length=100)
    offset: int = Field(default=0, ge=0, lt=MAX_NOTES, exclude_if=lambda n: not n)
    related: list[Annotated[str, Field(min_length=2, max_length=40)]] = Field(
        default_factory=list, max_length=5, exclude_if=lambda items: not items,
    )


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
    notes = _ranked(
        db, ctx, context.work_id, args.query or next(iter(args.related), ""), search=True,
        related=args.related, offset=args.offset, page=True,
    )
    # Use ids only in durable receipts. Hydrate fresh content for the next decision.
    size = MAX_RECALL - MAX_PINS
    result = {"matches": [note["id"] for note in notes[:size]]}
    if len(notes) > size:
        result["next_offset"] = args.offset + size
    return result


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
