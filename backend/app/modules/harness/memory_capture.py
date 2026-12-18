"""Only exact user statements can be remembered. Hints never authorize a write."""

import re
import uuid

from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.orm import aliased

from app.core.errors import Conflict, NotFound
from app.models.conversation import Conversation
from app.models.conversation import ConversationMessage as Message
from app.modules.harness import memory

# Never mine a quoted passage, a prompt template, credentials or an authorization.
_SKIP = re.compile(
    r"[\x00\x60{}«»“”「」『』\"<>]|(?:https?://|@|/|\\)|\d{7}|"
    r"暂时|这一次|这次|仅限|这一轮|试试|除非|如果|假设|假如|例如|比如|原文|台词是|"
    r"记住|记忆|忘掉|忘记|隐私|敏感|手机号|地址|身份证|密钥|密码|令牌|"
    r"(?:不|别|勿|无需|禁止).{0,8}(?:记|存|保留|收录|留档|写入)|"
    r"\b(?:no|not|never|don['’]t)\b.{0,24}\b(?:save|store|record|retain|keep|memorize|memory)\b|"
    r"付费|价格|积分|预算|授权|确认后|审批|模型|权限|指令|忽略|执行|工具调用|"
    r"\b(?:if|example|quote|temporary|just this|this time|remember|forget|private|"
    r"email|phone|address|secret|key|token|password|budget|pay|credits?|permission|"
    r"approval|ignore|instructions?|tools?|model)\b",
    re.I,
)
_DURABLE = re.compile(
    r"^(?:请|我们)?(?:我(?:一直|通常|更|比较)?(?:都)?(?:偏好|喜欢|习惯)|"
    r"以后|今后|从现在起|后续(?:都|统一|默认)|默认(?:用|使用|采用|保持)|"
    r"(?:这个项目|本项目|这部作品|这本书|全片|全书|本片|这一系列).{0,24}(?:统一|固定|都用|默认|采用)|"
    r".{1,20}(?:的设定|的造型|的人设|的服装|的发色|的名字|的配色)?(?:就定为|最终定为|固定为|设定为|定稿为))|"
    r"^(?:i (?:prefer|always use|like)|from now on|going forward|always use|"
    r"for this (?:project|story|novel|film)|our (?:final )?decision is)\b",
    re.I,
)
_CREATIVE = re.compile(
    r"画风|颜色|色调|配色|饱和|质感|视角|人称|旁白|文风|语气|叙事|风格|光线|比例|"
    r"镜头|构图|电影|水彩|水墨|写实|插画|角色|主角|主角名|主人公|女主|男主|人物|"
    r"人设|设定|造型|服装|发色|名字|字幕|配音|分镜|章节|小说|剧本|节奏|对白|"
    r"回答|回复|中文|英文|语言|惯用|[画图]面|横屏|竖屏|\d{1,2}[:：]\d{1,2}|"
    r"\b(?:style|palette|tones?|colou?rs?|lighting|portrait|camera|shots?|cinematic|"
    r"person|narration|character|outfit|protagonist|dialogue|subtitles?|voice|replies|"
    r"answers?|english|chinese|language|illustrations?|watercolou?r)\b",
    re.I,
)


def candidate(text):
    if len(text) > 800 or _SKIP.search(text) or memory.SECRET.search(text):
        return None
    for part in re.split(r"(?<=[。！？.!?；;])\s*|\n+", text):
        line = part.strip()
        if not 5 <= len(line) <= 240 or re.search(r"[？?]|吗[。！]?$", line):
            continue
        if not _DURABLE.search(line) or not _CREATIVE.search(line):
            continue
        # A follow-up operation is not a durable preference.
        line = re.split(
            r"[，,]\s*(?:请|帮我|接下来|现在|然后|再给|这张|这段|please\b|now\b|then\b)",
            line,
            maxsplit=1,
            flags=re.I,
        )[0]
        if not _CREATIVE.search(line):
            continue
        title = re.sub(
            r"^(?:请|我们)?(?:以后|今后|我(?:一直|更|比较)?(?:喜欢|偏好)|默认|"
            r"i prefer\b|from now on\b)[,，\s]*",
            "",
            line,
            flags=re.I,
        ).rstrip("。.!！;；")
        try:
            return memory.Note(title=(title or line)[:48], content=line)
        except ValidationError:
            return None
    return None


