"""assist 业务:会话管理 + 提议(对话→ops)+ 应用(落库+版本快照)。"""
import uuid
from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

from app.adapters.contracts import assist_registry
from app.adapters.assist.streaming import progress
from app.core import audit
from app.core.deps import ProjectContext
from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.models.assist import AssistChat
from app.modules.assist import schemas
from app.modules.assist.targets import OpError, get_adapter
from app.modules.narrative.service import _llm_config  # 复用项目 LLM 配置选择

# 确保引擎注册
import app.adapters.assist  # noqa: E402,F401


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _engine(db: Session, project_id: uuid.UUID, name: str | None, model_provider: str | None = None, user_id=None):
    if name == "mock":
        return assist_registry.create("mock")
    if model_provider:
        from app.modules.generation.channels import selected_llm
        pc = selected_llm(db, project_id, model_provider, user_id=user_id)
    else:
        pc = _llm_config(db, project_id, user_id=user_id)
    if pc is None:
        raise CapabilityUnsupported(msg('assist.connectATextModelInModelServicesOrSelect'))
    chosen = name or "cloud_llm"
    kwargs = {}
    if chosen == "cloud_llm" and pc is not None:
        from app.core.crypto import decrypt

        kwargs = {
            "base_url": pc.endpoint,
            "api_key": decrypt(pc.credentials_encrypted),
            "model": (pc.config or {}).get("model"),
            "sdk_provider": (pc.config or {}).get("sdk_provider", "openai"),
        }
    return assist_registry.create(chosen, **kwargs)


def _get_chat(db: Session, ctx: ProjectContext, chat_id: uuid.UUID) -> AssistChat:
    c = db.get(AssistChat, chat_id)
    if c is None or c.project_id != ctx.project.id or c.created_by != ctx.user.id:
        raise NotFound(msg('assist.theConversationDoesNotExist'))
    return c


def create_chat(db: Session, ctx: ProjectContext, data: schemas.CreateChatIn) -> AssistChat:
    adapter = get_adapter(data.target_type)  # 校验类型受支持
    # 校验目标对象存在(并可读)
    adapter.read(db, ctx.project.id, data.target_id)
    c = AssistChat(
        project_id=ctx.project.id,
        target_type=data.target_type,
        target_id=data.target_id,
        title=data.title,
        messages=[],
        created_by=ctx.user.id,
    )
    db.add(c)
    db.flush()
    return c


def list_chats(
    db: Session, ctx: ProjectContext,
    target_type: str | None = None, target_id: uuid.UUID | None = None,
) -> list[AssistChat]:
    stmt = select(AssistChat).where(
        AssistChat.project_id == ctx.project.id, AssistChat.created_by == ctx.user.id
    )
    if target_type:
        stmt = stmt.where(AssistChat.target_type == target_type)
    if target_id:
        stmt = stmt.where(AssistChat.target_id == target_id)
    return list(db.scalars(stmt.order_by(AssistChat.created_at.desc())))


def get_chat_state(db: Session, project_id: uuid.UUID, chat: AssistChat) -> dict:
    adapter = get_adapter(chat.target_type)
    _obj, state = adapter.read(db, project_id, chat.target_id)
    return state


def _author_notes(db, ctx, chat, goal):
    from app.models.work import CreativeWork
    from app.modules.harness.memory import for_author
    from app.modules.identity.assistant import snapshot

    if not snapshot(db, ctx)["effective"]["use_memory"]:
        return []
    work_id = None
    if chat.target_type == "script":
        work_id = db.scalar(select(CreativeWork.id).where(
            CreativeWork.project_id == ctx.project.id, CreativeWork.script_id == chat.target_id,
        ))
    return [
        {"title": note["title"], "content": note["content"]}
        for note in for_author(db, ctx, work_id, goal)
    ]


