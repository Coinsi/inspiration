import uuid

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.adapters.contracts import GenerationRequest
from app.core.database import get_db
from app.core.deps import ProjectContext, require_action
from app.core.localization import display, render_labels
from app.modules.generation import model_catalog as catalog
from app.modules.generation import model_management


def create_router(prefix, manage):
    router = APIRouter(prefix=prefix, tags=["creative-models"])
    MANAGE = manage
    context = Depends(manage)
    database = Depends(get_db, scope="function")

    @router.get("/management")
    def management(
        ctx: ProjectContext = context, db: Session = database
    ):
        return model_management.listing(db, ctx)

    @router.post("/management")
    def change(
        data: model_management.Change,
        ctx: ProjectContext = context,
        db: Session = database,
    ):
        return model_management.change(db, ctx, data)

    @router.get("")
    def listing(
        ctx: ProjectContext = Depends(MANAGE), db: Session = Depends(get_db, scope="function")
    ):
        directory = catalog.RouteDirectory(db, ctx.project.id)
        return [
            catalog.public(db, row, True, directory=directory)
            for row in catalog.rows(db, ctx.project.id)
        ]

    @router.post("")
    def create(
        data: catalog.CreativeModelIn,
        ctx: ProjectContext = Depends(MANAGE),
        db: Session = Depends(get_db, scope="function"),
    ):
        return catalog.public(db, catalog.save(db, ctx, data), True)

    @router.post("/import-profiles")
    def adopt(
        ctx: ProjectContext = Depends(MANAGE), db: Session = Depends(get_db, scope="function")
    ):
        return catalog.import_profiles(db, ctx)

    @router.post("/clear-default")
    def clear_default(
        data: catalog.ClearDefaultIn,
        ctx: ProjectContext = Depends(MANAGE),
        db: Session = Depends(get_db, scope="function"),
    ):
        return catalog.clear_default(db, ctx, data.modality)

    @router.post("/select-default")
    def select_default(
        data: catalog.DefaultModelIn,
        ctx: ProjectContext = Depends(MANAGE),
        db: Session = Depends(get_db, scope="function"),
    ):
        return catalog.public(db, catalog.select_default(db, ctx, data), True)

    @router.put("/{model_id}")
    def update(
        model_id: uuid.UUID,
        data: catalog.CreativeModelIn,
        ctx: ProjectContext = Depends(MANAGE),
        db: Session = Depends(get_db, scope="function"),
    ):
        return catalog.public(db, catalog.save(db, ctx, data, model_id), True)

    @router.post("/{model_id}/simulate")
    def simulate(
        model_id: uuid.UUID,
        data: GenerationRequest,
        ctx: ProjectContext = Depends(MANAGE),
        db: Session = Depends(get_db, scope="function"),
    ):
        model = catalog.get_model(db, ctx.project.id, model_id)
        if data.references and "aspect_ratio" in data.provider_params:
            caps = catalog.aggregate(db, model)
            params = caps.parameters_for_references(data.provider_params, data.references)
            data = data.model_copy(update={"provider_params": params})
        plan = catalog.plan(db, model, data)
        return {
            "estimate": catalog.estimate_plan(plan),
            "candidates": [
                {
                    k: c[k]
                    for k in (
                        "profile_id",
                        "channel_name",
                        "model_name",
                        "priority",
                        "weight",
                        "cost_points",
                    )
                }
                for c in plan["candidates"]
            ],
            "rejected": render_labels(plan["rejected"]),
            "message": display("generation.routingPreview"),
        }

    return router


router = create_router("/projects/{project_id}/creative-models", require_action("provider.manage"))
