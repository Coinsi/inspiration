"""generation 路由(对照 04 §3.2 / §3.6)。"""

import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, File, Query, UploadFile
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.deps import ProjectContext, get_project_context, require_action
from app.core.permissions import can
from app.models.generation import GenerationJob
from app.modules.generation import jobs, schemas, service, shot_batches
from app.modules.generation.adoption import Adopt, Selection
from app.modules.generation.scene_import import router as scene_import_router
from app.modules.generation.uploads import store_uploaded_media

router = APIRouter(prefix="/projects/{project_id}", tags=["generation"])
router.include_router(shot_batches.router)
router.include_router(scene_import_router)
TRIGGER = require_action("generation.trigger")
PROVIDER_MANAGE = require_action("provider.manage")
QUOTA_MANAGE = require_action("quota.manage")


@router.post("/generations/{gen_id}/grid-split", response_model=list[schemas.GenerationOut])
def grid_split(
    gen_id: uuid.UUID,
    data: schemas.GridSplitIn,
    ctx: ProjectContext = Depends(TRIGGER),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.generation.grid_tools import split

    return split(db, ctx, gen_id, data)


@router.get("/character-presets")
def character_presets(ctx: ProjectContext = Depends(get_project_context)):
    from app.modules.generation.character_tools import catalog

    return catalog()


@router.post("/generations/{gen_id}/character-preview")
def character_preview(
    gen_id: uuid.UUID,
    data: schemas.CharacterToolIn,
    ctx: ProjectContext = Depends(TRIGGER),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.generation.character_tools import preview

    return preview(db, ctx, gen_id, data)


@router.post("/generations/{gen_id}/character", response_model=schemas.JobOut)
def character_generate(
    gen_id: uuid.UUID,
    data: schemas.CharacterToolIn,
    ctx: ProjectContext = Depends(TRIGGER),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.generation.character_tools import submit

    return submit(db, ctx, gen_id, data)


@router.get("/generations/{gen_id}/video-info")
def video_info(
    gen_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.generation.video_tools import metadata

    return metadata(db, ctx, gen_id)


@router.post("/generations/{gen_id}/video-tools", response_model=schemas.JobOut)
def video_tools(
    gen_id: uuid.UUID,
    data: schemas.VideoToolIn,
    ctx: ProjectContext = Depends(TRIGGER),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.generation.video_tools import submit

    return submit(db, ctx, gen_id, data)


@router.post("/generations/{gen_id}/inpaint", response_model=schemas.JobOut)
def inpaint(
    gen_id: uuid.UUID,
    data: schemas.InpaintIn,
    ctx: ProjectContext = Depends(TRIGGER),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.generation.editing import inpaint as submit_inpaint

    return submit_inpaint(db, ctx, gen_id, data)


@router.post("/prompts/optimize", response_model=schemas.OptimizedPrompt)
def optimize_prompt(
    data: schemas.OptimizePromptIn,
    ctx: ProjectContext = Depends(TRIGGER),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.generation.editing import optimize_prompt as optimize

    return optimize(db, ctx, data)


@router.get("/providers/{name}/capabilities")
def capabilities(
    name: str,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.generation.model_capabilities import creator_capabilities

    provider = service._provider_instance(db, ctx.project.id, name, user_id=ctx.user.id)
    return creator_capabilities(provider).model_dump(mode="json")


@router.get("/jobs", response_model=list[schemas.JobOut])
def list_jobs(
    status: str | None = None,
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    q = select(GenerationJob).where(GenerationJob.project_id == ctx.project.id)
    if status:
        q = q.where(GenerationJob.status == status)
    return list(db.scalars(q.order_by(GenerationJob.created_at.desc()).limit(limit).offset(offset)))


@router.get("/jobs/catalog")
def task_catalog(
    status: Literal[
        "", "active", "pending", "submitted", "running", "failed", "succeeded", "canceled"
    ] = "",
    operation: str = Query("", max_length=40),
    search: str = Query("", max_length=200),
    offset: int = Query(0, ge=0, le=100000),
    limit: int = Query(24, ge=1, le=100),
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.generation.task_center import catalog

    return catalog(db, ctx.project.id, status, operation, search, offset, limit)


@router.get("/jobs/{job_id}/workspace")
def task_workspace(
    job_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.generation.task_center import workspace

    return workspace(db, ctx, job_id)


@router.post("/jobs/{job_id}/cancel", response_model=schemas.JobOut)
def cancel_job(
    job_id: uuid.UUID,
    ctx: ProjectContext = Depends(TRIGGER),
    db: Session = Depends(get_db, scope="function"),
):
    return jobs.cancel(db, ctx, job_id)


@router.post("/jobs/{job_id}/retry", response_model=schemas.JobOut)
def retry_job(
    job_id: uuid.UUID,
    data: schemas.RetryIn | None = None,
    ctx: ProjectContext = Depends(TRIGGER),
    db: Session = Depends(get_db, scope="function"),
):
    return service.describe_job(
        db, jobs.retry(db, ctx, job_id, request_key=data.request_key if data else None)
    )


@router.post("/generations/{gen_id}/refine", response_model=schemas.JobOut)
def refine(
    gen_id: uuid.UUID,
    data: schemas.RefineIn,
    ctx: ProjectContext = Depends(TRIGGER),
    db: Session = Depends(get_db, scope="function"),
):
    return jobs.refine(db, ctx, gen_id, data)


@router.post("/timelines/{timeline_id}/render", response_model=schemas.JobOut)
def render(
    timeline_id: uuid.UUID,
    data: schemas.RenderIn,
    ctx: ProjectContext = Depends(require_action("timeline.edit")),
    db: Session = Depends(get_db, scope="function"),
):
    return jobs.render_timeline(db, ctx, timeline_id, data)


@router.post("/media/{target_type}/{target_id}/upload", response_model=schemas.GenerationOut)
def upload_media(
    target_type: Literal["shot", "asset"],
    target_id: uuid.UUID,
    file: UploadFile = File(...),
    ctx: ProjectContext = Depends(TRIGGER),
    db: Session = Depends(get_db, scope="function"),
):
    return store_uploaded_media(db, ctx, target_type, target_id, file)


# ── 供应商 / 配额 ──
@router.put("/providers", response_model=schemas.ProviderConfigOut)
def configure_provider(
    data: schemas.ProviderConfigIn,
    ctx: ProjectContext = Depends(PROVIDER_MANAGE),
    db: Session = Depends(get_db, scope="function"),
):
    return schemas.ProviderConfigOut.model_validate(service.configure_provider(db, ctx, data))


@router.get("/providers", response_model=list[schemas.ProviderConfigOut])
def list_providers(
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    # Some historic memberships use a role no longer offered in the UI. They
    # can still browse active models, but cannot see administrative entries.
    manage = can(ctx.membership.role, "provider.manage")
    return [
        schemas.ProviderConfigOut.model_validate(p)
        for p in service.list_providers(db, ctx.project.id, user_id=ctx.user.id)
        if manage or (p["enabled"] and not p["config"].get("hidden_from_catalog"))
    ]


@router.post("/providers/test")
def test_provider(
    data: schemas.ProviderConfigIn,
    ctx: ProjectContext = Depends(PROVIDER_MANAGE),
    db: Session = Depends(get_db, scope="function"),
):
    ok, message = service.test_provider(
        db, ctx.project.id, data.provider_name, data.kind, data.endpoint, data.token, data.config
    )
    return {"ok": ok, "message": message}


@router.put("/quota", response_model=schemas.QuotaOut)
def set_quota(
    data: schemas.QuotaIn,
    ctx: ProjectContext = Depends(QUOTA_MANAGE),
    db: Session = Depends(get_db, scope="function"),
):
    return schemas.QuotaOut.model_validate(service.set_quota(db, ctx, data))


@router.get("/quota", response_model=schemas.QuotaOut | None)
def get_quota(
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    q = service.get_project_quota(db, ctx.project.id)
    return schemas.QuotaOut.model_validate(q) if q else None


@router.get("/quota/overview", response_model=schemas.QuotaOverview)
def quota_overview(
    ctx: Annotated[ProjectContext, Depends(get_project_context)],
    db: Annotated[Session, Depends(get_db, scope="function")],
):
    return {
        "project_name": ctx.project.name,
        "project": service.get_project_quota(db, ctx.project.id),
        "member": service.get_member_quota(db, ctx.project.id, ctx.user.id),
    }


# ── 生成 ──
@router.post("/shots/{shot_id}/estimate", response_model=schemas.EstimateOut)
def estimate(
    shot_id: uuid.UUID,
    data: schemas.GenerateIn,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    return service.estimate(db, ctx, "shot", shot_id, data)


@router.post("/shots/{shot_id}/generate", response_model=schemas.JobOut)
def generate(
    shot_id: uuid.UUID,
    data: schemas.GenerateIn,
    ctx: ProjectContext = Depends(TRIGGER),
    db: Session = Depends(get_db, scope="function"),
):
    return service.describe_job(db, service.submit(db, ctx, "shot", shot_id, data, reuse_shot=True))


@router.post("/assets/{asset_id}/estimate", response_model=schemas.EstimateOut)
def estimate_asset(
    asset_id: uuid.UUID,
    data: schemas.GenerateIn,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    return service.estimate(db, ctx, "asset", asset_id, data)


@router.post("/assets/{asset_id}/generate", response_model=schemas.JobOut)
def generate_asset(
    asset_id: uuid.UUID,
    data: schemas.GenerateIn,
    ctx: ProjectContext = Depends(TRIGGER),
    db: Session = Depends(get_db, scope="function"),
):
    return service.describe_job(
        db, service.submit(db, ctx, "asset", asset_id, data, reuse_shot=True)
    )


@router.get("/jobs/{job_id}", response_model=schemas.JobOut)
def get_job(
    job_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    return service.describe_job(db, service.get_job(db, ctx.project.id, job_id))


@router.get("/generations", response_model=list[schemas.GenerationOut])
def list_generations(
    target_type: str = Query("shot"),
    target_id: uuid.UUID = Query(...),
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    items = service.list_generations(db, ctx.project.id, target_type, target_id)
    return _generation_outputs(db, items, target_type, target_id)


def _generation_outputs(db, items, target_type, target_id):
    from app.modules.narrative.script_sources import generation_source

    current = None
    if target_type == "shot" and any((g.input_refs or {}).get("script_source_revision") for g in items):
        current = generation_source(db, target_id, current=True)
    outputs = [schemas.GenerationOut.model_validate(g) for g in items]
    for output in outputs:
        saved = (output.input_refs or {}).get("script_source_revision")
        output.earlier_script = bool(saved and current and saved != current)
    return outputs


@router.get("/generations/{gen_id}", response_model=schemas.GenerationOut)
def get_generation(
    gen_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.generation import jobs

    g = jobs.source(db, ctx.project.id, gen_id)
    jobs.validate_target(db, ctx.project.id, g.target_type, g.target_id)
    return _generation_outputs(db, [g], g.target_type, g.target_id)[0]


@router.patch("/generations/{gen_id}", response_model=schemas.GenerationOut)
def patch_generation(
    gen_id: uuid.UUID,
    data: schemas.RatePatch,
    ctx: ProjectContext = Depends(TRIGGER),
    db: Session = Depends(get_db, scope="function"),
):
    return schemas.GenerationOut.model_validate(
        service.patch_generation(db, ctx.project.id, gen_id, data)
    )


@router.post("/generations/{gen_id}/select", response_model=schemas.GenerationOut)
def select_variant(
    gen_id: uuid.UUID,
    data: Selection | None = None,
    ctx: ProjectContext = Depends(TRIGGER),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.generation import adoption, jobs

    g = jobs.source(db, ctx.project.id, gen_id)
    return schemas.GenerationOut.model_validate(
        adoption.select_output(
            db,
            ctx,
            g,
            data.expected_generation_id if data else None,
            bool(data and "expected_generation_id" in data.model_fields_set),
        )
    )


@router.get("/adoption-targets")
def adoption_targets(
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.generation.adoption import destinations

    return destinations(db, ctx.project.id)


@router.get("/generations/{gen_id}/usage")
def generation_usage(
    gen_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.generation.adoption import usage

    return usage(db, ctx.project.id, gen_id)


@router.post("/generations/{gen_id}/adopt", response_model=schemas.GenerationOut)
def adopt_generation(
    gen_id: uuid.UUID,
    data: Adopt,
    ctx: ProjectContext = Depends(TRIGGER),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.generation.adoption import adopt

    return schemas.GenerationOut.model_validate(adopt(db, ctx, gen_id, data))
