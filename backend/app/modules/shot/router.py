"""shot 路由(对照 04 §3.5)。"""
import uuid

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.deps import ProjectContext, get_project_context, require_action
from app.models.enums import ProductionStatus
from app.modules.shot import schemas, service

router = APIRouter(prefix="/projects/{project_id}", tags=["shot"])
EDIT = require_action("shot.edit")
READ = Depends(get_project_context)
DB = Depends(get_db, scope="function")


@router.get("/scripts/{script_id}/storyboard-overview")
def script_overview(script_id: uuid.UUID, ctx: ProjectContext = Depends(get_project_context), db: Session = Depends(get_db, scope="function")):
    from app.modules.shot.script_board import overview

    return overview(db, ctx.project.id, script_id)


@router.get("/scenes/{scene_id}/shots", response_model=list[schemas.StoryboardShot])
def list_shots(scene_id: uuid.UUID, ctx: ProjectContext = Depends(get_project_context), db: Session = Depends(get_db, scope="function")):
    return service.storyboard_shots(db, ctx.project.id, scene_id)


@router.post("/scenes/{scene_id}/shots", response_model=schemas.ShotOut)
def create_shot(
    scene_id: uuid.UUID, data: schemas.ShotCreate,
    ctx: ProjectContext = Depends(EDIT), db: Session = Depends(get_db, scope="function"),
):
    return service.create_shot(db, ctx, scene_id, data)


@router.post("/scenes/{scene_id}/shots/reorder", response_model=list[schemas.ShotOut])
def reorder_shots(
    scene_id: uuid.UUID, data: schemas.ReorderIn,
    ctx: ProjectContext = Depends(EDIT), db: Session = Depends(get_db, scope="function"),
):
    return service.reorder_shots(db, ctx, scene_id, data.shot_ids)


@router.get("/scenes/{scene_id}/shots/removed", response_model=list[schemas.RemovedShotOut])
def removed_shots(
    scene_id: uuid.UUID, ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    return service.list_shots(db, ctx.project.id, scene_id, removed=True)


@router.post("/scenes/{scene_id}/shots/remove", response_model=schemas.ShotChangeCount)
def remove_shots(
    scene_id: uuid.UUID, data: schemas.ShotSelection, ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    return schemas.ShotChangeCount(changed=service.remove_shots(db, ctx, scene_id, data.shot_ids))


@router.post("/scenes/{scene_id}/shots/restore", response_model=schemas.ShotChangeCount)
def restore_shots(
    scene_id: uuid.UUID, data: schemas.ShotSelection, ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    return schemas.ShotChangeCount(changed=service.restore_shots(db, ctx, scene_id, data.shot_ids))


@router.post("/scenes/{scene_id}/shots/reconcile-references", response_model=schemas.ShotChangeCount)
def reconcile_references(
    scene_id: uuid.UUID, ctx: ProjectContext = Depends(EDIT), db: Session = Depends(get_db, scope="function"),
):
    return schemas.ShotChangeCount(changed=service.reconcile_references(db, ctx, scene_id))


@router.post("/scenes/{scene_id}/breakdown", response_model=list[schemas.ShotOut])
def breakdown_scene(
    scene_id: uuid.UUID, strategy: str | None = None,
    ctx: ProjectContext = Depends(EDIT), db: Session = Depends(get_db, scope="function"),
):
    return service.breakdown_scene(db, ctx, scene_id, strategy)


@router.delete("/shots/{shot_id}", status_code=204)
def delete_shot(shot_id: uuid.UUID, ctx: ProjectContext = Depends(EDIT), db: Session = Depends(get_db, scope="function")):
    service.delete_shot(db, ctx, shot_id)


@router.get("/shots", response_model=list[schemas.ShotOut])
def list_all_shots(
    status: ProductionStatus | None = None,
    novel_id: uuid.UUID | None = None,
    chapter_id: uuid.UUID | None = None,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    return service.list_all_shots(db, ctx.project.id, status, novel_id, chapter_id)


@router.get("/shots/board", response_model=schemas.BoardOut)
def board(ctx: ProjectContext = Depends(get_project_context), db: Session = Depends(get_db, scope="function")):
    return service.board(db, ctx.project.id)


@router.get("/shots/sources")
def shot_sources(
    ctx: ProjectContext = READ,
    db: Session = DB,
):
    from app.modules.shot import choices

    return choices.sources(db, ctx.project.id)


@router.get("/shots/choices")
def shot_choices(
    q: str = Query("", max_length=120),
    script_id: uuid.UUID | None = None,
    unlinked: bool = False,
    after: uuid.UUID | None = None,
    shot_id: uuid.UUID | None = None,
    ctx: ProjectContext = READ,
    db: Session = DB,
):
    from app.modules.shot import choices

    return choices.page(
        db, ctx.project.id, q=q, script_id=script_id, unlinked=unlinked,
        after=after, shot_id=shot_id,
    )


@router.get("/shots/{shot_id}", response_model=schemas.ShotOut)
def get_shot(shot_id: uuid.UUID, ctx: ProjectContext = Depends(get_project_context), db: Session = Depends(get_db, scope="function")):
    return service.get(db, ctx.project.id, shot_id)


@router.patch("/shots/{shot_id}", response_model=schemas.ShotOut)
def update_shot(
    shot_id: uuid.UUID, data: schemas.ShotUpdate,
    ctx: ProjectContext = Depends(EDIT), db: Session = Depends(get_db, scope="function"),
):
    return service.update(db, ctx, shot_id, data)


@router.put("/shots/{shot_id}/asset-refs", response_model=list[schemas.AssetRefOut])
def set_asset_refs(
    shot_id: uuid.UUID, data: schemas.SetAssetRefsIn,
    ctx: ProjectContext = Depends(EDIT), db: Session = Depends(get_db, scope="function"),
):
    return service.set_asset_refs(db, ctx, shot_id, data.refs)


@router.get("/shots/{shot_id}/asset-refs", response_model=list[schemas.AssetRefOut])
def list_asset_refs(shot_id: uuid.UUID, ctx: ProjectContext = Depends(get_project_context), db: Session = Depends(get_db, scope="function")):
    return service.list_asset_refs(db, ctx.project.id, shot_id)


@router.post("/shots/{shot_id}/transition", response_model=schemas.ShotOut)
def transition(
    shot_id: uuid.UUID, data: schemas.TransitionIn,
    ctx: ProjectContext = Depends(EDIT), db: Session = Depends(get_db, scope="function"),
):
    return service.transition(db, ctx, shot_id, data.to)


@router.get("/scenes/{scene_id}/visuals")
def scene_visuals(
    scene_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.shot.impact import scene_impact

    return scene_impact(db, ctx.project.id, scene_id)


@router.put("/scenes/{scene_id}/visuals")
def save_scene_visuals(
    scene_id: uuid.UUID,
    data: schemas.SceneVisuals,
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.shot.impact import scene_impact

    return scene_impact(db, ctx.project.id, scene_id, data)


@router.get("/shots/{shot_id}/compose-prompt", response_model=schemas.ComposeOut)
def compose_prompt(shot_id: uuid.UUID, media_type: str = "image", ctx: ProjectContext = Depends(get_project_context), db: Session = Depends(get_db, scope="function")):
    return service.compose_prompt(db, ctx.project.id, shot_id, media_type)


@router.get("/shots/{shot_id}/production-references", response_model=list[schemas.ProductionReference])
def production_references(
    shot_id: uuid.UUID, ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.shot.inputs import resolved

    return resolved(db, service.get(db, ctx.project.id, shot_id), preview=True)
