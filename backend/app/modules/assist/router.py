"""assist 路由:贯穿式 AI 对话助手(可对任意受支持对象多轮对话改稿)。"""
import uuid

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.deps import ProjectContext, get_project_context
from app.modules.assist import schemas, service
from app.modules.assist.targets import supported_types

router = APIRouter(prefix="/projects/{project_id}/assist", tags=["assist"])


def _chat_out(chat) -> schemas.ChatOut:
    return schemas.ChatOut.model_validate(chat)


@router.get("/targets", response_model=list[str])
def list_supported_targets(ctx: ProjectContext = Depends(get_project_context)):
    """列出当前支持被对话修改的对象类型。"""
    return supported_types()


@router.post("/chats", response_model=schemas.ChatDetailOut)
def create_chat(
    data: schemas.CreateChatIn, reuse: bool = Query(False), ctx: ProjectContext = Depends(get_project_context), db: Session = Depends(get_db, scope="function")
):
    if reuse:
        from sqlalchemy import select
        from app.models.assist import AssistChat
        from app.models.identity import Project
        from app.modules.assist.targets import get_adapter
        get_adapter(data.target_type).read(db, ctx.project.id, data.target_id)
        db.scalar(select(Project).where(Project.id == ctx.project.id).with_for_update())
        latest = db.scalar(select(AssistChat).where(
            AssistChat.project_id == ctx.project.id, AssistChat.target_type == data.target_type,
            AssistChat.target_id == data.target_id,
        ).order_by(AssistChat.created_at.desc()).limit(1))
        chat = latest or service.create_chat(db, ctx, data)
    else:
        chat = service.create_chat(db, ctx, data)
    out = schemas.ChatDetailOut.model_validate(chat)
    out.state = service.get_chat_state(db, ctx.project.id, chat)
    return out


@router.get("/chats", response_model=list[schemas.ChatOut])
def list_chats(
    target_type: str | None = Query(None),
    target_id: uuid.UUID | None = Query(None),
    brief: bool = False,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    if brief:
        from sqlalchemy import select
        from app.models.assist import AssistChat
        stmt = select(AssistChat.id, AssistChat.target_type, AssistChat.target_id, AssistChat.created_at,
                      AssistChat.title, AssistChat.messages[0]["content"].as_string().label("opening")
                      ).where(AssistChat.project_id == ctx.project.id)
        if target_type:
            stmt = stmt.where(AssistChat.target_type == target_type)
        if target_id:
            stmt = stmt.where(AssistChat.target_id == target_id)
        return [dict(row, title=row.title or (row.opening or "")[:60]) for row in db.execute(
            stmt.order_by(AssistChat.created_at.desc())).mappings()]
    return [_chat_out(c) for c in service.list_chats(db, ctx.project.id, target_type, target_id)]


@router.get("/chats/{chat_id}", response_model=schemas.ChatDetailOut)
def get_chat(
    chat_id: uuid.UUID, compact: bool = False, ctx: ProjectContext = Depends(get_project_context), db: Session = Depends(get_db, scope="function")
):
    chat = service._get_chat(db, ctx.project.id, chat_id)
    out = schemas.ChatDetailOut.model_validate(chat)
    state = service.get_chat_state(db, ctx.project.id, chat)
    if compact:
        for message in out.messages:
            if message.proposal:
                message.proposal.preview = None
                if message.proposal.changes:
                    message.proposal.ops = []
        return out
    out.state = state
    return out


@router.post("/chats/{chat_id}/messages", response_model=schemas.SendMessageOut)
def post_message(
    chat_id: uuid.UUID, data: schemas.PostMessageIn,
    ctx: ProjectContext = Depends(get_project_context), db: Session = Depends(get_db, scope="function"),
):
    return service.post_message(db, ctx, chat_id, data)


@router.post("/chats/{chat_id}/messages/{message_id}/apply", response_model=schemas.ApplyOut)
def apply_message(
    chat_id: uuid.UUID, message_id: str,
    ctx: ProjectContext = Depends(get_project_context), db: Session = Depends(get_db, scope="function"),
):
    return service.apply_message(db, ctx, chat_id, message_id)


@router.post("/chats/{chat_id}/messages/{message_id}/undo", response_model=schemas.ApplyOut)
def undo_message(chat_id: uuid.UUID, message_id: str, ctx: ProjectContext = Depends(get_project_context),
                 db: Session = Depends(get_db, scope="function")):
    return service.undo_message(db, ctx, chat_id, message_id)
