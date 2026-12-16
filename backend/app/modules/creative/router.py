import uuid
from typing import Literal

from fastapi import APIRouter, Depends, Query
from sqlalchemy import select

from app.core.database import get_db
from app.core.deps import get_project_context
from app.core.platform_permissions import CURRENT_USER, content_editor
from app.models.creative import Edition, Resource
from app.modules.creative import installation, queries, schemas, service

router = APIRouter(tags=["creative"])
DB = Depends(get_db, scope="function")
PROJECT = Depends(get_project_context)
MODERATOR = Depends(content_editor)


@router.get("/creative")
def browse(
    shelf: schemas.Shelf = "market",
    kind: schemas.Kind | None = None,
    category: schemas.Category | None = None,
    q: str = Query("", max_length=120),
    creator: str | None = Query(None, pattern="^[a-f0-9]{32}$"),
    sort: Literal["recommended", "latest", "popular"] = "recommended",
    offset: int = Query(0, ge=0, le=100000),
    limit: int = Query(24, ge=1, le=60),
    covers: bool = True,
    db=DB,
    actor=CURRENT_USER,
):
    return queries.listing(
        db,
        actor,
        shelf=shelf,
        kind=kind,
        category=category,
        q=q,
        creator=creator,
        sort=sort,
        offset=offset,
        limit=limit,
        covers=covers,
    )


@router.post("/creative")
def create(data: schemas.Create, db=DB, actor=CURRENT_USER):
    return service.write(db, actor, data)


@router.post("/creative/shared")
def shared(data: schemas.Share, db=DB, actor=CURRENT_USER):
    return queries.describe(
        queries.fetch(db, actor, token=data.token), actor.id, detail=True, share=True
    )


@router.get("/creative/{ident}")
def details(ident: uuid.UUID, revision: int = Query(ge=1), db=DB, actor=CURRENT_USER):
    return queries.describe(queries.fetch(db, actor, ident, revision), actor.id, detail=True)


@router.get("/creative/{ident}/history")
def history(ident: uuid.UUID, db=DB, actor=CURRENT_USER):
    return [
        {"revision": row.revision, "title": row.title, "created_at": row.created_at}
        for row in db.execute(
            select(Edition.revision, Edition.title, Edition.created_at)
            .join(Resource, Resource.id == Edition.resource_id)
            .where(Resource.id == ident, Resource.owner_id == actor.id)
            .order_by(Edition.revision.desc())
            .limit(50)
        )
    ]


@router.put("/creative/{ident}")
def edit(ident: uuid.UUID, data: schemas.Update, db=DB, actor=CURRENT_USER):
    return service.write(db, actor, data, ident)


@router.post("/creative/{ident}/collection")
def collect(ident: uuid.UUID, data: schemas.Pin, db=DB, actor=CURRENT_USER):
    return service.collect(db, actor, ident, data)


@router.post("/creative/{ident}/manage")
def manage(ident: uuid.UUID, data: schemas.Publish, db=DB, actor=CURRENT_USER):
    return service.manage(db, actor, ident, data)


@router.get("/projects/{project_id}/creative/{ident}")
def installation_info(ident: uuid.UUID, revision: int = Query(ge=1), db=DB, ctx=PROJECT):
    return installation.info(db, ctx, ident, revision)


@router.post("/projects/{project_id}/creative/{ident}")
def install(ident: uuid.UUID, data: schemas.Install, db=DB, ctx=PROJECT):
    return installation.install(db, ctx, ident, data)


@router.get("/admin/creative")
def moderation(
    queue: Literal["pending", "published"] = "pending",
    offset: int = Query(0, ge=0, le=100000),
    q: str = Query("", max_length=120),
    db=DB,
    actor=MODERATOR,
):
    return queries.listing(db, actor, shelf="market", moderation=queue, offset=offset, q=q)


@router.get("/admin/creative/{ident}")
def preview(ident: uuid.UUID, revision: int = Query(ge=1), db=DB, actor=MODERATOR):
    row = queries.fetch(db, actor, ident, revision, moderator=True)
    return queries.describe(row, actor.id, detail=True, moderator=True)


@router.post("/admin/creative/{ident}")
def review(ident: uuid.UUID, data: schemas.Review, db=DB, actor=MODERATOR):
    return service.review(db, actor, ident, data)
