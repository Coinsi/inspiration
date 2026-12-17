"""Standalone project works with an optional existing script association."""

import uuid

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import String, case, cast, func, or_, select, union

from app.core.database import get_db
from app.core.deps import ProjectContext, get_project_context, require_action
from app.core.errors import Conflict, NotFound
from app.core.localization import display, msg
from app.models.identity import Project
from app.models.narrative import Script
from app.models.work import CreativeWork

router = APIRouter(prefix="/projects/{project_id}/works", tags=["works"])
DB = Depends(get_db, scope="function")
READ = Depends(get_project_context)
EDIT_WORK = Depends(require_action("narrative.edit"))
EDIT_TIMELINE = Depends(require_action("timeline.edit"))


class Create(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    script_id: uuid.UUID | None = None

    @field_validator("title")
    @classmethod
    def title_not_blank(cls, v):
        if not v.strip():
            raise ValueError(display('conversation.pleaseFillInTheTitleOfTheWork'))
        return v.strip()


def get(db, project_id, work_id):
    work = db.get(CreativeWork, work_id)
    if not work or work.project_id != project_id:
        raise NotFound(msg('conversation.theWorkDoesNotExistOrBelongsToThe'))
    # The script is an optional association, not the owner of the work or its revisions.
    return work


@router.get("")
def listing(ctx: ProjectContext = READ, db=DB):
    return list(
        db.scalars(
            select(CreativeWork)
            .where(CreativeWork.project_id == ctx.project.id)
            .order_by(CreativeWork.created_at.desc())
        )
    )


@router.post("")
def create(data: Create, ctx: ProjectContext = EDIT_WORK, db=DB):
    db.scalar(select(Project).where(Project.id == ctx.project.id).with_for_update())
    if data.script_id:
        script = db.get(Script, data.script_id)
        if not script or script.project_id != ctx.project.id or script.deleted_at:
            raise NotFound(msg('conversation.theScriptDoesNotExist'))
        if db.scalar(select(CreativeWork).where(CreativeWork.script_id == script.id)):
            raise Conflict(msg('conversation.thisScriptAlreadyBelongsToAWorkPleaseSelectThat'))
    else:
        script = None
    work = CreativeWork(
        project_id=ctx.project.id,
        title=data.title,
        script_id=script.id if script else None,
        created_by=ctx.user.id,
    )
    db.add(work)
    db.flush()
    from app.modules.engineering.documents import initialize

    initialize(db, ctx, work.id)
    return work


class TimelineLink(BaseModel):
    timeline_id: uuid.UUID | None = None


def timeline_ids(db, work_id):
    """Historical candidates and commits count as explicit associations."""
    from app.models.engineering import EngineeringChange, EngineeringCommit
    from app.models.work import WorkTimeline

    def captures(model):
        value = model.snapshot["timeline_captures"]
        keys = func.jsonb_object_keys(case((func.jsonb_typeof(value) == "object", value)))
        return select(keys).where(model.work_id == work_id)

    query = union(
        select(cast(WorkTimeline.timeline_id, String)).where(WorkTimeline.work_id == work_id),
        captures(EngineeringCommit),
        captures(EngineeringChange),
        select(EngineeringChange.timeline_update["timeline_id"].astext).where(
            EngineeringChange.work_id == work_id
        ),
    )
    return {uuid.UUID(value) for value in db.scalars(query) if value}


def timeline_link(work_id, timeline_id):
    """Test a single timeline without retrieving every historical snapshot."""
    from app.models.engineering import EngineeringChange, EngineeringCommit
    from app.models.work import WorkTimeline

    key = str(timeline_id)
    return or_(
        select(WorkTimeline.work_id)
        .where(WorkTimeline.work_id == work_id, WorkTimeline.timeline_id == timeline_id)
        .exists(),
        select(EngineeringCommit.id)
        .where(
            EngineeringCommit.work_id == work_id,
            func.jsonb_exists(EngineeringCommit.snapshot["timeline_captures"], key),
        )
        .exists(),
        select(EngineeringChange.id)
        .where(
            EngineeringChange.work_id == work_id,
            or_(
                EngineeringChange.timeline_update["timeline_id"].astext == key,
                func.jsonb_exists(EngineeringChange.snapshot["timeline_captures"], key),
            ),
        )
        .exists(),
    )


@router.get("/timeline-links")
def linked_works(timeline_id: uuid.UUID, ctx: ProjectContext = READ, db=DB):
    from app.modules.timeline.service import _get_timeline

    _get_timeline(db, ctx.project.id, timeline_id)
    return list(
        db.scalars(
            select(CreativeWork)
            .where(
                CreativeWork.project_id == ctx.project.id,
                timeline_link(CreativeWork.id, timeline_id),
            )
            .order_by(CreativeWork.created_at.desc(), CreativeWork.id)
        )
    )


@router.get("/{work_id}/timelines")
def work_timelines(work_id: uuid.UUID, ctx: ProjectContext = READ, db=DB):
    from app.models.timeline import Timeline

    get(db, ctx.project.id, work_id)
    return list(
        db.scalars(
            select(Timeline)
            .where(
                Timeline.id.in_(timeline_ids(db, work_id)),
                Timeline.project_id == ctx.project.id,
                Timeline.deleted_at.is_(None),
            )
            .order_by(Timeline.created_at.desc())
        )
    )


@router.get("/overview")
def overview(
    ctx: ProjectContext = READ, db=DB, work_id: uuid.UUID | None = None,
    offset: int = Query(0, ge=0),
):
    from app.modules.conversation.work_overview import overview as read

    return read(db, ctx.project.id, work_id, offset)


@router.get("/{work_id}/media")
def media(
    work_id: uuid.UUID, ctx: ProjectContext = READ, db=DB, offset: int = Query(0, ge=0),
):
    from app.modules.conversation.work_overview import media_page

    get(db, ctx.project.id, work_id)
    return media_page(db, ctx.project.id, work_id, offset)


@router.get("/{work_id}/timelines/{timeline_id}/preview")
def preview_timeline(
    work_id: uuid.UUID, timeline_id: uuid.UUID, ctx: ProjectContext = READ, db=DB
):
    from app.modules.timeline import editing, service

    get(db, ctx.project.id, work_id)
    if not db.scalar(select(timeline_link(work_id, timeline_id))):
        raise NotFound(msg("timeline.theTimelineDoesNotExist"))
    items, doc = editing.document_with_items(db, ctx.project.id, timeline_id)
    sources = service.clip_sources(db, ctx.project.id, items)
    # Resolve floating takes for playback only. Never pin a clip in the editor.
    for item, source in zip(doc["items"], sources, strict=True):
        if source:
            item["generation_id"] = str(source.id)
    return doc


@router.post("/{work_id}/timelines")
def link_timeline(
    work_id: uuid.UUID,
    data: TimelineLink,
    ctx: ProjectContext = EDIT_TIMELINE,
    db=DB,
):
    from app.models.timeline import Timeline
    from app.models.work import WorkTimeline
    from app.modules.timeline.service import _get_timeline

    db.scalar(select(Project).where(Project.id == ctx.project.id).with_for_update())
    work = get(db, ctx.project.id, work_id)
    if data.timeline_id:
        timeline = _get_timeline(db, ctx.project.id, data.timeline_id)
    else:
        # Repeated start clicks reuse this work's existing editing entry.
        existing = work_timelines(work_id, ctx, db)
        if existing:
            from app.modules.engineering.documents import sync_working

            sync_working(db, ctx, work_id, existing[0].id)
            return existing[0]
        timeline = Timeline(
            project_id=ctx.project.id, name=work.title, kind="main", created_by=ctx.user.id
        )
        db.add(timeline)
        db.flush()
    if not db.get(WorkTimeline, (work_id, timeline.id)):
        db.add(WorkTimeline(work_id=work_id, timeline_id=timeline.id))
        db.flush()
    from app.modules.engineering.documents import sync_working

    sync_working(db, ctx, work_id, timeline.id)
    return timeline
