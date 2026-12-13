"""Reconcile the separate transcription queue; never resubmit recognition.

Call under the production run row lock. These functions do not call a model,
commit, publish annotations, or dispatch successors. A paused run keeps its pause.
"""

import copy
import hashlib
import json
import uuid

from fastapi.encoders import jsonable_encoder
from sqlalchemy import select
from sqlalchemy.orm import defer

from app.core.errors import AppError, Conflict
from app.core.localization import msg
from app.models.harness import ProductionTask
from app.models.library import LibraryMedia
from app.models.transcription import TranscriptionRun
from app.modules.harness import checkpoint, service
from app.modules.harness.context import resolve_references
from app.modules.harness.transcription_tools import observation
from app.modules.transcription import schemas
from app.modules.transcription import service as drafts


def _receipt(data):
    return jsonable_encoder(
        {
            "tool": "media.transcription_status",
            "version": 1,
            "contract_version": 1,
            "effect": "read",
            "status": "succeeded",
            "data": data,
            "adopted": False,
        }
    )


def _checked_batch(db, ctx, run, pairs):
    # Match an exact reservation before loading drafts. Never read an arbitrary
    # transcription ID supplied in task state or widen the pinned version.
    entries = {}
    for entry in run.context.get("transcription_reservations", {}).values():
        key = (entry.get("task_id"), entry.get("transcription_id"))
        entries.setdefault(key, []).append(entry)
    checked, candidates = {}, []
    for task, value in pairs:
        try:
            ident = uuid.UUID(str(value))
            matched = entries.get((str(task.id), str(ident)), [])
            if len(matched) != 1:
                raise Conflict(msg("harness.theSubmissionRecordForThisTaskIsMissingAs"))
            candidates.append((task.id, ident, matched[0]))
        except (ValueError, TypeError, AppError) as exc:
            checked[task.id] = exc
    if not candidates:
        return checked
    sources = resolve_references(
        db,
        ctx,
        [entry.get("source") for _, _, entry in candidates],
        skip_unavailable=True,
    )
    rows = {
        row.id: row
        for row in db.execute(
            drafts.visible(
                drafts.projection(offset=0, verify_ready=True), run.project_id
            ).add_columns(LibraryMedia.name, TranscriptionRun.updated_at).where(
                TranscriptionRun.id.in_({ident for _, ident, _ in candidates}),
                TranscriptionRun.project_id == run.project_id,
                TranscriptionRun.created_by == run.created_by,
            )
        )
    }
    for (task_id, ident, entry), source in zip(candidates, sources, strict=True):
        try:
            row = rows.get(ident)
            if (
                not row
                or not source
                or source["reference"]["kind"] != "media_version"
                or str(row.version_id) != source["reference"]["id"]
            ):
                raise Conflict(
                    msg("harness.theTranscriptionTaskDoesNotBelongToTheCurrentProduction")
                )
            if row.status == "ready":
                data = schemas.Save(revision=row.revision, cues=row.cues)
                if row.completed != row.total or any(
                    c.end_ms > entry["duration_ms"] for c in data.cues
                ):
                    raise Conflict(
                        msg(
                            "harness.theTranscriptionCheckpointOrSubtitleRangeIsIncompletePleaseReview"
                        )
                    )
            checked[task_id] = row
        except (AppError, ValueError, TypeError, KeyError) as exc:
            checked[task_id] = exc
    return checked


def _record(db, run, task, kind, payload):
    item = {"task_id": str(task.id), **payload}
    service.event(db, run, kind, item)
    return {"kind": kind, **item}


def poll_waiting(db, run, *, rows=None, ctx=None):
    if run.status in {"canceled", "superseded"}:
        return []
    if rows is None:
        rows = db.scalars(
            select(ProductionTask).where(
                ProductionTask.run_id == run.id, ProductionTask.status == "waiting_transcription"
            )
        )
    waiting = [t for t in rows if t.status == "waiting_transcription"]
    if not waiting:
        return []
    ctx = ctx or service.execution_context(db, run)
    checked = _checked_batch(
        db, ctx, run, [(task, task.state.get("waiting_transcription_id")) for task in waiting]
    )
    changed = []
    for task in waiting:
        row = checked[task.id]
        if isinstance(row, Exception):
            exc = row
            task.status = "uncertain"
            task.error = {
                "code": "TRANSCRIPTION_REFERENCE_INVALID",
                "message": str(exc)[:400],
                "retryable": False,
            }
            changed.append(_record(db, run, task, "task.transcription_unresolved", task.error))
            continue
        receipt = _receipt(observation(row))
        fingerprint = hashlib.sha256(json.dumps(receipt, sort_keys=True).encode()).hexdigest()
        state = copy.deepcopy(task.state)
        updated = state.get("transcription_fingerprint") != fingerprint
        state.update(transcription_fingerprint=fingerprint, transcription_receipt=receipt)
        task.state = state
        if row.status in {"failed", "canceled"}:
            task.status = "failed"
            task.result = receipt
            task.error = {
                "code": "TRANSCRIPTION_FAILED",
                "message": row.error or "转写已取消，检查点保留",
                "transcription_id": str(row.id),
                "retryable": False,
                "recovery": "inspect_existing_transcription_before_explicit_resume",
            }
            changed.append(_record(db, run, task, "task.transcription_failed", task.error))
        elif row.status == "ready":
            if task.kind == "tool":
                from app.modules.harness.verification import verify_output

                try:
                    verify_output(
                        db,
                        ctx,
                        task.specification.get("expected_output", "observation"),
                        [receipt],
                        work_id=run.work_id,
                    )
                except AppError as exc:
                    task.status = "failed"
                    task.result = receipt
                    task.error = {
                        "code": "TRANSCRIPTION_OUTPUT_MISMATCH",
                        "message": exc.message,
                        "retryable": False,
                    }
                    changed.append(_record(db, run, task, "task.transcription_failed", task.error))
                    continue
            resource = {
                "kind": "transcription", "id": str(row.id), "name": row.name,
                "version_id": str(row.version_id), "revision": row.revision,
                "cue_count": row.cue_count, "updated_at": row.updated_at.isoformat(),
            }
            from app.modules.harness import saved_resources

            state = saved_resources.record(db, run, task.id, state, [resource])
            state["steps"] = [
                *state.get("steps", []),
                {"fingerprint": fingerprint, "receipt": receipt},
            ][-20:]
            task.state = state
            task.result, task.error = receipt, {}
            if task.kind == "tool":
                task.result = {**task.result, **saved_resources.handoff(state)}
            task.status = "succeeded" if task.kind == "tool" else "queued"
            changed.append(
                _record(
                    db,
                    run,
                    task,
                    "task.transcription_completed",
                    {
                        "transcription_id": str(row.id),
                        "cue_count": len(row.cues),
                        "requires_review": True,
                        "word_alignment": False,
                    },
                )
            )
        elif updated:
            changed.append(
                _record(
                    db,
                    run,
                    task,
                    "task.transcription_progress",
                    {
                        "transcription_id": str(row.id),
                        "completed": row.completed,
                        "total": row.total,
                    },
                )
            )
    db.flush()
    return changed


