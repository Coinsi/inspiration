import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.deps import ProjectContext, require_action
from app.core.localization import display
from app.modules.generation import channels, presets
from app.modules.generation.model_capabilities import guide


class ModelBatchIn(BaseModel):
    models: list[channels.ModelIn] = Field(min_length=1, max_length=100)


def create_router(prefix, manage):
    router = APIRouter(prefix=prefix, tags=["model-channels"])
    MANAGE = manage

    def save_model(db, ctx, channel_id, data, model_id=None):
        channel, rows = channels.save_models(db, ctx, channel_id, [data], model_id=model_id)
        return channels.public_model(rows[0], channel.endpoint)

    @router.get("")
    def catalog(
        ctx: ProjectContext = Depends(MANAGE), db: Session = Depends(get_db, scope="function")
    ):
        return channels.catalog(db, ctx.project.id)

    @router.post("")
    def create(
        data: channels.ChannelIn,
        ctx: ProjectContext = Depends(MANAGE),
        db: Session = Depends(get_db, scope="function"),
    ):
        row = channels.save_channel(db, ctx, data)
        return {"id": row.id}

    @router.post("/check")
    def check(
        data: channels.ChannelIn,
        channel_id: uuid.UUID | None = None,
        ctx: ProjectContext = Depends(MANAGE),
        db: Session = Depends(get_db, scope="function"),
    ):
        result = channels.check_connection(db, ctx, data, channel_id)
        return {
            "message": display(
                "generation.addressAndAuthenticationPassedModelDirectoryIsReadableActual"
            ),
            "model_count": len(result["models"]),
        }

    @router.post("/{channel_id}/models/batch")
    def batch(
        channel_id: uuid.UUID,
        data: ModelBatchIn,
        ctx: ProjectContext = Depends(MANAGE),
        db: Session = Depends(get_db, scope="function"),
    ):
        channel, rows = channels.save_models(db, ctx, channel_id, data.models)
        return [channels.public_model(row, channel.endpoint) for row in rows]

    @router.post("/import-legacy")
    def import_legacy(
        ctx: ProjectContext = Depends(MANAGE), db: Session = Depends(get_db, scope="function")
    ):
        return channels.import_legacy(db, ctx)

    @router.get("/presets")
    def preset_catalog(ctx: ProjectContext = Depends(MANAGE)):
        return presets.catalog()

    @router.post("/connect")
    def connect(
        data: presets.ConnectIn,
        ctx: ProjectContext = Depends(MANAGE),
        db: Session = Depends(get_db, scope="function"),
    ):
        return presets.connect(db, ctx, data)

    @router.put("/{channel_id}")
    def update(
        channel_id: uuid.UUID,
        data: channels.ChannelIn,
        ctx: ProjectContext = Depends(MANAGE),
        db: Session = Depends(get_db, scope="function"),
    ):
        row = channels.save_channel(db, ctx, data, channel_id)
        return {"id": row.id}

    @router.get("/{channel_id}/model-capabilities")
    def model_capabilities(
        channel_id: uuid.UUID,
        ctx: Annotated[ProjectContext, Depends(MANAGE)],
        db: Annotated[Session, Depends(get_db, scope="function")],
        model: str = Query(min_length=1, max_length=128),
        modality: Literal["text", "image", "video", "audio"] = "text",
        protocol: str = Query(max_length=64),
        sdk_provider: str = Query(default="openai", max_length=40),
    ):
        return guide(
            channels.channel(db, ctx.project.id, channel_id),
            model,
            modality,
            protocol,
            sdk_provider,
        )

    @router.post("/{channel_id}/discover")
    def discover(
        channel_id: uuid.UUID,
        purpose: Literal["text", "image", "video", "audio"] | None = None,
        ctx: ProjectContext = Depends(MANAGE),
        db: Session = Depends(get_db, scope="function"),
    ):
        return channels.discover(db, ctx, channel_id, purpose)

    @router.post("/{channel_id}/models")
    def add_model(
        channel_id: uuid.UUID,
        data: channels.ModelIn,
        ctx: ProjectContext = Depends(MANAGE),
        db: Session = Depends(get_db, scope="function"),
    ):
        return save_model(db, ctx, channel_id, data)

    @router.put("/{channel_id}/models/{model_id}")
    def update_model(
        channel_id: uuid.UUID,
        model_id: uuid.UUID,
        data: channels.ModelIn,
        ctx: ProjectContext = Depends(MANAGE),
        db: Session = Depends(get_db, scope="function"),
    ):
        return save_model(db, ctx, channel_id, data, model_id)

    @router.post("/{channel_id}/reset")
    def reset(
        channel_id: uuid.UUID,
        data: channels.ResetConnectionIn,
        ctx: Annotated[ProjectContext, Depends(MANAGE)],
        db: Annotated[Session, Depends(get_db, scope="function")],
    ):
        return channels.reset_channel(db, ctx, channel_id, data)

    @router.delete("/{channel_id}", status_code=204)
    def remove(
        channel_id: uuid.UUID,
        revision: int = Query(ge=1),
        ctx: ProjectContext = Depends(MANAGE),
        db: Session = Depends(get_db, scope="function"),
    ):
        channels.remove_channel(db, ctx, channel_id, revision)

    return router


router = create_router("/projects/{project_id}/model-channels", require_action("provider.manage"))
