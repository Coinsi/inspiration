"""Check browser bookmarks against current membership and live documents in one read."""

import uuid
from typing import Literal

from pydantic import BaseModel
from sqlalchemy import literal, select, tuple_, union_all
from sqlalchemy.orm import Session

from app.models.asset import Asset
from app.models.canvas import Canvas
from app.models.identity import Membership, Project
from app.models.narrative import Chapter, Novel, Scene, Script
from app.models.shot import Shot
from app.models.timeline import Timeline


class Target(BaseModel):
    project_id: uuid.UUID
    kind: Literal["chapter", "script", "scene", "shot", "asset", "timeline", "canvas"]
    id: uuid.UUID
    novel_id: uuid.UUID | None = None


def resolve(db: Session, user_id: uuid.UUID, targets: list[Target]):
    visible = (
        select(Project.id)
        .join(Membership, Membership.project_id == Project.id)
        .where(Membership.user_id == user_id, Project.deleted_at.is_(None))
    )
    queries = []
    for kind, model, title in (
        ("chapter", Chapter, Chapter.title),
        ("script", Script, Script.title),
        ("scene", Scene, Scene.title),
        ("shot", Shot, Shot.title),
        ("asset", Asset, Asset.name),
        ("timeline", Timeline, Timeline.name),
        ("canvas", Canvas, Canvas.name),
    ):
        items = [item for item in targets if item.kind == kind]
        if not items:
            continue
        project = Novel.project_id if model is Chapter else model.project_id
        query = (
            select(
                project.label("project_id"),
                literal(kind).label("kind"),
                model.id,
                title.label("title"),
            )
            .select_from(model)
            .where(project.in_(visible))
        )
        if model is Chapter:
            query = query.join(Novel, Chapter.novel_id == Novel.id).where(
                Novel.deleted_at.is_(None),
                tuple_(project, Chapter.id, Chapter.novel_id).in_(
                    [(item.project_id, item.id, item.novel_id) for item in items]
                ),
            )
        else:
            query = query.where(
                tuple_(project, model.id).in_([(item.project_id, item.id) for item in items])
            )
            if model is not Canvas:
                query = query.where(model.deleted_at.is_(None))
            if model is Shot:
                query = query.join(Scene, Shot.scene_id == Scene.id).where(
                    Scene.project_id == project, Scene.deleted_at.is_(None)
                )
            if model in (Scene, Shot):
                query = query.join(Script, Scene.script_id == Script.id).where(
                    Script.project_id == project, Script.deleted_at.is_(None)
                )
        queries.append(query)
    return db.execute(union_all(*queries)).mappings().all()
