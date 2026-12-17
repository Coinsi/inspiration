"""User-owned message search. Read bounded excerpts, never entire conversation rows."""

import re
import uuid
from datetime import datetime

from sqlalchemy import (
    Text,
    and_,
    case,
    func,
    literal,
    literal_column,
    or_,
    select,
    true,
    type_coerce,
)
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.orm import aliased

from app.models.conversation import Conversation as Chat
from app.models.conversation import ConversationMessage as Message
from app.modules.harness.memory import SECRET


def _index():
    # Must match ix_conversation_message_recall, including SQL constants.
    value = (
        Message.content
        + literal_column("' '")
        + func.coalesce(Message.recall_text, literal_column("''"))
    )
    return type_coerce(
        func.string_to_array(func.lower(value), literal_column("NULL::text")), ARRAY(Text)
    )


def _match(terms):
    # The GIN predicate is only a candidate filter; enforce literal substring
    # matching separately, including punctuation, %, _ and two-character names.
    body, hints = func.lower(Message.content), func.lower(Message.recall_text)
    filters, weights, positions = [], [], []
    for i, term in enumerate(terms):
        pos = func.strpos(body, term)
        hint = func.strpos(hints, term) > 0
        gram = list(dict.fromkeys(term))
        filters.append(and_(_index().contains(gram), or_(pos > 0, hint)))
        weights.append(case((pos > 0, 8 if not i else 3), (hint, 4 if not i else 2), else_=0))
        positions.append(func.nullif(pos, 0))
    return or_(*filters), sum(weights), func.coalesce(*positions, 1)


def _terms(values):
    return list(
        dict.fromkeys(
            v.strip().lower().replace("\x00", "")[:120]
            for v in values
            if v and v.strip("\x00 \n\t")
        )
    )[:6]


def _where(ctx, archived=False):
    return (
        Chat.project_id == ctx.project.id,
        Chat.created_by == ctx.user.id,
        Chat.archived_at.is_not(None) if archived else Chat.archived_at.is_(None),
    )


def _snippet(term, position):
    # Keep a matched attachment name visible even when the message has no text.
    body = func.substr(Message.content, func.greatest(1, position - 30), 150)
    hint = func.substr(
        Message.recall_text,
        func.greatest(1, func.strpos(func.lower(Message.recall_text), term) - 30),
        150,
    )
    return case((func.strpos(func.lower(Message.content), term) > 0, body), else_=hint)


def search_page(db, ctx, conversation_id, query, before, archived):
    """A keyset cursor lets the reader walk every occurrence without offset scans."""
    terms = _terms([query])
    if not terms:
        return {"items": [], "before": None}
    match, _, position = _match(terms)
    stmt = (
        select(
            Message.id,
            Message.ordinal,
            Message.role,
            Message.created_at,
            _snippet(terms[0], position).label("excerpt"),
        )
        .join(Chat, Chat.id == Message.conversation_id)
        .where(*_where(ctx, archived), Chat.id == conversation_id, match)
        .order_by(Message.ordinal.desc())
        .limit(13)
    )
    if before is not None:
        stmt = stmt.where(Message.ordinal < before)
    rows = db.execute(stmt).mappings().all()
    return {"items": rows[:12], "before": rows[11]["ordinal"] if len(rows) > 12 else None}


def matching_chat(query):
    terms = _terms([query])
    if not terms:
        return None
    match, _, _ = _match(terms)
    return select(1).where(Message.conversation_id == Chat.id, match).correlate(Chat).exists()


def list_matches(query, page):
    """Top hit per thread, using the ordinal index for common terms."""
    terms = _terms([query])
    if not terms:
        return None
    match, _, position = _match(terms)
    # Stop counting after 100. The detail cursor still reaches every match.
    hits = (
        select(Message.ordinal)
        .where(Message.conversation_id == page.id, match)
        .order_by(Message.ordinal.desc())
        .limit(101)
        .correlate(page)
        .subquery()
    )
    group = select(
        func.max(hits.c.ordinal).label("latest"), func.count().label("matches")
    ).subquery()
    return (
        select(
            Message.id.label("match_id"),
            Message.ordinal.label("match_ordinal"),
            _snippet(terms[0], position).label("excerpt"),
            group.c.matches,
        )
        .join(group, Message.ordinal == group.c.latest)
        .where(Message.conversation_id == page.id)
        .correlate(page)
        .lateral()
    )


