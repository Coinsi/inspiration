"""Versioned director documents shared by the editor and conversation reviews."""

from app.core import audit
from app.models.director import DirectorRevision, DirectorScene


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