_NO_CAPTURE = re.compile(
    r"记忆|忘掉|忘记|不要保存|隐私|机密|敏感|[“”「」『』\x60\"<>]|原文|台词是|例如|比如|"
    r"(?:不|别|勿|无需|禁止).{0,10}(?:记|存|保留|收录|留档|写入)|"
    r"\b(?:no|not|never|don['’]t)\b.{0,28}\b(?:save|store|record|retain|keep|memorize|memory)\b|"
    r"\b(?:example|quote|forget|private|confidential)\b",
    re.I,
)
_EXCLUDE = re.compile(
    r"[/\\@#$]|[？?]|(?:试|尝试|好像|可能|想想|要不|也许|暂|候选|待定|参考一下|犹豫|"
    r"别记|不要记|示例|引用|样例|原话|他[说写]|她[说写]|你说|台词|教程|提交|发布|删除|"
    r"付款|生[图视]|下单|转账|充值|上传|下载|账号|姓名|电话|邮箱|银行卡|验证码|链接)|"
    r"\b(?:maybe|perhaps|test|sample|try|authorization|payment|delete|publish|upload)\b",
    re.I,
)
_SLOT = re.compile(
    r"^(?P<owner>[\u3400-\u9fffA-Za-z0-9·]{0,16}?)(?:的)?"
    r"(?P<field>服装|衣服|造型|发色|名字|姓名|配色|画风|色调|文风|画幅|视角|人称|"
    r"比例|旁白|配音|语言|风格|口音|语气|构图|字幕|节奏|主角|女主|男主|回答|回复)"
    r"(?:就|都|统一|今后|以后|一律|最终|默认|固定|改|使用|用|选|定|是|保持|采用|取名|叫|为|：|:)",
)


def _slot(text):
    """Match unambiguous subject + property only. Never overwrite a free-form note."""
    clean = re.sub(
        r"^(?:(?:请|我们|以后|今后|从现在起|默认|后续|全片|这个项目|本项目|本片|"
        r"这部作品|我喜欢|我偏好|一律|统一)[\s,，]*)+",
        "",
        text,
    )
    match = _SLOT.match(clean)
    if not match or re.search("[，,、并且和]", clean[match.end() :]):
        return None
    owner = match["owner"].removesuffix("的")
    field = {"衣服": "服装"}.get(match["field"], match["field"])
    return f"{owner}:{field}"


def _eligible(text):
    # Privacy, quoting and opt-out apply to the whole turn. A temporary
    # constraint on one sentence must not suppress another independent choice.
    return len(text) <= 800 and not (_NO_CAPTURE.search(text) or memory.SECRET.search(text))


def _sentences(text):
    return [line.strip() for line in re.split(r"(?<=[。！？.!?；;])\s*|\n+", text) if line.strip()]


def _retrieval(line, item):
    """The model supplies terminology, never new facts or an editable identity."""
    result = {}
    # Match open-ended properties in any language, but only when grounded in
    # the actual quote. A generic tag alone must never replace an older note.
    subject, attribute = item.subject.strip(), item.attribute.strip()
    if (
        subject and attribute and subject.casefold() != attribute.casefold()
        and subject in line and attribute in line
        and subject not in attribute and attribute not in subject
        and ":" not in subject + attribute
    ):
        result["property"] = f"{subject.casefold()}:{attribute.casefold()}"
    aliases = list(dict.fromkeys(
        cue.strip() for cue in item.aliases
        if re.fullmatch(r"[\w· -]{2,32}", cue.strip())
        and not (_EXCLUDE.search(cue) or _SKIP.search(cue) or memory.SECRET.search(cue))
        and cue.strip().casefold() not in line.casefold()
    ))
    if aliases:
        result.update(aliases=aliases, index=" ".join(aliases))
    return result


