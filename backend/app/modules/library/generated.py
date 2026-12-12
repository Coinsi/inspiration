"""The generated collection indexes durable outputs without copying their files.

Using Generation as the collection entry makes publication atomic with job success,
includes historical results and keeps every existing media reference stable.
"""

from sqlalchemy import String, and_, cast, func, or_, select

from app.core.errors import NotFound
from app.core.localization import msg
from app.models.creation import Creation
from app.models.generation import Generation, GenerationJob
from app.models.material import GeneratedMaterialState
from app.models.storage import Blob
from app.models.work import CreativeWork


def query_for(project_id):
    return (
        select(Generation.id, Generation.output_type)
        .join(GenerationJob, Generation.job_id == GenerationJob.id)
        .join(Blob, Generation.output_blob_hash == Blob.hash)
        .where(
            Generation.project_id == project_id,
            GenerationJob.project_id == project_id,
            GenerationJob.status == "succeeded",
            Generation.output_type.in_(("image", "video", "audio")),
            Generation.provider.not_in(("upload", "local", "library")),
        )
    )


def _entries(db, project_id, stmt):
    from app.modules.generation.jobs import available_targets

    # Only the display names are needed from the potentially large job snapshots.
    rows = db.execute(
        stmt.outerjoin(
            Creation,
            and_(
                Generation.target_type == "creation",
                Creation.project_id == project_id,
                Creation.id == Generation.target_id,
            ),
        )
        .outerjoin(
            CreativeWork,
            and_(CreativeWork.id == Creation.work_id, CreativeWork.project_id == project_id),
        )
        .with_only_columns(
            Generation.id,
            Generation.job_id,
            Generation.target_type,
            Generation.target_id,
            Generation.output_type,
            Generation.prompt_snapshot,
            Generation.provider,
            Generation.model,
            Generation.created_at,
            Generation.thumbnail_hash,
            Generation.input_refs["routing"]["model_name"].astext.label("routing_name"),
            GenerationJob.input_snapshot["model_profile"]["display_name"].astext.label(
                "profile_name"
            ),
            Blob.hash,
            Blob.width,
            Blob.height,
            Blob.duration_ms,
            Blob.size_bytes,
            CreativeWork.id.label("work_id"),
            CreativeWork.title.label("work_title"),
            CreativeWork.script_id,
            GeneratedMaterialState,
        )
    ).all()
    valid = available_targets(
        db, project_id, (r for r in rows if r.output_type in ("image", "video"))
    )
    return [_entry(row, valid) for row in rows]


def _entry(g, valid):
    metadata = g.GeneratedMaterialState
    reference_available = (
        g.output_type in ("image", "video") and (g.target_type, g.target_id) in valid
    )
    return {
        "description": metadata.description if metadata else "",
        "tags": metadata.tags if metadata else [],
        "metadata_revision": metadata.metadata_revision if metadata else 1,
        "poster_hash": (metadata.poster_hash if metadata else None) or g.thumbnail_hash,
        "id": g.id,
        "work": {"id": g.work_id, "title": g.work_title, "script_id": g.script_id}
        if g.work_id
        else None,
        "job_id": g.job_id,
        "title": (metadata.name if metadata else None)
        or (g.prompt_snapshot or "AI 生成素材")[:120],
        "prompt": g.prompt_snapshot,
        "output_type": g.output_type,
        "blob_hash": g.hash,
        "model_name": g.routing_name or g.profile_name or g.model or g.provider,
        "provider": g.provider,
        "created_at": g.created_at,
        "width": g.width,
        "height": g.height,
        "duration_ms": g.duration_ms,
        "size_bytes": g.size_bytes,
        "target_type": g.target_type,
        "target_id": g.target_id,
        "reference_available": reference_available,
    }


def catalog(db, project_id, *, query="", kind=None, offset=0, limit=24):
    stmt = (
        query_for(project_id)
        .outerjoin(GeneratedMaterialState, GeneratedMaterialState.generation_id == Generation.id)
        .where(GeneratedMaterialState.deleted_at.is_(None))
    )
    if kind:
        stmt = stmt.where(Generation.output_type == kind)
    if query.strip():
        stmt = stmt.where(
            or_(
                Generation.prompt_snapshot.icontains(query.strip(), autoescape=True),
                Generation.model.icontains(query.strip(), autoescape=True),
                GeneratedMaterialState.name.icontains(query.strip(), autoescape=True),
                GeneratedMaterialState.description.icontains(query.strip(), autoescape=True),
                cast(GeneratedMaterialState.tags, String).icontains(query.strip(), autoescape=True),
            )
        )
    total = db.scalar(
        select(func.count()).select_from(stmt.with_only_columns(Generation.id).subquery())
    )
    items = _entries(
        db,
        project_id,
        stmt.order_by(Generation.created_at.desc(), Generation.id).offset(offset).limit(limit),
    )
    return {
        "items": items,
        "total": total,
        "offset": offset,
        "limit": limit,
    }


def detail(db, project_id, generation_id):
    items = _entries(
        db,
        project_id,
        query_for(project_id)
        .outerjoin(GeneratedMaterialState, GeneratedMaterialState.generation_id == Generation.id)
        .where(Generation.id == generation_id),
    )
    if not items:
        raise NotFound(msg("library.theMaterialDoesNotExist"))
    return items[0]
