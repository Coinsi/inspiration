import uuid
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query, Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.deps import ProjectContext, get_project_context, require_action
from app.models.harness import ProductionEvent, ProductionRun
from app.modules.harness import memory, project_tools, schemas, service
from app.modules.harness.error_copy import localized_error
from app.modules.harness.kernel_control import SwitchKernelRequest, switch

router = APIRouter(prefix="/projects/{project_id}/production", tags=["production"])
DB = Depends(get_db, scope="function")
READ = Depends(get_project_context)
RUN = Depends(require_action("agent.run"))
View = Literal["full", "inspector"]


class GuidanceConfirmation(schemas.Strict):
    request_key: uuid.UUID
    expected_revision: int


class GuidanceSubmission(GuidanceConfirmation):
    text: str
    task_ids: list[uuid.UUID] = []
    references: list[dict] = []


@router.get("/runtime")
def runtime_status(ctx: ProjectContext = RUN, db: Session = DB):
    from app.adapters.e2b_runner import MAX_INPUT, configured
    from app.core.config import settings
    from app.models.harness import ProductionWorker
    from app.modules.harness.sandbox_tools import daily_usage

    worker = db.get(ProductionWorker, settings.temporal_target)
    enabled = configured()
    return {
        "orchestrator": settings.production_orchestrator,
        "temporal_seen_at": worker.seen_at if worker else None,
        "sandbox": {
            "available": enabled,
            "input_limit": MAX_INPUT,
            "timeout_seconds": settings.e2b_sandbox_timeout_seconds,
            "remaining": max(0, settings.e2b_daily_limit - daily_usage(db, ctx.user.id))
            if enabled else 0,
        },
        "memory": {"available": True},
    }


@router.get("/commands")
def composer_commands(
    search: str = Query("", max_length=120),
    kind: Literal["skill", "prompt", "fragment"] | None = None,
    offset: int = Query(0, ge=0, le=10000),
    limit: int = Query(18, ge=1, le=40),
    ctx: ProjectContext = RUN,
    db: Session = DB,
):
    return project_tools.composer_commands(db, ctx, search.strip(), kind, offset, limit)


@router.get("/resources")
def list_resources(
    filters: Annotated[project_tools.Browse, Query()], ctx: ProjectContext = RUN, db: Session = DB
):
    return project_tools.browse(db, ctx, None, filters)


@router.get("/resources/{kind}/{resource_id}")
def read_resource(
    kind: project_tools.Kind,
    resource_id: uuid.UUID,
    expected_updated_at: datetime | None = None,
    offset: int = Query(0, ge=0, le=100_000_000),
    limit: int = Query(6000, ge=100, le=12000),
    plain_text: bool = False,
    ctx: ProjectContext = RUN,
    db: Session = DB,
):
    return project_tools.read(
        db, ctx, None,
        project_tools.Read(
            kind=kind, id=resource_id, offset=offset, limit=limit,
            expected_updated_at=expected_updated_at
        ),
        plain_text=plain_text,
    )


@router.get("/memories/capture/{source_id}")
def memory_capture_status(source_id: uuid.UUID, ctx: ProjectContext = RUN, db: Session = DB):
    return memory.capture_status(db, ctx, source_id)


@router.get("/memories")
def memories(work_id: uuid.UUID | None = None, ctx: ProjectContext = RUN, db: Session = DB):
    return memory.listing(db, ctx, work_id)


@router.post("/memories")
def update_memory(data: memory.Mutation, ctx: ProjectContext = RUN, db: Session = DB):
    return memory.mutate(db, ctx, data)


@router.post("/runs")
def create(data: schemas.Create, ctx: ProjectContext = RUN, db: Session = DB):
    return service.create(db, ctx, data)


@router.get("/runs")
def listing(ctx: ProjectContext = READ, db: Session = DB, offset: int = Query(0, ge=0)):
    rows = db.scalars(
        select(ProductionRun)
        .where(ProductionRun.project_id == ctx.project.id, ProductionRun.created_by == ctx.user.id)
        .order_by(ProductionRun.created_at.desc())
        .offset(offset)
        .limit(30)
    )
    return [service.out(db, run, False) for run in rows]


