import uuid
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, File, Form, Query, UploadFile
from fastapi.responses import FileResponse
from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import JSONB, JSONPATH
from sqlalchemy.orm import Session
from starlette.background import BackgroundTask

from app.core.database import get_db
from app.core.deps import ProjectContext, get_project_context, require_action
from app.core.errors import NotFound
from app.core.localization import msg
from app.models.canvas import Canvas, CanvasRevision
from app.modules.canvas import schemas, service

router = APIRouter(prefix="/projects/{project_id}/canvases", tags=["canvas"])
DB = Depends(get_db, scope="function")
READ = Depends(get_project_context)
EDIT = Depends(require_action("canvas.edit"))
RUN = Depends(require_action("generation.trigger"))


@router.get("")
def listing(
    ctx: ProjectContext = READ,
    db: Session = DB,
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=51),
    q: str = Query("", max_length=255),
    sort: Literal["created", "updated", "name"] = "created",
    summary: bool = False,
    covers: bool = False,
):
    query = select(Canvas.id, Canvas.name, Canvas.revision, Canvas.updated_at).where(
        Canvas.project_id == ctx.project.id
    )
    if summary:
        first = Canvas.document["nodes"][0]["data"]
        query = query.add_columns(
            func.jsonb_array_length(Canvas.document["nodes"]).label("node_count"),
            func.jsonb_array_length(Canvas.document["edges"]).label("edge_count"),
            func.left(
                func.coalesce(func.nullif(first["text"].astext, ""), first["label"].astext), 100
            ).label("excerpt"),
        )
    if summary and covers:
        # Project only the pinned ids for this page. No full graph or version
        # history is needed to draw the three stills in each cover.
        query = query.add_columns(
            func.jsonb_path_query_array(
                Canvas.document,
                func.cast("$.nodes[*].data.generation_id ? (@ != null)", JSONPATH),
                type_=JSONB,
            ).label("pins")
        )
    if q.strip():
        query = query.where(Canvas.name.icontains(q.strip(), autoescape=True))
    order = {
        "created": Canvas.created_at.desc(),
        "updated": Canvas.updated_at.desc(),
        "name": Canvas.name,
    }
    rows = db.execute(query.order_by(order[sort], Canvas.id).offset(offset).limit(limit))
    items = [dict(row) for row in rows.mappings()]
    if summary and covers:
        pins = [[uuid.UUID(key) for key in item.pop("pins")[:12]] for item in items]
        sources = service.load_sources(db, ctx.project.id, {key for keys in pins for key in keys})
        for item, keys in zip(items, pins, strict=True):
            hashes = dict.fromkeys(
                sources[key].output_blob_hash
                for key in keys
                if key in sources and sources[key].output_type in ("image", "video")
            )
            item["covers"] = list(hashes)[:3]
    return items


@router.post("")
def create(data: schemas.Create, ctx: ProjectContext = EDIT, db: Session = DB):
    return service.out(service.create_canvas(db, ctx, data.name))


@router.get("/{canvas_id}")
def read(canvas_id: uuid.UUID, ctx: ProjectContext = READ, db: Session = DB):
    result = service.out(service.get_canvas(db, ctx.project.id, canvas_id))
    # Include off-screen pins in the reel even when the flow virtualizes cards.
    pinned = {
        uuid.UUID(key)
        for node in result["document"].get("nodes", [])
        if (key := node["data"].get("generation_id"))
    }
    if pinned:
        sources = service.load_sources(db, ctx.project.id, pinned)
        result["pins"] = {
            str(key): {"hash": row.output_blob_hash, "type": row.output_type}
            for key, row in sources.items()
        }
    return result


@router.put("/{canvas_id}")
def save(canvas_id: uuid.UUID, data: schemas.Save, ctx: ProjectContext = EDIT, db: Session = DB):
    return service.save(db, ctx, canvas_id, data)


@router.get("/{canvas_id}/history")
def history(
    canvas_id: uuid.UUID, ctx: ProjectContext = READ, db: Session = DB, offset: int = Query(0, ge=0)
):
    service.get_canvas(db, ctx.project.id, canvas_id)
    return [
        {"revision": r.revision, "created_at": r.created_at}
        for r in db.scalars(
            select(CanvasRevision)
            .where(CanvasRevision.canvas_id == canvas_id)
            .order_by(CanvasRevision.revision.desc())
            .offset(offset)
            .limit(50)
        )
    ]


@router.post("/{canvas_id}/history/{revision}/restore")
def restore(
    canvas_id: uuid.UUID,
    revision: int,
    data: schemas.RevisionIn,
    ctx: ProjectContext = EDIT,
    db: Session = DB,
):
    service.get_canvas(db, ctx.project.id, canvas_id, True)
    old = db.scalar(
        select(CanvasRevision).where(
            CanvasRevision.canvas_id == canvas_id, CanvasRevision.revision == revision
        )
    )
    if not old:
        raise NotFound(msg('canvas.historicalVersionsDoNotExist'))
    return service.save(
        db,
        ctx,
        canvas_id,
        schemas.Save(
            name=old.document["name"],
            revision=data.revision,
            document=schemas.Document.model_validate(old.document),
        ),
    )


@router.post("/{canvas_id}/runs")
def start_run(
    canvas_id: uuid.UUID, data: schemas.StartRun, ctx: ProjectContext = RUN, db: Session = DB
):
    return service.start_run(db, ctx, canvas_id, data)


@router.get("/{canvas_id}/runs")
def runs(
    canvas_id: uuid.UUID,
    ctx: ProjectContext = READ,
    db: Session = DB,
    offset: int = Query(0, ge=0),
    known: str = Query("", max_length=659, pattern=r"^([0-9a-f]{32}(,[0-9a-f]{32}){0,19})?$"),
):
    return service.run_page(db, ctx, canvas_id, offset, known.split(",") if known else ())


@router.post("/{canvas_id}/runs/{run_id}/control")
def control(
    canvas_id: uuid.UUID,
    run_id: uuid.UUID,
    data: schemas.Control,
    ctx: ProjectContext = RUN,
    db: Session = DB,
):
    return service.control(db, ctx, canvas_id, run_id, data.action)


@router.post("/{canvas_id}/import")
def import_media(
    canvas_id: uuid.UUID,
    file: Annotated[UploadFile, File()],
    request_key: Annotated[uuid.UUID, Form()],
    source_generation_id: Annotated[uuid.UUID | None, Form()] = None,
    ctx: ProjectContext = EDIT,
    db: Session = DB,
):
    from app.modules.canvas.tools import import_file
    from app.modules.generation.schemas import GenerationOut

    return GenerationOut.model_validate(
        import_file(db, ctx, canvas_id, request_key, file, source_generation_id)
    )


@router.get("/{canvas_id}/export")
def export(canvas_id: uuid.UUID, ctx: ProjectContext = READ, db: Session = DB):
    from app.modules.canvas.tools import bundle

    filename = bundle(db, ctx, canvas_id)
    return FileResponse(
        filename,
        media_type="application/zip",
        filename="canvas-workspace.zip",
        background=BackgroundTask(Path(filename).unlink, missing_ok=True),
    )


@router.post("/{canvas_id}/validate")
def validate_document(
    canvas_id: uuid.UUID, data: schemas.Document, ctx: ProjectContext = READ, db: Session = DB
):
    service.get_canvas(db, ctx.project.id, canvas_id)
    return service.validate(db, ctx.project.id, data.model_dump(mode="json"))
