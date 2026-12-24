"""assist 路由:贯穿式 AI 对话助手(可对任意受支持对象多轮对话改稿)。"""

import uuid
from functools import partial

from fastapi import APIRouter, Depends, Request
from fastapi.responses import StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.deps import ProjectContext, _bearer, get_project_context
from app.models.assist import AssistChat
from app.modules.assist import schemas, service
from app.modules.assist.targets import supported_types

router = APIRouter(prefix="/projects/{project_id}/assist", tags=["assist"])
DB = Depends(get_db, scope="function")
READ = Depends(get_project_context)
CREDENTIALS = Depends(_bearer)


def _chat_out(chat) -> schemas.ChatOut:
    return schemas.ChatOut.model_validate(chat)


@router.get("/targets", response_model=list[str])
def list_supported_targets(ctx: ProjectContext = READ):
    """列出当前支持被对话修改的对象类型。"""
    return supported_types()


@router.post("/chats", response_model=schemas.ChatDetailOut)
def create_chat(
    data: schemas.CreateChatIn,
    reuse: bool = False,
    compact: bool = False,
    ctx: ProjectContext = READ,
    db: Session = DB,
):
    if reuse:
        from app.models.identity import Project
        from app.modules.assist.targets import get_adapter

        db.scalar(select(Project).where(Project.id == ctx.project.id).with_for_update())
        latest = db.scalar(
            select(AssistChat)
            .where(
                AssistChat.project_id == ctx.project.id,
                AssistChat.created_by == ctx.user.id,
                AssistChat.target_type == data.target_type,
                AssistChat.target_id == data.target_id,
            )
            .order_by(AssistChat.created_at.desc())
            .limit(1)
        )
        if latest and compact:
            get_adapter(data.target_type).read(db, ctx.project.id, data.target_id)
        chat = latest or service.create_chat(db, ctx, data)
    else:
        chat = service.create_chat(db, ctx, data)
    return _detail_out(db, ctx, chat, compact)


@router.get("/chats", response_model=list[schemas.ChatOut])
def list_chats(
    target_type: str | None = None,
    target_id: uuid.UUID | None = None,
    brief: bool = False,
    ctx: ProjectContext = READ,
    db: Session = DB,
):
    if brief:
        stmt = select(
            AssistChat.id,
            AssistChat.target_type,
            AssistChat.target_id,
            AssistChat.created_at,
            AssistChat.title,
            func.left(AssistChat.messages[0]["content"].as_string(), 60).label("opening"),
        ).where(AssistChat.project_id == ctx.project.id, AssistChat.created_by == ctx.user.id)
        if target_type:
            stmt = stmt.where(AssistChat.target_type == target_type)
        if target_id:
            stmt = stmt.where(AssistChat.target_id == target_id)
        return [
            dict(row, title=row.title or row.opening or "")
            for row in db.execute(stmt.order_by(AssistChat.created_at.desc())).mappings()
        ]
    return [_chat_out(c) for c in service.list_chats(db, ctx, target_type, target_id)]


@router.get("/chats/{chat_id}", response_model=schemas.ChatDetailOut)
def get_chat(
    chat_id: uuid.UUID, compact: bool = False, ctx: ProjectContext = READ, db: Session = DB
):
    return _detail_out(db, ctx, service._get_chat(db, ctx, chat_id), compact)


def _detail_out(db, ctx, chat, compact):
    out = schemas.ChatDetailOut.model_validate(chat)
    if compact:
        for message in out.messages:
            if message.proposal:
                message.proposal.preview = None
                if message.proposal.changes:
                    message.proposal.ops = []
        return out
    out.state = service.get_chat_state(db, ctx.project.id, chat)
    return out


@router.get("/chats/{chat_id}/tasks/{task_id}/events")
def events(
    chat_id: uuid.UUID,
    task_id: uuid.UUID,
    request: Request,
    ctx: ProjectContext = READ,
    credentials: HTTPAuthorizationCredentials = CREDENTIALS,
    db: Session = DB,
):
    from app.modules.assist import live
    from app.modules.conversation.live import stream_events
    from app.modules.narrative.tool_tasks import SessionLocal

    live.authorize_chat(db, ctx, chat_id)
    read = partial(live.snapshot, SessionLocal, credentials, ctx.project.id, chat_id, task_id)
    return StreamingResponse(
        stream_events(request, SessionLocal, task_id, read),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache, no-store", "X-Accel-Buffering": "no"},
    )


@router.post("/chats/{chat_id}/tasks/{task_id}/cancel")
def cancel(
    chat_id: uuid.UUID,
    task_id: uuid.UUID,
    ctx: ProjectContext = READ,
    db: Session = DB,
):
    from app.modules.assist import live

    return live.cancel(db, ctx, chat_id, task_id)


@router.post("/chats/{chat_id}/messages", response_model=schemas.SendMessageOut)
def post_message(
    chat_id: uuid.UUID,
    data: schemas.PostMessageIn,
    ctx: ProjectContext = READ,
    db: Session = DB,
):
    return service.post_message(db, ctx, chat_id, data)


@router.post("/chats/{chat_id}/messages/{message_id}/apply", response_model=schemas.ApplyOut)
def apply_message(
    chat_id: uuid.UUID,
    message_id: str,
    ctx: ProjectContext = READ,
    db: Session = DB,
):
    return service.apply_message(db, ctx, chat_id, message_id)


@router.post("/chats/{chat_id}/messages/{message_id}/undo", response_model=schemas.ApplyOut)
def undo_message(chat_id: uuid.UUID, message_id: str, ctx: ProjectContext = READ, db: Session = DB):
    return service.undo_message(db, ctx, chat_id, message_id)
