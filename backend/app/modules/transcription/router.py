import uuid

from fastapi import APIRouter, Depends, Query
from fastapi.responses import Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core import audit
from app.core.database import get_db
from app.core.deps import ProjectContext, get_project_context, recheck_action, require_action
from app.core.errors import Conflict
from app.core.localization import msg
from app.models.transcription import TranscriptionRun
from app.modules.media.subtitles import export_srt
from app.modules.transcription import schemas, service
from app.modules.transcription.commands import Command

router = APIRouter(prefix="/projects/{project_id}/transcriptions", tags=["transcription"])
DB = Depends(get_db, scope="function")
READ = Depends(get_project_context)
EDIT = Depends(require_action("asset.edit"))
RECHECK = Depends(recheck_action("asset.edit"))


@router.get("")
def listing(
    version_id: uuid.UUID | None = None,
    offset: int = Query(0, ge=0),
    ctx: ProjectContext = READ,
    db: Session = DB,
):
    q = service.visible(service.projection(), ctx.project.id)
    if version_id:
        q = q.where(TranscriptionRun.version_id == version_id)
    return [
        service.out(r, False)
        for r in db.execute(
            q.order_by(TranscriptionRun.created_at.desc(), TranscriptionRun.id)
            .offset(offset)
            .limit(50)
        )
    ]


def _probe(db, recheck):
    # No writes yet. Release the request lock, connection and every source
    # snapshot while waiting for the provider. Re-read them after the probe.
    db.rollback()
    key = service.resolve_model_key()
    return recheck(), key


@router.post("")
def start(
    data: schemas.Create, ctx: ProjectContext = EDIT, db: Session = DB, recheck=RECHECK,
):
    command = Command(ctx, "start", data)
    if receipt := command.replay(db, ctx):
        return receipt
    source = service.source(db, ctx, data.version_id)
    if source.active_id:
        return command.acknowledge(db, service.out(service.get(db, ctx, source.active_id)))
    ctx, key = _probe(db, recheck)
    if receipt := command.replay(db, ctx):
        return receipt
    result = service.start(db, ctx, data, model_key=key)
    return command.acknowledge(db, result)


@router.get("/{run_id}")
def read(run_id: uuid.UUID, ctx: ProjectContext = READ, db: Session = DB):
    return service.out(service.get(db, ctx, run_id))


@router.put("/{run_id}")
def save(run_id: uuid.UUID, data: schemas.Save, ctx: ProjectContext = EDIT, db: Session = DB):
    command = Command(ctx, "save", data, run_id)
    if receipt := command.replay(db, ctx):
        return receipt
    return command.acknowledge(db, service.save(db, ctx, run_id, data))


@router.post("/{run_id}/publish")
def publish(
    run_id: uuid.UUID, data: schemas.Revision, ctx: ProjectContext = EDIT, db: Session = DB
):
    command = Command(ctx, "publish", data, run_id)
    if receipt := command.replay(db, ctx):
        return receipt
    return command.acknowledge(db, service.publish(db, ctx, run_id, data.revision), run_id)


@router.get("/{run_id}/srt")
def download(run_id: uuid.UUID, ctx: ProjectContext = READ, db: Session = DB):
    r = service.get(db, ctx, run_id)
    if r.status != "ready":
        raise Conflict(msg('transcription.finishTranscriptionBeforeExporting'))
    return Response(
        export_srt(r.cues),
        media_type="application/x-subrip",
        headers={"Content-Disposition": 'attachment; filename="transcript.srt"'},
    )


@router.post("/{run_id}/control")
def control(
    run_id: uuid.UUID, data: schemas.Control, ctx: ProjectContext = EDIT,
    db: Session = DB, recheck=RECHECK,
):
    command = Command(ctx, data.action, data, run_id)
    if receipt := command.replay(db, ctx):
        return receipt
    if data.action == "retry":
        before = service.retry_target(db, ctx, run_id)
        if before.model_key == service.DEFERRED_MODEL_KEY:
            # A failed first probe has no recognized segments or pinned model.
            # Only the worker may bind it after validating its original grant.
            if before.completed or not before.execution_snapshot:
                raise Conflict(msg("transcription.commandChanged"))
            model_key = service.DEFERRED_MODEL_KEY
        else:
            ctx, model_key = _probe(db, recheck)
            if receipt := command.replay(db, ctx):
                return receipt
    r = service.get(db, ctx, run_id, True)
    if data.action == "cancel" and r.status not in ("queued", "processing"):
        raise Conflict(msg('transcription.taskCompletedNoNeedToStop'))
    if data.action == "cancel" and r.cancel_requested:
        return command.acknowledge(db, service.out(r))
    if data.action == "cancel" and r.status in ("queued", "processing"):
        r.cancel_requested = True
        if r.status == "queued":
            r.status = "canceled"
            if r.execution_snapshot:
                from app.modules.harness.wake import transcription_finished

                transcription_finished(db, r.id)
    elif data.action == "retry":
        if r.status not in ("failed", "canceled"):
            raise Conflict(msg('transcription.ifTheTaskFailsOrIsCanceledItCan'))
        active = db.scalar(
            select(TranscriptionRun.id).where(
                TranscriptionRun.version_id == r.version_id,
                TranscriptionRun.status.in_(["queued", "processing"]),
                TranscriptionRun.id != r.id,
            )
        )
        if active:
            raise Conflict(msg('transcription.thisVideoHasATranscriptionTaskCurrentlyUnderway'))
        if before.updated_at != r.updated_at or before.completed != r.completed:
            raise Conflict(msg("transcription.commandChanged"))
        if model_key != r.model_key:
            raise Conflict(
                msg("transcription.theRecognitionModelHasChangedPleaseCreateANewTranscription")
            )
        r.status = "queued"
        r.error = None
        r.cancel_requested = False
    audit.record(
        db,
        action=f"transcription.{data.action}",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_id=r.id,
    )
    return command.acknowledge(db, service.out(r))
