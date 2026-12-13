"""Explicit, short-lived oversight access. No membership or delegation to project APIs."""

import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Literal

from fastapi import APIRouter, Depends, Header, Query, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.core import audit
from app.core.database import get_db
from app.core.errors import Forbidden, NotFound
from app.core.localization import msg
from app.core.platform_permissions import super_admin
from app.models.asset import Asset
from app.models.conversation import Conversation, ConversationMessage
from app.models.generation import Generation
from app.models.identity import AuditLog, Project, User
from app.models.library import LibraryMedia, MediaVersion
from app.models.material import GeneratedMaterialState
from app.models.storage import Blob
from app.modules.harness import project_tools
from app.modules.identity.names import admin_name

router = APIRouter(prefix="/projects")
DB = Depends(get_db, scope="function")
SUPER = Depends(super_admin)
TTL = timedelta(minutes=15)
OPEN = "admin.project.inspect"
CLOSE = "admin.project.close"
Kind = Literal[
    "conversation",
    "generation",
    "work",
    "novel",
    "chapter",
    "script",
    "scene",
    "shot",
    "setting",
    "asset",
    "media",
    "media_version",
    "transcription",
    "timeline",
    "cut",
]
MediaKind = Literal["generation", "media_version", "asset"]


class Reason(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    reason: str = Field(min_length=2, max_length=240)


def _projects():
    return (
        select(
            Project.id,
            Project.name,
            Project.code,
            Project.updated_at,
            User.username,
            User.display_name,
        )
        .join(User, User.id == Project.owner_id)
        .where(Project.deleted_at.is_(None))
    )


def _summary(row):
    return {
        "id": row.id,
        "name": row.name,
        "code": row.code,
        "owner": admin_name(row),
        "updated_at": row.updated_at,
    }


@router.get("")
def projects(
    response: Response,
    search: str = Query("", max_length=120),
    user_id: uuid.UUID | None = None,
    project_id: uuid.UUID | None = None,
    offset: int = Query(0, ge=0),
    db: Session = DB,
    actor: User = SUPER,
):
    response.headers["Cache-Control"] = "private, no-store"
    q = _projects()
    if user_id:
        q = q.where(Project.owner_id == user_id)
    if project_id:
        q = q.where(Project.id == project_id)
    if term := search.strip():
        q = q.where(
            or_(
                User.username.icontains(term.removeprefix("创作者 "), autoescape=True),
                *(
                    c.icontains(term, autoescape=True)
                    for c in (
                        Project.name,
                        Project.code,
                        User.username,
                        User.display_name,
                        User.email,
                    )
                ),
            )
        )
    rows = db.execute(
        q.order_by(Project.updated_at.desc(), Project.id).offset(offset).limit(26)
    ).all()
    return {"items": [_summary(r) for r in rows[:25]], "more": len(rows) > 25}


@router.post("/{project_id}/reviews")
def open_review(
    project_id: uuid.UUID, data: Reason, response: Response, db: Session = DB, actor: User = SUPER
):
    response.headers["Cache-Control"] = "private, no-store"
    project = db.execute(_projects().where(Project.id == project_id)).one_or_none()
    if project is None:
        raise NotFound(msg("admin.theItemDoesNotExist"))
    entry = AuditLog(
        user_id=actor.id,
        action=OPEN,
        target_type="project",
        target_id=project_id,
        detail={"reason": data.reason, "auth_version": actor.auth_version},
    )
    db.add(entry)
    db.flush()
    return {
        "review_id": entry.id,
        "expires_at": entry.created_at + TTL,
        "project": _summary(project),
    }


def review_scope(
    project_id: uuid.UUID,
    review_id: uuid.UUID,
    response: Response,
    db: Session = DB,
    actor: User = SUPER,
):
    response.headers["Cache-Control"] = "private, no-store"
    revoked = AuditLog.__table__.alias("closed_review")
    scope = db.execute(
        select(AuditLog.detail, Project.id, Project.name)
        .join(Project, Project.id == AuditLog.target_id)
        .where(
            AuditLog.id == review_id,
            AuditLog.action == OPEN,
            AuditLog.user_id == actor.id,
            AuditLog.target_type == "project",
            AuditLog.project_id.is_(None),
            AuditLog.created_at > datetime.now(UTC) - TTL,
            ~select(revoked.c.id)
            .where(
                revoked.c.project_id.is_(None),
                revoked.c.target_id == review_id,
                revoked.c.action == CLOSE,
            )
            .exists(),
            Project.id == project_id,
            Project.deleted_at.is_(None),
        )
    ).one_or_none()
    if not scope or scope.detail.get("auth_version") != actor.auth_version:
        raise Forbidden(msg("admin.reviewExpired"))
    return SimpleNamespace(project=scope, actor=actor, review_id=review_id)


SCOPE = Depends(review_scope)
BASE = "/{project_id}/reviews/{review_id}"


@router.post(BASE + "/close")
def close_review(db: Session = DB, scope=SCOPE):
    # Append a revocation. Keep the original reason and timestamp immutable.
    audit.record(
        db,
        user_id=scope.actor.id,
        action=CLOSE,
        target_type="project_review",
        target_id=scope.review_id,
        detail={"project_id": str(scope.project.id), "reason": scope.project.detail["reason"]},
    )
    return {"closed": True}


def _outputs(pid):
    return (
        select(
            Generation.id,
            Generation.created_at,
            Generation.output_type.label("media_type"),
            func.coalesce(GeneratedMaterialState.name, Generation.model, Generation.provider).label(
                "name"
            ),
        )
        .outerjoin(GeneratedMaterialState, GeneratedMaterialState.generation_id == Generation.id)
        .where(
            Generation.project_id == pid,
            Generation.output_blob_hash.is_not(None),
            GeneratedMaterialState.deleted_at.is_(None),
            Generation.is_job_output(),
        )
    )


def _conversations(pid):
    return select(
        Conversation.id,
        Conversation.title.label("name"),
        Conversation.updated_at,
    ).where(Conversation.project_id == pid, Conversation.archived_at.is_(None))


@router.get(BASE + "/items")
def items(
    kind: Kind,
    search: str = Query("", max_length=120),
    parent_id: uuid.UUID | None = None,
    after: uuid.UUID | None = None,
    db: Session = DB,
    scope=SCOPE,
):
    pid = scope.project.id
    if kind not in ("conversation", "generation"):
        args = project_tools.Browse(
            kind=kind, parent_id=parent_id, after=after, search=search, limit=25
        )
        page = project_tools.browse(db, scope, None, args)
        for item in page["items"]:
            item.pop("original_hash", None)
        return page
    if kind == "conversation":
        q, model, column = _conversations(pid), Conversation, Conversation.updated_at
        if search.strip():
            q = q.where(Conversation.title.icontains(search.strip(), autoescape=True))
    else:
        q, model, column = _outputs(pid), Generation, Generation.created_at
        if parent_id:
            q = q.where(Generation.job_id == parent_id)
        if search.strip():
            q = q.where(
                or_(
                    *(
                        c.icontains(search.strip(), autoescape=True)
                        for c in (
                            GeneratedMaterialState.name,
                            Generation.model,
                            Generation.provider,
                        )
                    )
                )
            )
    if after:
        from sqlalchemy import tuple_

        pivot = q.with_only_columns(column, model.id).where(model.id == after).correlate(None)
        q = q.where(tuple_(column, model.id) < pivot.scalar_subquery())
    rows = db.execute(q.order_by(column.desc(), model.id.desc()).limit(26)).mappings().all()
    return {
        "items": [dict(r) for r in rows[:25]],
        "next_after": rows[24].id if len(rows) > 25 else None,
    }


def _record(db, scope, kind, item_id):
    audit.record(
        db,
        user_id=scope.actor.id,
        action="admin.project.read",
        target_type="project",
        target_id=scope.project.id,
        detail={
            "reason": scope.project.detail["reason"],
            "review": str(scope.review_id),
            "kind": kind,
            "item_id": str(item_id),
        },
    )


@router.get(BASE + "/messages/{conversation_id}/{message_id}")
def message_page(
    conversation_id: uuid.UUID,
    message_id: uuid.UUID,
    offset: int = Query(12000, ge=0, le=100_000_000),
    db: Session = DB,
    scope=SCOPE,
):
    m = ConversationMessage
    row = db.execute(
        select(func.substr(m.content, offset + 1, 12001))
        .join(Conversation, Conversation.id == m.conversation_id)
        .where(
            m.id == message_id,
            m.conversation_id == conversation_id,
            m.role.in_(("user", "assistant")),
            Conversation.project_id == scope.project.id,
            Conversation.archived_at.is_(None),
        )
    ).one_or_none()
    if not row:
        raise NotFound(msg("admin.theItemDoesNotExist"))
    _record(db, scope, "conversation", conversation_id)
    text = row[0] or ""
    return {"content": text[:12000], "next_offset": offset + 12000 if len(text) > 12000 else None}


@router.get(BASE + "/items/{kind}/{item_id}")
def read(
    kind: Kind,
    item_id: uuid.UUID,
    offset: int = Query(0, ge=0, le=100_000_000),
    db: Session = DB,
    scope=SCOPE,
):
    pid = scope.project.id
    if kind == "conversation":
        title = db.execute(_conversations(pid).where(Conversation.id == item_id)).one_or_none()
        if not title:
            raise NotFound(msg("admin.theItemDoesNotExist"))
        m = ConversationMessage
        rows = (
            db.execute(
                select(
                    m.id,
                    m.ordinal,
                    m.role,
                    m.status,
                    m.created_at,
                    func.left(m.content, 12000).label("content"),
                    (func.length(m.content) > 12000).label("truncated"),
                )
                .where(
                    m.conversation_id == item_id,
                    m.role.in_(("user", "assistant")),
                    *([m.ordinal < offset] if offset else []),
                )
                .order_by(m.ordinal.desc())
                .limit(21)
            )
            .mappings()
            .all()
        )
        item = {
            "name": title.name,
            "messages": [dict(row) for row in reversed(rows[:20])],
            "next_offset": rows[19].ordinal if len(rows) > 20 else None,
        }
    elif kind == "generation":
        row = db.execute(
            _outputs(pid)
            .add_columns(func.substr(Generation.prompt_snapshot, offset + 1, 6001).label("text"))
            .where(Generation.id == item_id)
        ).one_or_none()
        if not row:
            raise NotFound(msg("admin.theItemDoesNotExist"))
        item = {
            "name": row.name,
            "media_type": row.media_type,
            "content": row.text[:6000],
            "next_offset": offset + 6000 if len(row.text) > 6000 else None,
        }
    else:
        result = project_tools.read(
            db, scope, None, project_tools.Read(kind=kind, id=item_id, offset=offset)
        )["item"]
        item = {
            k: v
            for k, v in result.items()
            if k
            in (
                "name",
                "ordinal",
                "parent_name",
                "code",
                "content",
                "next_offset",
                "media_type",
                "preview",
            )
        }
        if kind == "asset":
            item["media_type"] = "image" if db.scalar(_media_query(pid, kind, item_id)) else None
    _record(db, scope, kind, item_id)
    return item


def _media_query(pid, kind, item_id):
    if kind == "generation":
        return (
            _outputs(pid)
            .where(Generation.id == item_id)
            .with_only_columns(Generation.output_blob_hash, maintain_column_froms=True)
        )
    if kind == "asset":
        return select(
            func.coalesce(Asset.representative_blob_hash, Asset.portrait_blob_hash)
        ).where(
            Asset.id == item_id,
            Asset.project_id == pid,
            Asset.deleted_at.is_(None),
        )
    return (
        select(MediaVersion.original_hash)
        .join(LibraryMedia, LibraryMedia.id == MediaVersion.media_id)
        .where(
            LibraryMedia.project_id == pid,
            LibraryMedia.deleted_at.is_(None),
            MediaVersion.status == "ready",
            MediaVersion.id == item_id,
        )
    )


@router.get(BASE + "/media/{kind}/{item_id}")
def preview(
    kind: MediaKind,
    item_id: uuid.UUID,
    byte_range: str | None = Header(None, alias="Range"),
    db: Session = DB,
    scope=SCOPE,
):
    from app.modules.media.router import stream_blob

    blob = db.scalar(
        select(Blob).where(
            Blob.hash == _media_query(scope.project.id, kind, item_id).scalar_subquery()
        )
    )
    if not blob or blob.mime not in {
        "image/png",
        "image/jpeg",
        "image/webp",
        "image/gif",
        "image/avif",
        "video/mp4",
        "video/webm",
        "video/quicktime",
        "video/x-matroska",
        "audio/wav",
        "audio/x-wav",
        "audio/aac",
        "audio/mpeg",
        "audio/ogg",
        "audio/mp4",
        "audio/flac",
    }:
        raise NotFound(msg("media.thisMaterialDoesNotHaveAnyPreviewsAvailable"))
    _record(db, scope, kind + ".preview", item_id)
    response = stream_blob(db, blob, byte_range)
    if "etag" in response.headers:
        del response.headers["etag"]
    response.headers.update(
        {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
    )
    return response
