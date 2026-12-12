"""Versioned director documents shared by the editor and conversation reviews."""

from sqlalchemy import select

from app.core import audit
from app.core.errors import Conflict, NotFound
from app.core.localization import msg
from app.models.director import DirectorRevision, DirectorScene


def get(db, ctx, scene_id, lock=False):
    query = select(DirectorScene).where(
        DirectorScene.id == scene_id, DirectorScene.project_id == ctx.project.id
    )
    if lock:
        query = query.with_for_update().execution_options(populate_existing=True)
    row = db.scalar(query)
    if not row:
        raise NotFound(msg("director.theRehearsalSceneDoesNotExist"))
    return row


def save_scene(db, ctx, scene, data):
    if scene.revision != data.revision:
        raise Conflict(msg("director.theSceneAlreadyHasANewVersionPleaseKeepThe"))
    scene.name = data.name
    scene.document = data.document.model_dump(mode="json")
    scene.revision += 1
    remember(db, ctx, scene)
    db.flush()
    return scene


def create_scene(db, ctx, name, document):
    scene = DirectorScene(
        project_id=ctx.project.id,
        name=name,
        revision=0,
        document=document.model_dump(mode="json"),
        created_by=ctx.user.id,
    )
    db.add(scene)
    db.flush()
    remember(db, ctx, scene)
    return scene


def remember(db, ctx, c):
    db.add(
        DirectorRevision(
            scene_id=c.id,
            revision=c.revision,
            document={"name": c.name, "document": c.document},
            created_by=ctx.user.id,
        )
    )
    audit.record(
        db,
        action="director.save",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="director",
        target_id=c.id,
        detail={"revision": c.revision},
    )
