"""Direct media turns reuse generation jobs without depending on an agent engine."""

import uuid

from sqlalchemy import select

from app.core.errors import CapabilityUnsupported
from app.core.localization import msg
from app.core.permissions import require
from app.models.conversation import ConversationMessage
from app.models.generation import Generation, GenerationJob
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
        jobs.retry(db, ctx, retry_job_id, defer_dispatch=True)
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


def sync(db, conversation_id):
    rows = db.execute(
        select(ConversationMessage, GenerationJob)
        .join(GenerationJob, GenerationJob.id == ConversationMessage.execution_id)
        .where(
            ConversationMessage.conversation_id == conversation_id,
            ConversationMessage.execution_kind == "generation",
            ConversationMessage.role == "assistant",
            ConversationMessage.status.in_(["queued", "running"]),
        )
    )
    for message, job in rows:
        publish(db, message, job)
    db.flush()


def publish(db, message, job):
    from app.modules.conversation.media_progress import project

    outputs = list(db.scalars(select(Generation).where(Generation.job_id == job.id)))
    message.status = STATES.get(job.status, "failed")
    message.error = job.error[:1000] if job.error else None
    message.context = {
        **message.context,
        "system_error": error_metadata(job_error_reference(job)),
        "simulated": job.provider == "mock",
        "system_media_reply": job.status in {"succeeded", "pending", "running", "submitted"},
        "outputs": [
            {
                "id": str(g.id),
                "type": g.output_type,
                "blob_hash": g.output_blob_hash,
                "thumbnail_hash": g.thumbnail_hash,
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
    elif job.status in {"pending", "running", "submitted"}:
        parts = media_reply(kind, "queued")
    message.content, message.context["system_copy"] = assemble(parts)


def control(db, ctx, message, data):
    require(ctx.role, "generation.trigger")
    if data.action != "cancel":
        raise CapabilityUnsupported(msg('conversation.theTaskCannotBePausedIfItFailsYou'))
    job = jobs.cancel(db, ctx, message.execution_id)
    publish(db, message, job)
