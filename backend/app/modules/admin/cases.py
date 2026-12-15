"""Operator cases. A disposition never edits a customer's project or touches their wallet."""

import hashlib
import uuid
from types import SimpleNamespace
from typing import Literal

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select
from sqlalchemy.orm import aliased

from app.core import audit
from app.core.database import get_db
from app.core.errors import Conflict, Forbidden, NotFound
from app.core.localization import msg
from app.core.platform_permissions import operations_member, role
from app.models.identity import Project, User
from app.models.operations import AdminCase as Case
from app.models.operations import AdminCaseEntry as Entry
from app.modules.admin import tasks
from app.modules.identity.names import admin_name

router = APIRouter(prefix="/cases")
DB = Depends(get_db, scope="function")
OPS = Depends(operations_member)
Category = Literal["support", "incident", "review", "billing"]
Target = Literal[
    "user",
    "project",
    "production",
    "generation",
    "upload",
    "attachment",
    "index",
    "processing",
    "transcription",
    "archive",
]


class Note(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    request_key: uuid.UUID
    note: str = Field(min_length=1, max_length=500)


class NewCase(Note):
    target_type: Target
    target_id: uuid.UUID
    category: Category


class Update(Note):
    revision: int = Field(ge=1)
    action: Literal["claim", "release", "wait", "note", "resolve", "clear", "flag", "reopen"]


def visibility(actor):
    if role(actor) == "finance":
        return [Case.category == "billing"]
    if role(actor) != "super":
        return [Case.category != "review"]
    return []


def _write_access(actor):
    if role(actor) not in {"super", "admin", "support"}:
        raise Forbidden(msg("admin.scopeDenied"))


def _get(db, actor, case_id, *, lock=False):
    query = select(Case).where(Case.id == case_id, *visibility(actor))
    row = db.scalar(query.with_for_update() if lock else query)
    if not row:
        raise NotFound(msg("admin.caseMissing"))
    return row


def _names(db, ids):
    return (
        {
            user.id: admin_name(user)
            for user in db.execute(
                select(User.id, User.display_name, User.username).where(User.id.in_(ids))
            )
        }
        if ids
        else {}
    )


def _descriptions():
    assignee = aliased(User)
    return (
        select(
            Case,
            Project.name.label("project_name"),
            User.display_name,
            User.username,
            assignee.display_name.label("operator_name"),
            assignee.username.label("operator_username"),
            Entry.action.label("latest"),
        )
        .outerjoin(Project, Project.id == Case.project_id)
        .outerjoin(User, User.id == Case.user_id)
        .outerjoin(assignee, assignee.id == Case.assignee_id)
        .outerjoin(Entry, (Entry.case_id == Case.id) & (Entry.revision == Case.revision))
    )


def _describe(row, actor):
    c = row[0]
    return {
        "id": c.id,
        "target_type": c.target_type,
        "target_id": c.target_id,
        "project_id": c.project_id,
        "project_name": row.project_name,
        "user_id": c.user_id,
        "user_name": admin_name(row) if row.username else None,
        "status": c.status,
        "category": c.category,
        "assignee": admin_name(
            SimpleNamespace(display_name=row.operator_name, username=row.operator_username)
        )
        if row.operator_username
        else None,
        "mine": c.assignee_id == actor.id,
        "revision": c.revision,
        "disposition": row.latest if c.category == "review" and c.status == "resolved" else None,
        "created_at": c.created_at,
        "updated_at": c.updated_at,
    }


@router.get("")
def listing(
    view: Literal["active", "mine", "open", "assigned", "waiting", "resolved", "all"] = "active",
    category: Category | None = None,
    target_id: uuid.UUID | None = None,
    offset: int = Query(0, ge=0),
    limit: int = Query(25, ge=1, le=100),
    db=DB,
    actor: User = OPS,
):
    terms = visibility(actor)
    if view in {"active", "mine"}:
        terms.append(Case.status != "resolved")
        if view == "mine":
            terms.append(Case.assignee_id == actor.id)
    elif view != "all":
        terms.append(Case.status == view)
    if category:
        terms.append(Case.category == category)
    if target_id:
        terms.append(Case.target_id == target_id)
    rows = db.execute(
        _descriptions()
        .where(*terms)
        .order_by(Case.updated_at.desc(), Case.id)
        .offset(offset)
        .limit(limit + 1)
    ).all()
    return {"items": [_describe(row, actor) for row in rows[:limit]], "more": len(rows) > limit}


@router.get("/subject")
def subject(target_type: Target, target_id: uuid.UUID, db=DB, actor: User = OPS):
    """Resolve server-side labels and existing cases before the operator enters a note."""
    _write_access(actor)
    project, user = _target(db, target_type, target_id)
    names = _names(db, {user}) if user else {}
    title = db.scalar(select(Project.name).where(Project.id == project)) if project else None
    active = db.execute(
        select(Case.category, Case.id).where(
            *visibility(actor),
            Case.target_type == target_type,
            Case.target_id == target_id,
            Case.status != "resolved",
        )
    ).all()
    return {"project_name": title, "user_name": names.get(user), "active": dict(active)}


@router.get("/{case_id}")
def detail(case_id: uuid.UUID, before: int | None = Query(None, ge=1), db=DB, actor: User = OPS):
    row = db.execute(_descriptions().where(Case.id == case_id, *visibility(actor))).one_or_none()
    if not row:
        raise NotFound(msg("admin.caseMissing"))
    query = (
        select(
            Entry.action,
            Entry.note,
            Entry.revision,
            Entry.created_at,
            User.display_name,
            User.username,
        )
        .outerjoin(User, User.id == Entry.actor_id)
        .where(Entry.case_id == case_id, Entry.revision <= row[0].revision)
    )
    if before is not None:
        query = query.where(Entry.revision < before)
    history = db.execute(query.order_by(Entry.revision.desc()).limit(31)).all()
    return {
        **_describe(row, actor),
        "more": len(history) > 30,
        "entries": [
            {
                "actor": admin_name(entry) if entry.username else None,
                "action": entry.action,
                "note": entry.note,
                "revision": entry.revision,
                "created_at": entry.created_at,
            }
            for entry in history[:30]
        ],
    }


def _target(db, kind, target_id):
    if kind == "user":
        if not db.scalar(select(User.id).where(User.id == target_id)):
            raise NotFound(msg("admin.userDoesNotExist"))
        return None, target_id
    if kind == "project":
        owner = db.scalar(
            select(Project.owner_id).where(Project.id == target_id, Project.deleted_at.is_(None))
        )
        if not owner:
            raise NotFound(msg("admin.theItemDoesNotExist"))
        return target_id, owner
    row = db.execute(tasks.query(kind).where(tasks.MODELS[kind].id == target_id)).one_or_none()
    if not row:
        raise NotFound(msg("admin.taskNotFound"))
    return row.project_id, row.user_id


def _request(db, actor, data, case_id=None):
    _write_access(actor)
    key = uuid.uuid5(actor.id, "case/" + str(data.request_key))
    fingerprint = hashlib.sha256((str(case_id) + data.model_dump_json()).encode()).hexdigest()
    # Concurrent requests with a retried key see the first committed receipt.
    db.execute(select(func.pg_advisory_xact_lock(int.from_bytes(key.bytes[:8], signed=True))))
    previous = db.get(Entry, key)
    if previous:
        _get(db, actor, previous.case_id)
        if previous.fingerprint != fingerprint:
            raise Conflict(
                msg("harness.theSameRequestIdentifierCannotBeUsedForDifferentOperations")
            )
    return key, fingerprint, previous


def _unique(db, kind, target_id, category):
    # Serialize creation/reopen of the same subject before testing the partial unique key.
    key = uuid.uuid5(target_id, f"case/{kind}/{category}")
    db.execute(select(func.pg_advisory_xact_lock(int.from_bytes(key.bytes[:8], signed=True))))
    if db.scalar(
        select(Case.id).where(
            Case.target_type == kind,
            Case.target_id == target_id,
            Case.category == category,
            Case.status != "resolved",
        )
    ):
        raise Conflict(msg("admin.caseExists"))


def _save(db, actor, row, entry_id, fingerprint, action, note):
    db.flush()
    db.add(
        Entry(
            id=entry_id,
            actor_id=actor.id,
            case_id=row.id,
            revision=row.revision,
            action=action,
            note=note,
            fingerprint=fingerprint,
        )
    )
    audit.record(
        db,
        user_id=actor.id,
        action="admin.case." + action,
        target_id=row.id,
        target_type="case",
        detail={"revision": row.revision, "category": row.category},
    )
    return {"id": row.id, "revision": row.revision}


@router.post("")
def create(data: NewCase, db=DB, actor: User = OPS):
    key, fingerprint, previous = _request(db, actor, data)
    if previous:
        return {"id": previous.case_id, "revision": previous.revision}
    if data.category == "review" and (role(actor) != "super" or data.target_type != "project"):
        raise Forbidden(msg("admin.scopeDenied"))
    project, user = _target(db, data.target_type, data.target_id)
    _unique(db, data.target_type, data.target_id, data.category)
    row = Case(
        target_type=data.target_type,
        target_id=data.target_id,
        category=data.category,
        project_id=project,
        user_id=user,
    )
    db.add(row)
    return _save(db, actor, row, key, fingerprint, "create", data.note)


@router.post("/{case_id}/actions")
def change(case_id: uuid.UUID, data: Update, db=DB, actor: User = OPS):
    key, fingerprint, previous = _request(db, actor, data, case_id)
    if previous:
        return {"id": previous.case_id, "revision": previous.revision}
    row = _get(db, actor, case_id, lock=True)
    action = data.action
    invalid = msg("admin.caseStale")
    if row.revision != data.revision or (row.status == "resolved") != (action == "reopen"):
        raise Conflict(invalid)
    if action == "reopen":
        _unique(db, row.target_type, row.target_id, row.category)
        row.status, row.assignee_id = "open", None
    elif action == "claim":
        if row.assignee_id == actor.id and row.status != "waiting":
            raise Conflict(invalid)
        if row.assignee_id and row.assignee_id != actor.id and role(actor) != "super":
            raise Conflict(msg("admin.caseOwner"))
        row.status, row.assignee_id = "assigned", actor.id
    elif row.assignee_id != actor.id:
        raise Conflict(msg("admin.caseOwner"))
    elif action == "release":
        row.status, row.assignee_id = "open", None
    elif action == "wait":
        if row.status != "assigned":
            raise Conflict(invalid)
        row.status = "waiting"
    elif action in ("resolve", "clear", "flag"):
        if (row.category == "review") != (action in ("clear", "flag")):
            raise Conflict(invalid)
        row.status = "resolved"
    row.revision += 1
    return _save(db, actor, row, key, fingerprint, action, data.note)
