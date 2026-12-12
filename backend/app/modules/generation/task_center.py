"""Bounded, read-only task browsing; execution continues through existing job commands."""

import uuid

from sqlalchemy import String, and_, case, cast, func, literal_column, or_, select

from app.core.errors import NotFound
from app.core.localization import msg
from app.models.asset import Asset
from app.models.creation import Creation
from app.models.generation import Generation
from app.models.generation import GenerationJob as Job
from app.models.identity import AuditLog
from app.models.shot import Shot
from app.models.storage import Blob
from app.models.timeline import Timeline
from app.models.work import CreativeWork
from app.modules.generation import schemas, service
from app.modules.generation.error_copy import job_error_text

ACTIVE = ("pending", "submitted", "running")


def base_query(project_id):
    title = case(
        (Job.target_type == "shot", func.coalesce(func.nullif(Shot.title, ""), Shot.code)),
        (Job.target_type == "asset", Asset.name),
        (Job.target_type == "timeline", Timeline.name),
        (Job.target_type == "creation", Creation.title),
        (Job.target_type == "work", CreativeWork.title),
        else_=None,
    )
    available = case(
        (Job.target_type == "shot", and_(Shot.id.is_not(None), Shot.deleted_at.is_(None))),
        (Job.target_type == "asset", and_(Asset.id.is_not(None), Asset.deleted_at.is_(None))),
        (Job.target_type == "creation", Creation.id.is_not(None)),
        (Job.target_type == "work", CreativeWork.id.is_not(None)),
        (
            Job.target_type == "timeline",
            and_(Timeline.id.is_not(None), Timeline.deleted_at.is_(None)),
        ),
        else_=False,
    )
    result_count = (
        select(func.count(Generation.id))
        .where(
            Generation.job_id == Job.id,
            Generation.is_job_output(),
            Generation.project_id == project_id,
            Generation.output_blob_hash.is_not(None),
        )
        .correlate(Job)
        .scalar_subquery()
    )
    query = select(
        Job.id,
        Job.target_id,
        Job.target_type,
        Job.status,
        Job.provider,
        Job.request_type,
        Job.created_at,
        Job.updated_at,
        Job.error,
        func.jsonb_build_object("system_error", Job.routing_state["system_error"]).label(
            "routing_state"
        ),
        func.coalesce(
            func.nullif(Job.input_snapshot["routing"]["name"].astext, ""),
            Job.input_snapshot["model_profile"]["display_name"].astext,
        ).label("model_name"),
        func.coalesce(Job.input_snapshot["operation"].astext, "generate").label("operation"),
        Job.cost_raw["warnings"].label("warnings"),
        Job.cost_raw["events"][-1]["message"].astext.label("last_event"),
        title.label("target_name"),
        available.label("target_available"),
        result_count.label("result_count"),
    )
    for model, kind in (
        (Shot, "shot"),
        (Asset, "asset"),
        (Timeline, "timeline"),
        (Creation, "creation"),
        (CreativeWork, "work"),
    ):
        query = query.outerjoin(
            model,
            and_(
                Job.target_type == kind, Job.target_id == model.id, model.project_id == project_id
            ),
        )
    return query.where(Job.project_id == project_id), title


def summary(job):
    return {
        "id": job.id,
        "target_type": job.target_type,
        "target_id": job.target_id,
        "target_name": job.target_name,
        "target_available": bool(job.target_available),
        "status": job.status,
        "provider": job.provider,
        "model_name": job.model_name,
        "request_type": job.request_type,
        "operation": job.operation,
        "created_at": job.created_at,
        "updated_at": job.updated_at,
        "error": job_error_text(job),
        "has_warnings": bool(job.warnings),
        "result_count": job.result_count,
        "last_event": job.last_event,
    }


