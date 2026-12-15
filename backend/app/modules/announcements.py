"""Signed-in announcement inbox. Visibility is evaluated at read time, with no fan-out job."""

import hashlib
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Literal

from fastapi import APIRouter, Depends, Query
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field
from sqlalchemy import and_, func, literal, or_, select, tuple_
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import aliased

from app.core.database import get_db
from app.core.errors import Conflict, NotFound
from app.core.localization import msg
from app.core.platform_permissions import CURRENT_USER, platform_admin
from app.models.announcements import Announcement as Post
from app.models.announcements import AnnouncementRead as Receipt
from app.models.identity import AuditLog, User
from app.modules.identity.names import admin_name

router = APIRouter(tags=["announcements"])
DB = Depends(get_db, scope="function")
ADMIN = Depends(platform_admin)
PublicationState = Literal["draft", "scheduled", "active", "expired", "withdrawn"]


def now():
    return datetime.now(UTC)


def _eligible(at):
    return and_(
        Post.published_at.is_not(None),
        Post.withdrawn_at.is_(None),
        Post.starts_at <= at,
        or_(Post.ends_at.is_(None), Post.ends_at > at),
    )


def _seen(user_id):
    return (
        select(Receipt.announcement_id)
        .where(Receipt.announcement_id == Post.id, Receipt.user_id == user_id)
        .exists()
    )


@router.get("/announcements/unread")
def unread(db=DB, actor: User = CURRENT_USER):
    # The toolbar displays 99+. Stop once the extra row has been found.
    keys = select(Post.id).where(_eligible(now()), ~_seen(actor.id)).limit(100).subquery()
    return {"unread": db.scalar(select(func.count()).select_from(keys))}


@router.get("/announcements")
def inbox(
    before: uuid.UUID | None = None,
    limit: int = Query(12, ge=1, le=25),
    db=DB,
    actor: User = CURRENT_USER,
):
    at = now()
    query = select(
        Post.id,
        Post.title,
        Post.category,
        Post.starts_at,
        Post.ends_at,
        func.left(Post.body, 115).label("summary"),
        _seen(actor.id).label("read"),
    ).where(_eligible(at))
    if before:
        # A cursor stays valid if the previous page expired or was withdrawn.
        cursor = aliased(Post)
        boundary = (
            select(cursor.starts_at, cursor.id)
            .where(cursor.id == before, cursor.published_at.is_not(None), cursor.starts_at <= at)
            .scalar_subquery()
        )
        query = query.where(tuple_(Post.starts_at, Post.id) < boundary)
    rows = (
        db.execute(query.order_by(Post.starts_at.desc(), Post.id.desc()).limit(limit + 1))
        .mappings()
        .all()
    )
    return {"items": [dict(row) for row in rows[:limit]], "more": len(rows) > limit, "as_of": at}


class ReadPage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ids: list[uuid.UUID] = Field(min_length=1, max_length=25)


def _mark(db, user, ids, at):
    source = select(Post.id, literal(user)).where(_eligible(at), Post.id.in_(ids)).order_by(Post.id)
    db.execute(
        insert(Receipt).from_select(["announcement_id", "user_id"], source).on_conflict_do_nothing()
    )


@router.post("/announcements/read")
def mark_page(data: ReadPage, db=DB, actor: User = CURRENT_USER):
    # Only the IDs the reader saw. A concurrently published item must stay unread.
    _mark(db, actor.id, data.ids, now())
    return {"ok": True}


@router.post("/announcements/{post_id}/open")
def open_post(post_id: uuid.UUID, db=DB, actor: User = CURRENT_USER):
    at = now()
    row = (
        db.execute(
            select(Post.id, Post.title, Post.category, Post.starts_at, Post.ends_at, Post.body)
            .where(Post.id == post_id, _eligible(at))
            .with_for_update(read=True)
        )
        .mappings()
        .one_or_none()
    )
    if not row:
        raise NotFound(msg("announcements.unavailable"))
    _mark(db, actor.id, [post_id], at)
    return dict(row)


def _state(row, at):
    if row.withdrawn_at:
        return "withdrawn"
    if not row.published_at:
        return "draft"
    if row.starts_at > at:
        return "scheduled"
    return "expired" if row.ends_at and row.ends_at <= at else "active"


