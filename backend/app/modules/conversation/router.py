import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import Response, StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.deps import ProjectContext, _bearer, get_project_context, require_action
from app.modules.conversation import objects, schemas, service

router = APIRouter(prefix="/projects/{project_id}/conversations", tags=["conversations"])
DB = Depends(get_db, scope="function")
READ = Depends(get_project_context)
WRITE = Depends(require_action("agent.run"))


CREDENTIALS = Depends(_bearer)


@router.get("/{conversation_id}/messages/{message_id}/previews/{source_id}")
def source_preview(
    conversation_id: uuid.UUID, message_id: uuid.UUID, source_id: str,
    ctx: ProjectContext = READ, db: Session = DB,
):
    """Accept only a reference in the authenticated user's recorded search results."""
    from sqlalchemy import select

    from app.adapters.search_results import thumbnail
    from app.core.config import settings
    from app.core.errors import NotFound
    from app.core.localization import msg
    from app.models.conversation import Conversation
    from app.models.conversation import ConversationMessage as Message

    sources = db.scalar(
        select(Message.context["production"]["web_sources"])
        .join(Conversation, Conversation.id == Message.conversation_id)
        .where(
            Conversation.id == conversation_id, Conversation.project_id == ctx.project.id,
            Conversation.created_by == ctx.user.id, Message.id == message_id,
            Message.role == "assistant", Message.execution_kind == "production",
        )
    )
    item = next((s for s in sources or [] if s.get("id") == source_id), None)
    if not item or not settings.web_research_enabled:
        raise NotFound(msg("web.previewFailed"))
    db.commit()
    return Response(thumbnail(item), media_type="image/jpeg", headers={
        "Cache-Control": "private, max-age=300",
        "Vary": "Authorization",
        "X-Content-Type-Options": "nosniff",
    })


@router.get("/{conversation_id}/events")
def live_events(
    conversation_id: uuid.UUID,
    request: Request,
    ctx: ProjectContext = READ,
    db: Session = DB,
    credentials: HTTPAuthorizationCredentials = CREDENTIALS,
    updates: bool = False,
):
    from app.modules.conversation.live import events

    service.get(db, ctx, conversation_id)
    return StreamingResponse(
        events(request, credentials, ctx.project.id, conversation_id, updates=updates),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache, no-store", "X-Accel-Buffering": "no"},
    )


@router.get("")
def listing(
    ctx: ProjectContext = READ,
    db: Session = DB,
    archived: bool = False,
    offset: int = Query(0, ge=0),
    q: str = Query("", max_length=120),
):
    return service.conversation_page(db, ctx, archived=archived, offset=offset, q=q)


@router.post("")
def create(data: schemas.Create, ctx: ProjectContext = WRITE, db: Session = DB):
    return service.create(db, ctx, data)


@router.get("/objects")
def creative_objects(
    kind: objects.BrowseKind,
    q: str = Query("", max_length=120),
    source_id: uuid.UUID | None = None,
    after: uuid.UUID | None = None,
    totals: bool = False,
    ctx: ProjectContext = READ,
    db: Session = DB,
):
    return objects.browse(
        db, ctx.project.id, kind, q=q, source_id=source_id, after=after, totals=totals,
    )


@router.get("/objects/labels")
def object_labels(
    ids: Annotated[list[uuid.UUID], Query(min_length=1, max_length=12)],
    ctx: ProjectContext = READ,
    db: Session = DB,
):
    return objects.labels(db, ctx.project.id, ids)


@router.get("/activity")
def tab_activity(
    ids: Annotated[list[uuid.UUID], Query(min_length=1, max_length=32)],
    ctx: ProjectContext = READ,
    db: Session = DB,
):
    return service.tab_activity(db, ctx, ids)


@router.get("/{conversation_id}")
def read(
    conversation_id: uuid.UUID,
    ctx: ProjectContext = READ,
    db: Session = DB,
    before: int | None = Query(None, ge=1),
):
    return service.detail(db, ctx, conversation_id, before)


@router.get("/{conversation_id}/matches")
def search_messages(
    conversation_id: uuid.UUID,
    q: str = Query(min_length=1, max_length=120),
    before: int | None = Query(None, ge=1, le=2**31 - 1),
    archived: bool = False,
    ctx: ProjectContext = READ,
    db: Session = DB,
):
    from app.modules.conversation.recall import search_page

    return search_page(db, ctx, conversation_id, q, before, archived)


@router.get("/{conversation_id}/runs/{run_id}/progress")
def progress(
    conversation_id: uuid.UUID, run_id: uuid.UUID,
    ctx: ProjectContext = READ, db: Session = DB,
):
    """A read-only view. Do not insert a turn, wake a worker or change a lease."""
    from app.modules.conversation import during_run, production
    from app.modules.conversation.reply_copy import localize_reply

    conversation = service.get(db, ctx, conversation_id)
    run = production._owned_run(db, ctx, conversation.id, run_id)
    text, spans = during_run.progress_text(db, run)
    return {
        "status": run.status, "event_sequence": run.event_sequence,
        "text": localize_reply(text, spans),
    }


@router.put("/{conversation_id}/runs/{run_id}/automation")
def change_automation(
    conversation_id: uuid.UUID, run_id: uuid.UUID, data: schemas.ChangeAutomation,
    ctx: ProjectContext = WRITE, db: Session = DB,
):
    """A user control, not a conversation turn or an answer to a pending question."""
    from app.modules.conversation import production
    from app.modules.harness import autonomy

    conversation = service.get(db, ctx, conversation_id, lock=True)
    run = production._owned_run(db, ctx, conversation.id, run_id, lock=True)
    return autonomy.change(db, ctx, conversation, run, data)


@router.patch("/{conversation_id}")
def update(
    conversation_id: uuid.UUID, data: schemas.Update, ctx: ProjectContext = WRITE, db: Session = DB
):
    return service.update(db, ctx, conversation_id, data)


@router.post("/{conversation_id}/messages")
def send(
    conversation_id: uuid.UUID, data: schemas.Send, ctx: ProjectContext = WRITE, db: Session = DB
):
    return service.send(db, ctx, conversation_id, data)


@router.post("/{conversation_id}/messages/{message_id}/control")
def control(
    conversation_id: uuid.UUID,
    message_id: uuid.UUID,
    data: schemas.Control,
    ctx: ProjectContext = WRITE,
    db: Session = DB,
):
    return service.control(db, ctx, conversation_id, message_id, data)


@router.get("/{conversation_id}/messages/{message_id}/retry-input")
def retry_input(
    conversation_id: uuid.UUID, message_id: uuid.UUID, ctx: ProjectContext = READ, db: Session = DB
):
    return service.retry_input(db, ctx, conversation_id, message_id, allow_completed=True)


@router.post("/{conversation_id}/messages/{message_id}/retry")
def retry(
    conversation_id: uuid.UUID,
    message_id: uuid.UUID,
    data: schemas.Retry,
    ctx: ProjectContext = WRITE,
    db: Session = DB,
):
    return service.retry(db, ctx, conversation_id, message_id, data)