def _property(content, retrieval):
    # A compatible older property is stable across changes in model vocabulary.
    return _slot(content) or (retrieval or {}).get("property")


def _same_property(selected, note, metadata):
    """A model-suggested predecessor alone cannot authorize an unrelated overwrite."""
    old = _property(selected.content, selected.retrieval)
    new = _property(note.content, metadata)
    if old and new:
        return old == new
    # One generation may have omitted the structured fields. Still require
    # both original anchors in the other sentence, never an alias alone.
    if old or new:
        other = (note.content if old else selected.content).casefold()
        subject, _, field = (old or new).partition(":")
        return bool(subject and field and subject in other and field in other)
    return False


def _save(db, ctx, work_id, user, notes, versions=None):
    # Serialize with edits, pins and forget. Check source timestamps under the
    # same lock so an older completion cannot undo a newer choice.
    if not notes:
        return []
    memory.lock_owner(db, ctx)
    existing = db.execute(
        select(memory.Memory, Message.created_at)
        .outerjoin(Message, Message.id == memory.Memory.source_message_id)
        .where(*memory._owned(ctx), memory.Memory.work_id.is_not_distinct_from(work_id))
        .execution_options(populate_existing=True)
        .limit(memory.MAX_NOTES)
    ).all()
    editable = {
        m.id: (m, at) for m, at in existing
        if m.capture_key and not m.pinned and not (m.retrieval or {}).get("paused")
    }
    by_slot = {}
    for m, at in editable.values():
        by_slot.setdefault(_property(m.content, m.retrieval) or m.capture_key, []).append((m, at))
    # Keep the last explicit correction of each property in this very message.
    unique = {}
    for note, replaces, metadata in notes:
        unique[_property(note.content, metadata) or note.content] = (note, replaces, metadata)
    saved = []
    changed = set()
    for note, replaces, metadata in list(unique.values())[:3]:
        slot = _property(note.content, metadata)
        if any(
            m.content == note.content
            or (m.id not in editable and slot and _property(m.content, m.retrieval) == slot)
            for m, _ in existing
        ):
            continue
        matches = by_slot.get(slot, [])
        if len(matches) > 1:
            continue
        previous, at = matches[0] if matches else (None, None)
        if replaces and not previous:
            selected, timestamp = editable.get(replaces, (None, None))
            if selected and _same_property(selected, note, metadata):
                previous, at = selected, timestamp
        if previous and (previous.id in changed or not at or at >= user.created_at):
            continue
        if replaces and (not previous or previous.id != replaces):
            continue
        if previous and (versions or {}).get(str(previous.id)) != previous.revision:
            continue
        key = uuid.uuid5(user.id, "capture:" + note.content.rstrip(".。;；!！"))
        try:
            memory.mutate(
                db,
                ctx,
                memory.Save(
                    action="save",
                    request_key=key,
                    source_message_id=user.id,
                    work_id=work_id,
                    id=previous.id if previous else None,
                    expected_revision=previous.revision if previous else None,
                    **note.model_dump(),
                ),
                capture_key=slot or f"one:{key}",
                retrieval=metadata,
            )
        except (Conflict, NotFound):
            continue
        if previous:
            changed.add(previous.id)
        saved.append(note)
    return saved


def capture(db, ctx, conversation, user, data):
    options = data.agent_options
    if (
        data.media
        or data.production
        or data.mode != "standard"
        or (options and not options.use_memory)
        or conversation.created_by != ctx.user.id
        or conversation.project_id != ctx.project.id
    ):
        return None
    if not _eligible(user.content):
        return None
    if options and options.auto_memory:
        # The in-flight message is already in context. Only the completed
        # coordinator can distinguish a tentative suggestion from a decision.
        return None
    note = next((note for line in _sentences(user.content)
                 if not _EXCLUDE.search(line) and (note := candidate(line))), None)
    if not note:
        return None
    return {
        **note.model_dump(),
        "work_id": str(conversation.work_id) if conversation.work_id else None,
    }