def post_message(
    db: Session, ctx: ProjectContext, chat_id: uuid.UUID, data: schemas.PostMessageIn, *, turn=None
) -> dict:
    """Prepare a private turn, release worker locks, then validate and save one proposal."""
    chat = _get_chat(db, ctx, chat_id)
    adapter = get_adapter(chat.target_type)
    obj, state = adapter.read(db, ctx.project.id, chat.target_id)
    from app.modules.narrative.tool_tasks import fingerprint
    history = chat.messages or []
    revision = fingerprint({"state": state, "messages": history})
    if turn and revision != turn.revision:
        raise Conflict(msg("narrative.theContentHasChangedPleaseInitiateAgainBasedOn"))
    base_revision = fingerprint(state)
    from app.core.permissions import require
    from app.modules.assist import writing
    require(ctx.role, adapter.edit_action)
    context, scope, label, sources = state, {}, "", []
    if chat.target_type in {"script", "chapter"}:
        context, scope, label, sources = writing.prepare(db, ctx.project.id, chat.target_type, obj, state, data.focus, read_only=data.read_only)
    elif data.focus:
        raise Conflict(msg('assist.thisObjectHasNoTextSelected'))

    from app.modules.skill.service import compose
    from app.modules.identity.preferences import guide
    instruction, skill_refs = compose(
        db, ctx.project.id, data.skills, guide(db, ctx.project.id, data.content, "assistant"),
        actor_id=ctx.user.id,
    )
    notes = _author_notes(db, ctx, chat, data.content)
    if notes:
        context = {**context, "creative_memory": notes}
    engine = _engine(db, ctx.project.id, data.engine, data.model_provider, ctx.user.id)
    if turn:
        turn.bind_skills(skill_refs)
        # Only the worker's read-only preparation transaction is released here.
        # Do not hold a connection or block stop controls across model calls.
        db.commit()
    with progress(turn.delta if turn else None, min_interval=0.12):
        if data.read_only:
            context = writing.read_long_manuscript(
                engine, context, instruction, on_part=turn.reading if turn else None
            )
        if turn:
            turn.writing()
        proposal = engine.propose(
            object_desc=adapter.object_desc,
            ops_help=("只在 reply 中回答问题或给出大纲，ops 必须为空。" if data.read_only
                      else writing.PASSAGE_HELP if scope.get("passage") else adapter.ops_help),
            state=context,
            history=history,
            instruction=instruction,
        )

    if turn:
        ctx = turn.finish(db)
    require(ctx.role, adapter.edit_action)
    db.refresh(chat, with_for_update=True)
    db.refresh(obj, with_for_update=True)
    _, current = adapter.read(db, ctx.project.id, chat.target_id)
    if fingerprint({"state": current, "messages": chat.messages or []}) != revision:
        raise Conflict(msg("narrative.theContentHasChangedPleaseInitiateAgainBasedOn"))

    # dry-run 预览:提议可应用才给 preview;不可应用则转为澄清,避免脏提议
    preview = None
    ops = proposal.ops if not proposal.needs_clarification and not data.read_only else []
    reply = proposal.reply
    changes = []
    if ops:
        try:
            ops, changes = writing.resolve(ops, scope)
            if ops:
                preview = adapter.apply(db, ctx, chat.target_id, ops, dry_run=True)["state"]
                changes = changes or writing.describe(state, preview, ops)
        except OpError as e:
            reply = (reply + f"(无法自动应用:{e})").strip()
            ops = []
            proposal.needs_clarification = True

    user_msg = {"id": uuid.uuid4().hex, "role": "user", "content": data.content, "created_at": _now(), "skills": skill_refs, "scope_label": label}
    asst_msg = {
        # Keep the live answer mounted when the committed history replaces its draft.
        "id": turn.task_id.hex if turn else uuid.uuid4().hex,
        "role": "assistant",
        "content": reply,
        "scope_label": label,
        "sources": sources,
        "created_at": _now(),
        "proposal": {
            "base_revision": base_revision,
            "summary": proposal.summary,
            "ops": ops,
            "needs_clarification": proposal.needs_clarification,
            "preview": preview,
            "changes": changes,
            "applied_at": None,
        },
    }
    chat.messages = list(chat.messages or []) + [user_msg, asst_msg]
    flag_modified(chat, "messages")  # 确保 JSONB 变更被持久化
    audit.record(db, action="assist.message", user_id=ctx.user.id, project_id=ctx.project.id,
                 target_type=chat.target_type, target_id=chat.target_id,
                 detail={"chat_id": str(chat.id), "engine": engine.name, "ops": len(ops)})
    db.flush()
    return {"chat_id": chat.id, "message": asst_msg}


