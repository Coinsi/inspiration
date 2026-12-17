import uuid
from typing import Literal

from fastapi import APIRouter, Depends, Query, Request, Response, UploadFile
from fastapi.security import HTTPBearer
from pydantic import ValidationError
from sqlalchemy import select

from app.core.database import get_db
from app.core.deps import get_current_user, get_project_context
from app.core.errors import CapabilityUnsupported
from app.core.localization import msg
from app.core.platform_permissions import CURRENT_USER, content_editor
from app.models.creative import Edition, Resource
from app.modules.creative import installation, queries, schemas, service, video

router = APIRouter(tags=["creative"])
DB = Depends(get_db, scope="function")
PROJECT = Depends(get_project_context)
MODERATOR = Depends(content_editor)
CREDENTIAL = Depends(HTTPBearer())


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


@router.post("/creative/import-preview")
def import_preview(file: UploadFile, actor=CURRENT_USER):
    from app.modules.skill.packages import parse_package
    from app.modules.skill.schemas import SkillIn

    # Parse as data only. Previewing never writes a draft, installs a skill or grants tools.
    try:
        return SkillIn(**parse_package(file.file.read(32_000_001), file.filename or "SKILL.md"))
    except (ValidationError, RecursionError):
        raise CapabilityUnsupported(msg("skill.invalidSkillMdMetaInfoFormat")) from None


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
    return _history(db, ident, Resource.owner_id == actor.id)


def _history(db, ident, scope):
    return [
        {"revision": row.revision, "title": row.title, "created_at": row.created_at}
        for row in db.execute(
            select(Edition.revision, Edition.title, Edition.created_at)
            .join(Resource, Resource.id == Edition.resource_id)
            .where(Resource.id == ident, scope)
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
    queue: Literal["pending", "published", "official"] = "pending",
    kind: schemas.Kind | None = None,
    category: schemas.Category | None = None,
    offset: int = Query(0, ge=0, le=100000),
    q: str = Query("", max_length=120),
    db=DB,
    actor=MODERATOR,
):
    return queries.listing(
        db,
        actor,
        shelf="market",
        moderation=queue,
        offset=offset,
        q=q,
        kind=kind,
        category=category,
    )


@router.get("/creative/{ident}/video/{revision}/preview")
def preview_loop(
    ident: uuid.UUID, revision: int, request: Request, moderator: bool = False,
    db=DB, actor=CURRENT_USER,
):
    return video.stream(db, request, actor, ident, revision, moderator, preview=True)


@router.post("/creative/{ident}/video/{revision}/play")
def video_session(
    ident: uuid.UUID, revision: int, request: Request, response: Response,
    moderator: bool = False, db=DB, actor=CURRENT_USER,
):
    return video.issue(db, request, response, actor, ident, revision, moderator)


@router.get("/creative/{ident}/video/{revision}/play")
def play_video(ident: uuid.UUID, revision: int, request: Request, db=DB):
    return video.playback(db, request, ident, revision)


@router.post("/admin/creative/official/video-draft")
def video_draft(
    metadata: UploadFile, file: UploadFile, db=DB, actor=MODERATOR, cred=CREDENTIAL,
):
    try:
        data = schemas.VideoDraft.model_validate_json(metadata.file.read(16 * 1024 * 1024))
        if metadata.file.read(1):
            raise ValueError
    except (ValueError, RecursionError):
        raise CapabilityUnsupported(msg("creative.videoSource")) from None
    # Release the request connection while encoding. Recheck the editor role
    # and the revision afterwards, before persisting any object or version.
    db.commit()
    with video.prepare(file) as clip:
        actor = content_editor(get_current_user(cred, db))
        return service.write(db, actor, data.command, data.id, official=True, clip=clip)


@router.post("/admin/creative/official")
def create_official(data: schemas.Create, db=DB, actor=MODERATOR):
    return service.write(db, actor, data, official=True)


@router.put("/admin/creative/official/{ident}")
def edit_official(ident: uuid.UUID, data: schemas.Update, db=DB, actor=MODERATOR):
    return service.write(db, actor, data, ident, official=True)


@router.get("/admin/creative/official/{ident}/history")
def official_history(ident: uuid.UUID, db=DB, actor=MODERATOR):
    return _history(db, ident, Resource.official)


@router.post("/admin/creative/official/{ident}/publish")
def publish(ident: uuid.UUID, data: schemas.OfficialRelease, db=DB, actor=MODERATOR):
    return service.publish_official(db, actor, ident, data)


@router.get("/admin/creative/{ident}")
def preview(ident: uuid.UUID, revision: int = Query(ge=1), db=DB, actor=MODERATOR):
    row = queries.fetch(db, actor, ident, revision, moderator=True)
    return queries.describe(row, actor.id, detail=True, moderator=True)


@router.post("/admin/creative/{ident}")
def review(ident: uuid.UUID, data: schemas.Review, db=DB, actor=MODERATOR):
    return service.review(db, actor, ident, data)