@router.get("/runs/{run_id}")
def read(
    run_id: uuid.UUID,
    response: Response,
    ctx: ProjectContext = READ,
    db: Session = DB,
    view: View = "full",
    known: Annotated[str | None, Query(pattern=r"^[0-9a-f]{32}$")] = None,
):
    response.headers["Cache-Control"] = "private, no-store"
    if view == "inspector":
        from app.modules.harness.inspector import read as inspect_run

        data = inspect_run(db, ctx, run_id, known)
        if data is None:
            return Response(status_code=204, headers={"Cache-Control": "private, no-store"})
        return data
    return service.out(db, service.get_run(db, ctx, run_id))


@router.get("/runs/{run_id}/mask-preview")
def mask_preview(
    run_id: uuid.UUID,
    response: Response,
    preview_key: Annotated[str, Query(pattern=r"^[0-9a-f]{64}$")],
    ctx: ProjectContext = RUN,
    db: Session = DB,
):
    from app.modules.harness.inpaint_plan import preview

    response.headers["Cache-Control"] = "private, no-store"
    return preview(db, ctx, run_id, preview_key)


@router.get("/runs/{run_id}/events")
def events(
    run_id: uuid.UUID, ctx: ProjectContext = READ, db: Session = DB, after: int = Query(0, ge=0)
):
    from app.core.errors import NotFound
    from app.core.localization import msg

    if db.scalar(select(ProductionRun.id).where(*service.visible_run(ctx, run_id))) is None:
        raise NotFound(msg("harness.theProductionTaskDoesNotExist"))
    rows = db.scalars(
        select(ProductionEvent)
        .where(ProductionEvent.run_id == run_id, ProductionEvent.sequence > after)
        .order_by(ProductionEvent.sequence)
        .limit(100)
    )
    return [
        {
            "id": row.id,
            "sequence": row.sequence,
            "kind": row.kind,
            "payload": localized_error(row.payload)
            if "code" in (row.payload or {})
            else row.payload,
            "created_at": row.created_at,
        }
        for row in rows
    ]


@router.post("/runs/{run_id}/control")
def control(
    run_id: uuid.UUID, data: schemas.Control, ctx: ProjectContext = RUN, db: Session = DB,
    view: View = "full",
):
    return service.control(db, ctx, run_id, data, view=view)


@router.post("/runs/{run_id}/kernel")
def switch_kernel(
    run_id: uuid.UUID, data: SwitchKernelRequest, ctx: ProjectContext = RUN, db: Session = DB,
    view: View = "full",
):
    return switch(db, ctx, run_id, data, view=view)


@router.post("/runs/{run_id}/guidance/{guidance_id}/confirm")
def confirm_guidance(
    run_id: uuid.UUID,
    guidance_id: uuid.UUID,
    data: GuidanceConfirmation,
    ctx: ProjectContext = RUN,
    db: Session = DB,
    view: View = "full",
):
    from app.modules.harness.guidance import confirm

    return confirm(
        db, ctx, run_id, guidance_id, data.request_key, data.expected_revision, view=view
    )


@router.post("/runs/{run_id}/guidance")
def submit_guidance(
    run_id: uuid.UUID, data: GuidanceSubmission, ctx: ProjectContext = RUN, db: Session = DB,
    view: View = "full",
):
    from app.modules.harness.guidance import receive

    # User text is stored even if the graph progressed while the form was open.
    # Fixed task/reference anchors are revalidated by receive, never guessed.
    receive(
        db,
        ctx,
        run_id,
        data.request_key,
        data.text,
        {"task_ids": data.task_ids, "references": data.references},
    )
    if view == "inspector":
        from app.modules.harness.inspector import read as inspect_run

        db.flush()
        return inspect_run(db, ctx, run_id)
    return service.out(db, service.get_run(db, ctx, run_id))
