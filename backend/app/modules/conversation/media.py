"""Direct media turns reuse generation jobs without depending on an agent engine."""

import uuid
from collections import defaultdict

from sqlalchemy import select
from sqlalchemy.orm import load_only

from app.core.errors import CapabilityUnsupported
from app.core.localization import msg
from app.core.permissions import require
from app.models.conversation import Conversation, ConversationMessage
from app.models.generation import Generation, GenerationJob
from app.models.storage import Blob
from app.modules.generation import jobs, workbench
from app.modules.generation.error_copy import job_error_reference
from app.modules.harness.error_copy import error_metadata

STATES = {
    "pending": "queued",
    "queued": "queued",
    "submitted": "running",
    "running": "running",
    "succeeded": "completed",
    "failed": "failed",
    "canceled": "cancelled",
}


def start(db, ctx, conversation, message, data, *, retry_job_id=None):
    require(ctx.role, "generation.trigger")
    job = (
        jobs.retry(
            db,
            ctx,
            retry_job_id,
            defer_dispatch=True,
            request_key=uuid.uuid5(conversation.id, str(data.request_key)),
        )
        if retry_job_id
        else workbench.create_job(
            db,
            ctx,
            workbench.Create(
                **data.media.model_dump(),
                prompt_override=data.content,
                request_key=uuid.uuid5(conversation.id, str(data.request_key)),
                work_id=conversation.work_id,
                skills=data.skills,
                count=1,
            ),
        )
    )
    message.execution_kind = "generation"
    message.execution_id = job.id
    message.context = {
        "mode": data.mode,
        "model_provider": data.model_provider,
        "scope": [],
        "skills": [s.model_dump(mode="json") for s in data.skills],
        "media": data.media.model_dump(mode="json"),
    }
    return job


def refresh(db, conversation, messages):
    active = [
        m
        for m in messages
        if m.conversation_id == conversation.id
        and m.execution_kind == "generation"
        and m.role == "assistant"
        and m.status in {"queued", "running"}
    ]
    if not active:
        return
    jobs = {
        job.id: job
        for job in db.scalars(
            select(GenerationJob)
            .where(
                GenerationJob.project_id == conversation.project_id,
                GenerationJob.created_by == conversation.created_by,
                GenerationJob.id.in_({m.execution_id for m in active}),
            )
            .options(
                load_only(
                    GenerationJob.id,
                    GenerationJob.status,
                    GenerationJob.error,
                    GenerationJob.provider,
                    GenerationJob.request_type,
                    GenerationJob.routing_state,
                    GenerationJob.created_at,
                    GenerationJob.updated_at,
                )
            )
        )
    }
    outputs = _outputs(db, conversation.project_id, jobs.keys())
    for message in active:
        job = jobs.get(message.execution_id)
        if job:
            _apply_projection(message, job, outputs[job.id])


def sync(db, conversation_id):
    conversation = db.get(Conversation, conversation_id)
    if not conversation:
        return
    rows = db.scalars(
        select(ConversationMessage).where(
            ConversationMessage.conversation_id == conversation_id,
            ConversationMessage.execution_kind == "generation",
            ConversationMessage.role == "assistant",
            ConversationMessage.status.in_(["queued", "running"]),
        )
    )
    refresh(db, conversation, rows)
    db.flush()


def _outputs(db, project_id, job_ids):
    outputs = defaultdict(list)
    if job_ids:
        for record in db.execute(
            select(
                Generation.job_id,
                Generation.id,
                Generation.output_type,
                Generation.output_blob_hash,
                Generation.thumbnail_hash,
                Blob.width, Blob.height, Blob.duration_ms,
            )
            .outerjoin(Blob, Blob.hash == Generation.output_blob_hash)
            .where(
                Generation.project_id == project_id,
                Generation.job_id.in_(job_ids),
                Generation.is_job_output(),
                Generation.output_blob_hash.is_not(None),
            )
            .order_by(Generation.created_at, Generation.id)
        ):
            outputs[record.job_id].append(record)
    return outputs


def publish(db, message, job):
    _apply_projection(message, job, _outputs(db, job.project_id, [job.id])[job.id])


def _apply_projection(message, job, outputs):
    from app.modules.conversation.media_progress import project

    message.status = STATES.get(job.status, "failed")
    message.error = job.error[:1000] if job.error else None
    message.context = {
        **message.context,
        "system_error": error_metadata(job_error_reference(job)),
        "simulated": job.provider == "mock",
        "system_media_reply": job.status
        in {"succeeded", "pending", "queued", "running", "submitted"},
        "outputs": [
            {
                "id": str(g.id),
                "type": g.output_type,
                "blob_hash": g.output_blob_hash,
                "thumbnail_hash": g.thumbnail_hash,
                **{
                    name: getattr(g, name) for name in ("width", "height", "duration_ms")
                    if getattr(g, name)
                },
            }
            for g in outputs
            if g.output_blob_hash
        ],
    }
    message.context["media_progress"] = project(
        job.request_type, job=job, completed_outputs=len(message.context["outputs"])
    )
    from app.modules.conversation.reply_copy import assemble, media_reply

    kind = job.request_type
    parts = []
    if job.status == "succeeded":
        parts = media_reply(kind, "ready", job.provider == "mock")
    elif job.status in {"pending", "queued", "running", "submitted"}:
        parts = media_reply(kind, "queued")
    message.content, message.context["system_copy"] = assemble(parts)


def control(db, ctx, message, data):
    require(ctx.role, "generation.trigger")
    if data.action != "cancel":
        raise CapabilityUnsupported(msg('conversation.theTaskCannotBePausedIfItFailsYou'))
    job = jobs.cancel(db, ctx, message.execution_id)
    publish(db, message, job)