def apply_message(
    db: Session, ctx: ProjectContext, chat_id: uuid.UUID, message_id: str
) -> dict:
    """应用某条助手消息里的修改提议:落库 + 版本快照,标记已应用。"""
    chat = _get_chat(db, ctx, chat_id)
    db.refresh(chat, with_for_update=True)
    msgs = list(chat.messages or [])
    target = next((m for m in msgs if m.get("id") == message_id and m.get("role") == "assistant"), None)
    if target is None:
        raise NotFound(msg('assist.theMessageDoesNotExist'))
    proposal = target.get("proposal") or {}
    if proposal.get("applied_at"):
        raise Conflict(msg('assist.thisModificationHasBeenAppliedPleaseDoNotApplyIt'))
    ops = proposal.get("ops") or []
    if not ops:
        raise Conflict(msg('assist.thisMessageDoesNotHaveAnyApplicableModifications'))

    adapter = get_adapter(chat.target_type)
    # 按目标对象类型校验写权限(script→narrative.edit / shot→shot.edit / asset→asset.edit …)
    from app.core.permissions import require

    require(ctx.role, adapter.edit_action)
    from app.modules.narrative.tool_tasks import fingerprint
    obj, _ = adapter.read(db, ctx.project.id, chat.target_id)
    if chat.target_type == "scene" and obj.script_position is not None:
        from app.models.narrative import Script
        db.refresh(db.get(Script, obj.script_id), with_for_update=True)
    db.refresh(obj, with_for_update=True)
    _, current = adapter.read(db, ctx.project.id, chat.target_id)
    if proposal.get("base_revision") != fingerprint(current):
        raise Conflict(msg('assist.theObjectHasBeenModifiedOrIsRecommendedForAn'))
    try:
        result = adapter.apply(db, ctx, chat.target_id, ops, dry_run=False)
    except OpError as e:
        raise Conflict(msg('assist.applicationFailedE', e=e)) from e

    if hasattr(adapter, "write_state"):
        proposal["undo_state"] = current
        proposal["applied_revision"] = fingerprint(result["state"])
        proposal["can_undo"] = True
    proposal["applied_at"] = _now()
    proposal["version_id"] = result.get("version_id")
    target["proposal"] = proposal
    chat.messages = msgs
    flag_modified(chat, "messages")  # 确保 JSONB 变更被持久化
    audit.record(db, action="assist.apply", user_id=ctx.user.id, project_id=ctx.project.id,
                 target_type=chat.target_type, target_id=chat.target_id,
                 detail={"chat_id": str(chat.id), "message_id": message_id, "version_id": result.get("version_id")})
    db.flush()
    return {"applied": True, "state": result.get("state"), "version_id": result.get("version_id")}


def undo_message(db, ctx, chat_id, message_id):
    from app.core.permissions import require
    from app.modules.narrative.tool_tasks import fingerprint
    chat = _get_chat(db, ctx, chat_id)
    db.refresh(chat, with_for_update=True)
    adapter = get_adapter(chat.target_type)
    require(ctx.role, adapter.edit_action)
    message = next((m for m in chat.messages if m.get("id") == message_id), None)
    proposal = (message or {}).get("proposal") or {}
    if not proposal.get("can_undo") or not hasattr(adapter, "write_state"):
        raise Conflict(msg('assist.thisSuggestionCannotBeUndoneAtThisTime'))
    obj, _ = adapter.read(db, ctx.project.id, chat.target_id)
    db.refresh(obj, with_for_update=True)
    _, current = adapter.read(db, ctx.project.id, chat.target_id)
    if fingerprint(current) != proposal["applied_revision"]:
        raise Conflict(msg('assist.afterAdoptionThereWereFurtherChangesToTheText'))
    result = adapter.write_state(db, ctx, obj, proposal.pop("undo_state"))
    proposal.update(can_undo=False, undone_at=_now())
    flag_modified(chat, "messages")
    audit.record(db, action="assist.undo", user_id=ctx.user.id, project_id=ctx.project.id,
                 target_type=chat.target_type, target_id=chat.target_id, detail={"message_id": message_id})
    db.flush()
    return {"applied": True, **result}