def evidence_names(message):
    names = []
    data = message.context or {}
    for key in ("project_files", "attachments", "references", "outputs"):
        for item in (data.get(key) or [])[:16]:
            if isinstance(item, dict) and (name := item.get("name") or item.get("filename")):
                names.append(str(name)[:80])
    return list(dict.fromkeys(names))[:8]


def hints(message):
    return " · ".join(evidence_names(message))[:480] or None


def _safe_line(value, limit):
    text = " ".join((value or "").split())
    if not text or SECRET.search(text):
        return ""
    if len(text) <= limit:
        return text
    return text[: limit * 2 // 3] + "…" + text[-(limit // 3) :]


def rollup(chat, rows, snapshot, *, db=None):
    """Bounded, incremental handoff. Keep source ordinals so originals remain addressable."""
    previous = chat.rollup or {}
    through = previous.get("through", 0)
    # Never summarize a live turn, or duplicate the recent, verbatim window.
    tail = snapshot["messages"][-8:]
    before = min((item["ordinal"] for item in tail), default=rows[-1].ordinal + 1 if rows else 1)
    items = list(previous.get("items", []))
    pending = set(previous.get("pending", []))
    by_ordinal = {row.ordinal: row for row in rows}
    # Old threads created before the rolling summary existed still need their
    # opening exchange. Read it and recheck older decisions in ONE bounded query.
    check = {item["ordinal"] for item in items}
    check.update(n for key in pending for n in (key, key + 1))
    if not previous and rows and rows[0].ordinal > 1:
        check.update((1, 2))
    if db is not None and (absent := check - by_ordinal.keys()):
        extra = db.execute(
            select(
                Message.ordinal,
                Message.role,
                Message.status,
                Message.recall_text,
                func.left(Message.content, 1200).label("content"),
                func.jsonb_build_object(
                    "exclude_recall",
                    Message.context["exclude_recall"],
                    "memory_hint",
                    Message.context["memory_hint"],
                    "dialogue_decision",
                    Message.context["dialogue_decision"],
                ).label("context"),
            ).where(Message.conversation_id == chat.id, Message.ordinal.in_(absent))
        )
        by_ordinal.update((row.ordinal, row) for row in extra)
    items = [
        item
        for item in items
        if (
            item["ordinal"] not in by_ordinal
            or not (by_ordinal[item["ordinal"]].context or {}).get("exclude_recall")
        )
    ]
    rows = sorted(by_ordinal.values(), key=lambda row: row.ordinal)
    for index, row in enumerate(rows):
        if (
            row.ordinal <= previous.get("through", 0)
            and row.ordinal not in pending
            or row.ordinal >= before
            or row.role != "user"
        ):
            continue
        reply = rows[index + 1] if index + 1 < len(rows) else None
        if not reply or reply.role != "assistant" or reply.ordinal != row.ordinal + 1:
            continue
        if reply.ordinal >= before:
            continue
        if reply.status in {"queued", "running", "paused", "needs_review"}:
            pending.add(row.ordinal)
            continue
        pending.discard(row.ordinal)
        through = max(through, reply.ordinal)
        if (row.context or {}).get("exclude_recall") or SECRET.search(row.content):
            continue
        entry = {"ordinal": row.ordinal, "request": _safe_line(row.content, 140)}
        if row.recall_text:
            entry["topics"] = _safe_line(row.recall_text, 140)
        if reply.status in {"completed", "succeeded"}:
            if answer := _safe_line(reply.content, 134):
                entry["reply_excerpt"] = answer
            if names := evidence_names(reply):
                entry["outputs"] = names[:3]
        else:
            entry["status"] = reply.status
        if (row.context or {}).get("memory_hint"):
            entry["preference_mentioned"] = True
        if decision := (row.context or {}).get("dialogue_decision"):
            entry["decision"] = decision
        items.append(entry)
    if through or pending or previous:
        items.sort(key=lambda item: item["ordinal"])
        retained = {
            item["ordinal"]: item
            for item in [
                *items[:1],
                *[x for x in items if x.get("preference_mentioned")][-3:],
                *[x for x in items if x.get("decision")][-4:],
                *items[-8:],
            ]
        }
        chat.rollup = {
            "through": through,
            "items": [retained[k] for k in sorted(retained)],
            "pending": sorted(pending)[-6:],
        }
    return (chat.rollup or {}).get("items", [])


def cues(goal):
    """Small, bounded first pass. More nuanced paraphrases come from the model."""
    terms = re.findall(r'[“「『《"]([^”」』》"\n]{2,60})[”」』》"]', goal)
    terms.extend(re.findall(r"[a-zA-Z0-9][a-zA-Z0-9_-]{2,48}", goal))
    clean = re.sub(
        r"我们|咱们|还记得|你记得|帮我|上次|上回|之前|以前|刚才|那个|这个|那次|"
        r"一下|聊天|对话|历史|当时|最后|最终|后来|到底|为什么|怎么|什么|哪个|"
        r"多少|哪些|接下来|接着|继续|请问|可以|是不是|用的|说过|提过|方案|问题|"
        r"要求|决定|确定|定的|确认|这个项目|现在|当初|[的了是在和呢吗呀把先要有还]",
        " ",
        goal[:500],
    )
    for word in re.findall(r"[\u3400-\u9fff]{2,}", clean):
        if len(word) <= 10:
            terms.append(word)
        if len(word) >= 4:
            terms.extend([word[:2], word[-2:]])
    return _terms(terms)


def _prefer_recent(statement, ctx, chat_id, work_id, across, first, size):
    """Use recent exact hits when sufficient. Otherwise rank the entire scoped history."""
    chats = select(Chat.id).where(*_where(ctx))
    if across:
        chats = chats.where(or_(Chat.work_id.is_(None), Chat.work_id == work_id))
    else:
        chats = chats.where(Chat.id == chat_id)
    chats = chats.order_by(Chat.updated_at.desc(), Chat.id).limit(8).cte()
    tail = (
        select(Message.id)
        .where(Message.conversation_id == chats.c.id)
        .order_by(Message.ordinal.desc())
        .limit(48)
        .correlate(chats)
        .lateral()
    )
    recent_ids = select(tail.c.id).select_from(chats).join(tail, true())
    recent = (
        statement.where(
            Message.id.in_(recent_ids), func.strpos(func.lower(Message.content), first) > 0
        )
        .limit(size)
        .cte()
    )
    enough = select(func.count()).select_from(recent).scalar_subquery() >= size
    return select(recent).where(enough).union_all(statement.where(~enough).limit(size))


def excerpts(
    db,
    ctx,
    *,
    chat_id,
    work_id,
    end,
    cutoff: datetime,
    terms,
    across=False,
    target=None,
    before=None,
    ordinal=None,
    offset=0,
    size=6,
    role=None,
    since=None,
    until=None,
    skip=0,
    picked=None,
):
    """The active turn is the upper boundary even after a delayed/retried decision."""
    terms = _terms(terms)
    if not terms and ordinal is None and not target:
        return []
    current = Message.conversation_id == chat_id
    allowed = and_(current, Message.ordinal < end)
    if across or picked is not None:
        # A private turn opted out of memory must not reappear through its assistant reply.
        def private_turn(user):
            return or_(
                user.context["exclude_recall"].astext == "true",
                and_(
                    ~current,
                    or_(
                        user.context["private_turn"].astext == "true",
                        user.context["agent_options"]["use_memory"].astext == "false",
                        user.context["agent_options"]["use_history"].astext == "false",
                    ),
                ),
            )

        user = aliased(Message)
        opt_out = (
            select(1)
            .select_from(user)
            .where(
                user.conversation_id == Message.conversation_id,
                user.request_key == Message.request_key,
                user.role == "user",
                private_turn(user),
            )
            .correlate(Message)
            .exists()
        )
        if across:
            allowed = or_(
                allowed,
                and_(
                    ~current,
                    Message.created_at < cutoff,
                    or_(Chat.work_id.is_(None), Chat.work_id == work_id),
                ),
            )
        allowed = and_(
            allowed,
            case((Message.role == "user", private_turn(Message).is_not(True)), else_=~opt_out),
        )
    match, score, position = _match(terms) if terms else (True, None, None)
    start = offset + 1 if ordinal is not None else func.greatest(1, position - 100) if terms else 1
    length = 2600 if ordinal is not None else 380
    stmt = (
        select(
            Message.id,
            Message.ordinal,
            Message.conversation_id,
            Message.role,
            Message.status,
            Message.created_at,
            Chat.title,
            func.substr(Message.content, start, length).label("excerpt"),
            func.length(Message.content).label("length"),
            literal(offset).label("offset")
            if isinstance(start, int)
            else (start - 1).label("offset"),
        )
        .join(Chat, Chat.id == Message.conversation_id)
        .where(
            *_where(ctx),
            allowed,
            match,
            Message.role.in_(("assistant", "user")),
            Message.status.in_(("completed", "succeeded")),
        )
    )
    if picked:
        stmt = stmt.where(Message.id.in_(picked))
    if target:
        stmt = stmt.where(Message.conversation_id == target)
    if ordinal is not None:
        stmt = stmt.where(Message.ordinal == ordinal)
    elif before:
        stmt = stmt.where(Message.ordinal < before)
    if since:
        stmt = stmt.where(Message.created_at >= since)
    if until:
        stmt = stmt.where(Message.created_at < until)
    if role:
        stmt = stmt.where(Message.role == role)
    if terms:
        stmt = stmt.order_by(score.desc(), current.desc())
    # Paired messages can have identical timestamps. The conversation and
    # ordinal form a unique order that also keeps the reply ahead of the request.
    stmt = stmt.order_by(Message.created_at.desc(), Message.conversation_id, Message.ordinal.desc())
    result = []
    query = stmt.offset(skip).limit(size)
    if picked == [] and terms and not skip:
        query = _prefer_recent(stmt, ctx, chat_id, work_id, across, terms[0], size)
    for row in db.execute(query):
        if SECRET.search(row.excerpt):
            continue
        start_at = row.offset
        result.append(
            {
                "conversation_id": str(row.conversation_id),
                "title": row.title,
                "id": str(row.id),
                "ordinal": row.ordinal,
                "role": row.role,
                "created_at": row.created_at.isoformat(),
                "text": row.excerpt,
                "offset": start_at,
                "next_text_offset": (start_at + length if start_at + length < row.length else None),
            }
        )
    return result


def briefing(db, ctx, run, task, bundle, packet):
    """Never persist private text from another conversation in a run snapshot."""
    turn = run.context.get("dialogue")
    if (
        not turn
        or not run.conversation_id
        or task.parent_id
        or ctx.user.id != run.created_by
        or ctx.project.id != run.project_id
    ):
        return
    visible = {m.get("ordinal") for m in bundle.get("history", [])}
    digest = [item for item in turn.get("digest", []) if item["ordinal"] not in visible]
    if digest:
        packet["conversation_digest"] = digest
    memory_on = bool(run.context.get("use_memory"))
    across = bool(memory_on and run.context.get("use_history"))
    packet["history_scope"] = "project" if across else "current"
    if across or digest:
        packet["earlier_messages"] = "production.read_history"
    if (
        turn.get("can_learn")
        and run.context.get("auto_memory")
        and memory_on
        and not run.context.get("side_for")
    ):
        packet["record_preferences"] = True
    # Explicitly quoted requests still use history, never a source of new permissions.
    if (not across and not digest and not run.context.get("history_truncated")) or (
        run.context.get("project_files") and not digest and not run.context.get("history_truncated")
    ):
        return
    goal = task.goal
    if SECRET.search(goal):
        return
    terms = cues(goal)
    if not terms:
        return
    key = str(turn["message_id"])
    cached = run.context.get("recall_matches", {})
    picked = cached.get("ids") if cached.get("turn") == key else None
    if picked == []:
        return
    hits = excerpts(
        db,
        ctx,
        chat_id=run.conversation_id,
        work_id=run.work_id,
        end=min([turn["ordinal"], *[o for o in visible if isinstance(o, int)]]),
        cutoff=datetime.fromisoformat(turn["at"]),
        terms=terms,
        across=across,
        size=4,
        picked=[uuid.UUID(item) for item in picked] if picked else [],
    )
    if picked is None:
        run.context = {
            **run.context,
            "recall_matches": {"turn": key, "ids": [hit["id"] for hit in hits]},
        }
    if hits:
        packet["related_messages"] = hits