@router.get("/admin/announcements")
def admin_feed(
    state: PublicationState | None = None,
    search: str = Query("", max_length=100),
    offset: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=50),
    db=DB,
    actor: User = ADMIN,
):
    at = now()
    query = select(Post)
    if search.strip():
        query = query.where(Post.title.icontains(search.strip(), autoescape=True))
    if state == "active":
        query = query.where(_eligible(at))
    elif state == "withdrawn":
        query = query.where(Post.withdrawn_at.is_not(None))
    elif state:
        query = query.where(Post.withdrawn_at.is_(None))
        if state == "draft":
            query = query.where(Post.published_at.is_(None))
        else:
            query = query.where(
                Post.published_at.is_not(None),
                Post.starts_at > at if state == "scheduled" else Post.ends_at <= at,
            )
    page = (
        query.order_by(Post.updated_at.desc(), Post.id.desc())
        .offset(offset)
        .limit(limit + 1)
        .subquery()
    )
    seen = select(func.count()).select_from(Receipt).where(Receipt.announcement_id == page.c.id)
    rows = db.execute(
        select(page, User.username, User.display_name, seen.scalar_subquery().label("readers"))
        .outerjoin(User, User.id == page.c.updated_by)
        .order_by(page.c.updated_at.desc(), page.c.id.desc())
    ).all()
    return {
        "items": [
            {
                "id": r.id,
                "title": r.title,
                "category": r.category,
                "body": r.body,
                "state": _state(r, at),
                "starts_at": r.starts_at,
                "ends_at": r.ends_at,
                "updated_at": r.updated_at,
                "revision": r.revision,
                "operator": admin_name(
                    SimpleNamespace(username=r.username, display_name=r.display_name)
                )
                if r.username
                else None,
                "readers": r.readers,
            }
            for r in rows[:limit]
        ],
        "more": len(rows) > limit,
        "as_of": at,
    }


class Write(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    request_key: uuid.UUID
    revision: int = Field(ge=0)


class Compose(Write):
    id: uuid.UUID | None = None
    action: Literal["save", "publish"]
    title: str = Field(min_length=1, max_length=100, pattern=r"^[^\x00\r\n]+$")
    body: str = Field(min_length=1, max_length=4000, pattern=r"^[^\x00]+$")
    category: Literal["general", "update", "maintenance", "important"]
    starts_at: AwareDatetime | None = None
    ends_at: AwareDatetime | None = None


class Withdraw(Write):
    reason: str = Field(min_length=1, max_length=300, pattern=r"^[^\x00]+$")


def _request(db, actor, data, post_id):
    key = uuid.uuid5(actor.id, "announcement/" + str(data.request_key))
    digest = hashlib.sha256((str(post_id) + data.model_dump_json()).encode()).hexdigest()
    db.execute(select(func.pg_advisory_xact_lock(int.from_bytes(key.bytes[:8], signed=True))))
    prior = db.get(AuditLog, key)
    if prior and (prior.target_type != "announcement" or prior.detail.get("hash") != digest):
        raise Conflict(msg("harness.theSameRequestIdentifierCannotBeUsedForDifferentOperations"))
    return key, digest, prior


def _lock(db, post_id, revision):
    row = db.get(Post, post_id, with_for_update=True)
    if not row:
        raise NotFound(msg("announcements.unavailable"))
    if row.revision != revision or row.withdrawn_at:
        raise Conflict(msg("announcements.changed"))
    return row


def _save(db, row, actor, key, digest, action, reason=None):
    row.updated_by = actor.id
    row.revision += 1
    db.add(row)
    db.flush()
    db.add(
        AuditLog(
            id=key,
            user_id=actor.id,
            action="admin.announcement." + action,
            target_type="announcement",
            target_id=row.id,
            detail={"hash": digest, "title": row.title, "revision": row.revision, "reason": reason},
        )
    )
    return {"id": row.id, "revision": row.revision}


@router.post("/admin/announcements")
def compose(data: Compose, db=DB, actor: User = ADMIN):
    key, digest, prior = _request(db, actor, data, data.id)
    if prior:
        return {"id": prior.target_id, "revision": prior.detail["revision"]}
    if data.id:
        row = _lock(db, data.id, data.revision)
        if row.published_at:
            raise Conflict(msg("announcements.changed"))
    elif data.revision == 0:
        row = Post(revision=0)
    else:
        raise Conflict(msg("announcements.changed"))
    at = now()
    if data.ends_at and data.ends_at <= (data.starts_at or at):
        raise Conflict(msg("announcements.invalidWindow"))
    row.category, row.title, row.body = data.category, data.title, data.body
    row.starts_at, row.ends_at = data.starts_at, data.ends_at
    action = "save"
    if data.action == "publish":
        if data.starts_at and data.starts_at <= at:
            raise Conflict(msg("announcements.pastStart"))
        row.published_at = at
        row.starts_at = data.starts_at or at
        action = "schedule" if data.starts_at else "publish"
    return _save(db, row, actor, key, digest, action)


@router.post("/admin/announcements/{post_id}/withdraw")
def withdraw(post_id: uuid.UUID, data: Withdraw, db=DB, actor: User = ADMIN):
    key, digest, prior = _request(db, actor, data, post_id)
    if prior:
        return {"id": prior.target_id, "revision": prior.detail["revision"]}
    row = _lock(db, post_id, data.revision)
    at = now()
    if _state(row, at) == "expired":
        raise Conflict(msg("announcements.changed"))
    row.withdrawn_at = at
    action = "withdraw" if row.published_at else "discard"
    return _save(db, row, actor, key, digest, action, data.reason)