def catalog(db, project_id, status="", operation="", search="", offset=0, limit=24):
    query, title = base_query(project_id)
    counts_query = select(Job.status).where(Job.project_id == project_id)
    if operation:
        condition = func.coalesce(Job.input_snapshot["operation"].astext, "generate") == operation
        query = query.where(condition)
        counts_query = counts_query.where(condition)
    if search.strip():
        term = search.strip()
        query = query.where(
            or_(
                cast(Job.id, String).icontains(term, autoescape=True),
                Job.provider.icontains(term, autoescape=True),
                title.icontains(term, autoescape=True),
            )
        )
    # Facets use the same type/search scope and count all rows, not just the current page.
    facet = (query.with_only_columns(Job.status) if search.strip() else counts_query).subquery()
    counts = dict(db.execute(select(facet.c.status, func.count()).group_by(facet.c.status)).all())
    if status == "active":
        query = query.where(Job.status.in_(ACTIVE))
    elif status:
        query = query.where(Job.status == status)
    total = (
        sum(counts.get(s, 0) for s in ACTIVE)
        if status == "active"
        else (counts.get(status, 0) if status else sum(counts.values()))
    )
    rows = db.execute(
        query.order_by(Job.created_at.desc(), Job.id.desc()).offset(offset).limit(limit + 1)
    ).all()
    return {
        "items": [summary(row) for row in rows[:limit]],
        "total": total,
        "counts": counts,
        "has_more": len(rows) > limit,
    }


def workspace(db, ctx, job_id):
    from app.core.permissions import can
    from app.modules.generation.model_routing import retry_allowed

    project_id = ctx.project.id
    query, _ = base_query(project_id)
    row = db.execute(query.add_columns(Job).where(Job.id == job_id)).one_or_none()
    if row is None:
        raise NotFound(msg("generation.taskNotFound"))
    job = row._mapping[Job]
    item = summary(row)
    outputs = db.execute(
        select(Generation, Blob.mime)
        .join(Blob, Blob.hash == Generation.output_blob_hash)
        .where(
            Generation.job_id == job_id,
            Generation.is_job_output(),
            Generation.project_id == project_id,
            Generation.output_blob_hash.is_not(None),
        )
        .order_by(Generation.created_at, Generation.id)
        .limit(100)
    ).all()
    retries = db.execute(
        query.where(Job.input_snapshot[literal_column("'retry_of'")].astext == str(job_id))
        .order_by(Job.created_at.desc(), Job.id.desc())
        .limit(21)
    ).all()
    # The retry parent is resolved in the current project; never link to an unverified ID.
    parent = None
    if job.input_snapshot.get("retry_of"):
        try:
            parent_id = uuid.UUID(str(job.input_snapshot["retry_of"]))
        except ValueError:
            parent_id = None
        if parent_id:
            row = db.execute(query.where(Job.id == parent_id)).first()
            parent = summary(row) if row else None
    permitted = can(ctx.role, "generation.trigger") and (
        job.target_type != "timeline" or can(ctx.role, "timeline.edit")
    )
    from app.modules.activity.details import object_links

    output_ids = [str(g.id) for g, _ in outputs]
    changes = []
    if output_ids:
        changes = db.execute(
            select(
                AuditLog.id,
                AuditLog.created_at,
                AuditLog.target_type,
                AuditLog.target_id,
                AuditLog.detail["previous_generation"].astext.label("previous_generation"),
            )
            .where(
                AuditLog.project_id == project_id,
                AuditLog.action == "generation.select",
                AuditLog.detail[literal_column("'generation'")].astext.in_(output_ids),
            )
            .order_by(AuditLog.created_at.desc(), AuditLog.id.desc())
            .limit(31)
        ).all()
    links = object_links(db, ctx, [(a.target_type, a.target_id) for a in changes[:30]])

    return {
        "summary": item,
        "job": service.describe_job(db, job),
        "can_cancel": permitted and job.status in ACTIVE,
        "can_retry": permitted
        and (not job.provider.startswith("personal_") or job.created_by == ctx.user.id)
        and item["target_available"]
        and job.status in ("failed", "canceled")
        and retry_allowed(job)
        and not retries,
        "outputs": [
            {**schemas.GenerationOut.model_validate(g).model_dump(mode="json"), "output_mime": mime}
            for g, mime in outputs
        ],
        "retry_parent": parent,
        "retries": [summary(r) for r in retries[:20]],
        "more_retries": len(retries) > 20,
        "changes": [
            {
                "id": a.id,
                "at": a.created_at,
                "target": link,
                "replaced": bool(a.previous_generation),
            }
            for a, link in zip(changes[:30], links, strict=True)
        ],
        "more_changes": len(changes) > 30,
    }