def recover_uncertain(db, run, *, rows=None, ctx=None):
    if run.status in {"canceled", "superseded"}:
        return []
    reservations = run.context.get("transcription_reservations", {})
    if not reservations:
        return []
    candidates = {entry.get("task_id") for entry in reservations.values()}
    if rows is None:
        rows = service.tasks(db, run)
    waiting = [t for t in rows if t.status == "uncertain" and str(t.id) in candidates]
    if not waiting:
        return []
    ctx = ctx or service.execution_context(db, run)
    attempts = service.latest_attempts(db, [t.id for t in waiting])
    changed = []
    recoverable = []
    for task in waiting:
        attempt = attempts.get(task.id)
        if (
            not attempt
            or attempt.operation.get("phase") != "tool"
            or attempt.operation.get("tool") != "media.transcribe"
        ):
            continue
        entry = run.context.get("transcription_reservations", {}).get(str(attempt.id))
        if not entry or entry.get("task_id") != str(task.id):
            continue
        recoverable.append((task, entry.get("transcription_id")))
    checked = _checked_batch(db, ctx, run, recoverable)
    for task, ident in recoverable:
        if isinstance(checked[task.id], Exception):
            continue
        attempt = attempts[task.id]
        state = checkpoint.consume_recovered_action(task.state, attempt.operation)
        if state is None:
            continue
        task.status, task.error = "waiting_transcription", {}
        task.lease_token, task.lease_expires_at = None, None
        task.state = {
            **state,
            "waiting_transcription_id": str(ident),
            "recovered_attempt_id": str(attempt.id),
        }
        attempt.status = "reconciled"
        attempt.result = {**attempt.result, "recovered_transcription_id": str(ident)}
        changed.append(
            _record(db, run, task, "task.transcription_recovered", {"transcription_id": str(ident)})
        )
    db.flush()
    return changed


def cancel_owned(db, run, task_ids=None):
    """Cancel only ASR intents owned by selected production steps; retain drafts."""
    if not run.context.get("transcription_reservations"):
        return []
    from app.models.library import LibraryMedia, MediaVersion

    selected = None if task_ids is None else {str(x) for x in task_ids}
    owned = {}
    for entry in run.context["transcription_reservations"].values():
        if selected is not None and entry.get("task_id") not in selected:
            continue
        try:
            owned[uuid.UUID(entry["transcription_id"])] = uuid.UUID(entry["source"]["id"])
        except (ValueError, TypeError, KeyError, AttributeError):
            continue
    if not owned:
        return []
    ctx = service.execution_context(db, run)
    # Match the transcription service's lock order: media roots first, then drafts.
    versions = set(
        db.scalars(
            select(MediaVersion.id)
            .join(LibraryMedia, LibraryMedia.id == MediaVersion.media_id)
            .where(
                MediaVersion.id.in_(set(owned.values())),
                LibraryMedia.project_id == ctx.project.id,
                LibraryMedia.deleted_at.is_(None),
            )
            .order_by(LibraryMedia.id)
            .with_for_update(of=LibraryMedia)
        )
    )
    if not versions:
        return []
    canceled = []
    rows = db.scalars(
        select(TranscriptionRun)
        .where(
            TranscriptionRun.id.in_(owned.keys()),
            TranscriptionRun.project_id == ctx.project.id,
            TranscriptionRun.created_by == run.created_by,
            TranscriptionRun.version_id.in_(versions),
            TranscriptionRun.status.in_(("queued", "processing")),
            TranscriptionRun.cancel_requested.is_(False),
        )
        .order_by(TranscriptionRun.id)
        .options(
            defer(TranscriptionRun.cues),
            defer(TranscriptionRun.raw_cues),
            defer(TranscriptionRun.execution_snapshot),
        )
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    for row in rows:
        if owned[row.id] != row.version_id:
            continue
        row.cancel_requested = True
        if row.status == "queued":
            row.status = "canceled"
        canceled.append(str(row.id))
    db.flush()
    return canceled