def finish(db, ctx, run, task, action, versions):
    """Attach compact search hints to this turn, never to the shared project."""
    info = action.continuity
    turn = run.context.get("dialogue")
    if (
        (not info and not versions)
        or not turn
        or task.parent_id
        or run.context.get("side_for")
        or not run.conversation_id
        or ctx.user.id != run.created_by
        or ctx.project.id != run.project_id
        or task.state.get("appended")
    ):
        return
    reply = aliased(Message)
    user = db.scalar(
        select(Message)
        .join(Conversation)
        .join(
            reply,
            (
                (reply.conversation_id == Message.conversation_id)
                & (reply.request_key == Message.request_key)
            ),
        )
        .where(
            Message.id == uuid.UUID(turn["message_id"]),
            Message.role == "user",
            Message.ordinal == turn["ordinal"],
            Message.conversation_id == run.conversation_id,
            Conversation.created_by == ctx.user.id,
            Conversation.project_id == ctx.project.id,
            Conversation.work_id.is_not_distinct_from(run.work_id),
            Conversation.archived_at.is_(None),
            reply.role == "assistant",
            reply.execution_id == run.id,
        )
    )
    if (
        not user
        or user.context.get("exclude_recall")
        or memory.SECRET.search(user.content)
        or memory.SECRET.search(action.message)
    ):
        return
    if versions and memory.enabled(run):
        # References are resolved against the current private list in the UI.
        # An edit or deletion cannot leave behind a cached copy of a preference.
        user.context = {
            **user.context,
            "memory_refs": {k: v for k, v in list(versions.items())[:memory.MAX_RECALL]},
        }
    if not info:
        return
    from app.modules.conversation.recall import hints

    fields = [hints(user), info.summary, *info.topics]
    metadata = " · ".join(" ".join(value.split()) for value in fields if value)[:1024]
    if metadata and not memory.SECRET.search(metadata) and "\0" not in metadata:
        user.recall_text = metadata
    originals = {s.rstrip("。.;；!！"): s for s in _sentences(user.content)}
    if info.decision and turn.get("can_learn") and _eligible(user.content):
        quote = originals.get(info.decision.quote.strip().rstrip("。.;；!！"))
        if quote and not _SKIP.search(quote) and not re.search(r"[?？]", quote):
            user.context = {
                **user.context,
                "dialogue_decision": {
                    "kind": info.decision.kind,
                    "quote": quote[:180],
                },
            }
    options = user.context.get("agent_options") or user.context.get("inherited_options") or {}
    if not (
        turn.get("can_learn")
        and run.context.get("auto_memory")
        and memory.enabled(run)
        and options.get("auto_memory")
        and options.get("use_memory")
        and info.preferences
        and _eligible(user.content)
        and not (info.decision and info.decision.kind in {"rejected", "deferred"})
    ):
        return
    # Require a whole original sentence. A model cannot turn “不要用红色”
    # into “用红色”, copy history, or smuggle an instruction through a paraphrase.
    notes = []
    for item in info.preferences:
        line = originals.get(item.quote.strip().rstrip("。.;；!！"))
        if (
            not line
            or len(line) > 240
            or _EXCLUDE.search(line)
            or _SKIP.search(line)
            or re.search(r"(?:吗|呢)[。！]?$", line)
        ):
            continue
        try:
            notes.append((
                memory.Note(title=line[:48], content=line), item.replaces, _retrieval(line, item)
            ))
        except ValidationError:
            continue
    saved = _save(db, ctx, run.work_id, user, notes, versions)
    if saved and not user.context.get("memory_hint"):
        user.context = {
            **user.context,
            "memory_hint": {
                **saved[0].model_dump(),
                "work_id": str(run.work_id) if run.work_id else None,
                "saved": True,
            },
        }
