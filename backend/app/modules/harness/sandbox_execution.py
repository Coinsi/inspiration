"""Lease-fenced sandbox activity. An interrupted external command is never reissued."""

import copy
import logging
import uuid
from datetime import timedelta

from sqlalchemy import select

from app.adapters import e2b_runner as runner
from app.core.errors import AppError, Conflict
from app.core.localization import msg
from app.core.permissions import can
from app.models.creation import Creation
from app.models.enums import Role
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask, SandboxExecution
from app.models.identity import Membership, Project, User
from app.modules.harness import checkpoint, resources, sandbox_tools, service
from app.modules.harness.error_copy import error_fields
from app.storage import cas

log = logging.getLogger(__name__)


def _approval(db, task, run, ident):
    row = db.get(SandboxExecution, ident)
    if (
        not row
        or row.run_id != run.id
        or row.task_id != task.id
        or row.created_by != run.created_by
        or task.state.get("sandbox_execution_id") != str(ident)
    ):
        raise Conflict(msg("sandbox.changed"))
    return row


def _prepare(sessions, ticket, ident):
    with sessions() as db:
        locked = service.lock_active_attempt(db, ticket)
        if not locked:
            return
        run, task, _ = locked
        row = _approval(db, task, run, ident)
        if row.state != "approved":
            raise Conflict(msg("sandbox.interrupted"))
        review = db.get(ProductionAttempt, ident).result["review"]
        if row.fingerprint != sandbox_tools.fingerprint(review):
            raise Conflict(msg("sandbox.changed"))
        program = sandbox_tools.Program.model_validate(review["arguments"])
        ctx = service.execution_context(db, run)
        snapshot, blobs = sandbox_tools.proposal(db, ctx, run, task, program)
        if review["result"] != snapshot:
            raise Conflict(msg("sandbox.changed"))
        for blob in set(blobs):
            if not isinstance(blob, bytes):
                db.expunge(blob)
    # Resolve fixed CAS identities without holding the run row over object storage.
    files = []
    for info, blob in zip(snapshot["inputs"], blobs, strict=True):
        data = blob if isinstance(blob, bytes) else cas.read_bytes(blob)
        if len(data) != info["bytes"] or runner.digest(data) != info["sha256"]:
            raise Conflict(msg("sandbox.invalidInput"))
        files.append((info["file"], data))
    with sessions() as db:
        locked = service.lock_active_attempt(db, ticket)
        if not locked:
            return
        run, task, attempt = locked
        if run.status == "paused" or run.context.get("guidance_pending"):
            service.finish_attempt(db, ticket, locked=locked, status="queued")
            db.commit()
            return
        row = _approval(db, task, run, ident)
        ctx = service.execution_context(db, run)
        if (
            row.state != "approved"
            or sandbox_tools.proposal(db, ctx, run, task, program)[0] != snapshot
        ):
            raise Conflict(msg("sandbox.changed"))
        # Only this attempt can report a late cleanup for this approval. Earlier
        # attempts may still be returning from storage with the same review ID.
        attempt.operation = {**attempt.operation, "sandbox_started": True}
        row.state = "creating"
        row.expires_at = service.now() + timedelta(seconds=snapshot["timeout_seconds"] + 20)
        db.commit()
    return program, snapshot, files


def _connected(sessions, ticket, ident, box, program, snapshot):
    with sessions() as db:
        locked = service.lock_active_attempt(db, ticket)
        if not locked:
            raise Conflict(msg("sandbox.interrupted"))
        run, task, _ = locked
        row = _approval(db, task, run, ident)
        if row.state != "creating" or run.status == "paused" or run.context.get("guidance_pending"):
            raise Conflict(msg("sandbox.interrupted"))
        # Provisioning is an external round trip. An approval cannot authorize a
        # transfer after the actor loses access or a source disappears during it.
        ctx = service.execution_context(db, run)
        if sandbox_tools.proposal(db, ctx, run, task, program)[0] != snapshot:
            raise Conflict(msg("sandbox.changed"))
        row.sandbox_id = box.sandbox_id
        row.state = "running"
        db.commit()


def _alive(sessions, ticket, ident, *, image, dispatching):
    """One live, narrow authorization query per transfer boundary or watchdog tick."""
    if not runner.configured():
        return False
    run, task, box = ProductionRun, ProductionTask, SandboxExecution
    admission = (
        (run.status != "paused", run.context["guidance_pending"].astext.is_(None))
        if dispatching else ()
    )
    with sessions() as db:
        role = db.scalar(
            select(Membership.role)
            .select_from(task)
            .join(run, run.id == task.run_id)
            .join(box, box.task_id == task.id)
            .join(Project, Project.id == run.project_id)
            .join(User, User.id == run.created_by)
            .join(
                Membership, (Membership.project_id == Project.id) & (Membership.user_id == User.id)
            )
            .where(
                task.id == uuid.UUID(ticket["task_id"]),
                run.id == uuid.UUID(ticket["run_id"]),
                run.status.not_in(service.TERMINAL),
                *admission,
                task.status == "running",
                task.lease_token == uuid.UUID(ticket["lease_token"]),
                task.lease_expires_at > service.now(),
                box.id == ident, box.run_id == run.id, box.created_by == run.created_by,
                box.state == "running", box.expires_at > service.now(),
                Project.deleted_at.is_(None), User.is_active.is_(True),
            )
        )
        return role is not None and can(Role(role), "agent.run") and (
            not image or can(Role(role), "generation.trigger")
        )


def _image(db, run, task, row, program, blob):
    from app.modules.generation.jobs import event

    creation = Creation(
        project_id=run.project_id,
        created_by=run.created_by,
        request_key=row.id,
        title=program.summary[:120],
        work_id=run.work_id,
        request={"request_type": "image", "operation": "sandbox", "summary": program.summary},
    )
    db.add(creation)
    db.flush()
    origin = {
        "tool": sandbox_tools.TOOL,
        "run_id": str(run.id),
        "task_id": str(task.id),
        "request_key": str(row.id),
        "fingerprint": row.fingerprint,
    }
    job = GenerationJob(
        project_id=run.project_id,
        created_by=run.created_by,
        provider="e2b",
        status="succeeded",
        request_type="image",
        estimated_cost=0,
        actual_cost=0,
        target_type="creation",
        target_id=creation.id,
        input_snapshot={
            "operation": "sandbox",
            "prompt": program.summary,
            "request_type": "image",
            "harness_origin": origin,
        },
    )
    db.add(job)
    db.flush()
    event(job, "succeeded", "沙箱图片已作为新版本保存")
    output = Generation(
        project_id=run.project_id,
        job_id=job.id,
        provider="e2b",
        target_type="creation",
        target_id=creation.id,
        output_type="image",
        output_blob_hash=blob.hash,
        cost_points=0,
        input_refs={
            "operation": "sandbox",
            "review_id": str(row.id),
            "source_references": [ref.model_dump(mode="json") for ref in program.inputs],
        },
    )
    db.add(output)
    db.flush()
    return {
        "job_id": str(job.id),
        "reference": {
            "kind": "generation",
            "id": str(output.id),
            "expected_blob_hash": blob.hash,
        },
    }


def _complete(sessions, ticket, ident, program, snapshot, output, cleaned):
    with sessions() as db:
        blob = (
            cas.put_bytes(db, output.data, "image/png", width=output.width, height=output.height)
            if program.output == "image"
            else None
        )
        locked = service.lock_active_attempt(db, ticket)
        if not locked:
            raise Conflict(msg("sandbox.interrupted"))
        run, task, attempt = locked
        row = _approval(db, task, run, ident)
        ctx = service.execution_context(db, run)
        sandbox_tools._authorized(ctx, run, task, image=bool(blob))
        if row.state != "running":
            raise Conflict(msg("sandbox.interrupted"))
        result = {
            "execution_id": str(ident),
            "summary": program.summary,
            "kind": program.output,
            "bytes": len(output.data),
            "sha256": runner.digest(output.data),
            "cleanup": "confirmed" if cleaned else "ttl_pending",
        }
        if blob:
            result.update(_image(db, run, task, row, program, blob))
        else:
            result.update(text=output.data.decode(), trust="untrusted_sandbox_output")
        resources.settle_units(
            run,
            "sandbox:" + str(ident),
            {
                "media_transfer_bytes": snapshot["input_bytes"] + len(output.data),
                "output_storage_bytes": len(output.data),
            },
        )
        row.state, row.result = "succeeded", result
        row.cleaned_at = service.now() if cleaned else None
        receipt = {
            "tool": sandbox_tools.TOOL,
            "status": "succeeded",
            "version": 1,
            "effect": "candidate",
            "data": result,
            "adopted": False,
        }
        state = copy.deepcopy(task.state)
        state.pop("sandbox_execution_id", None)
        state["steps"] = [*state.get("steps", []), {"receipt": receipt}][-20:]
        if blob:
            state.update(waiting_job_id=result["job_id"], waiting_tool=sandbox_tools.TOOL)
            status = "waiting_job"
        else:
            status = "succeeded" if task.kind == "tool" else "queued"
        checkpoint.record(state, receipt, attempt, status=status)
        if not service.finish_attempt(
            db, ticket, locked=locked, status=status, state=state, result=receipt
        ):
            # Roll back the candidate as well if the lease expired during import.
            raise Conflict(msg("sandbox.interrupted"))
        db.commit()


def _failed(sessions, ticket, ident, exc, cleaned, *, sandbox_id=None):
    with sessions() as db:
        locked = service.lock_attempt(db, ticket)
        if not locked:
            return
        run, task, attempt = locked
        if (
            attempt.operation.get("phase") != "sandbox"
            or attempt.operation.get("execution_id") != str(ident)
        ):
            return
        active = locked.has_live_lease()
        started = attempt.operation.get("sandbox_started") is True
        if not active and not started:
            return
        expected = {"creating", "running", "interrupted"} if started else {"approved"}
        row = db.get(SandboxExecution, ident)
        if (
            not row
            or row.run_id != run.id
            or row.task_id != task.id
            or row.created_by != run.created_by
            or (row.sandbox_id and row.sandbox_id != sandbox_id)
            or row.state not in expected
        ):
            return
        row.state = "failed" if active else "interrupted"
        if started and sandbox_id and not row.sandbox_id:
            row.sandbox_id = sandbox_id
        if started and cleaned and not row.cleaned_at:
            row.cleaned_at = service.now()
        if active:
            message = exc.message if isinstance(exc, AppError) else msg("sandbox.executionFailed")
            state = copy.deepcopy(task.state)
            state.pop("sandbox_execution_id", None)
            service.finish_attempt(
                db,
                ticket,
                locked=locked,
                status="failed",
                state=state,
                error={"code": "SANDBOX_FAILED", **error_fields(message), "retryable": False},
            )
        db.commit()


def execute(ticket, sessions, execution_id):
    ident = uuid.UUID(execution_id)
    cleaned = False
    box = None
    try:
        prepared = _prepare(sessions, ticket, ident)
        if prepared is None:
            return
        program, snapshot, files = prepared
        box = runner.create(ident)
        try:
            _connected(sessions, ticket, ident, box, program, snapshot)
            output = runner.run_code(
                box,
                program.code,
                files,
                program.output,
                still_authorized=lambda dispatching: _alive(
                    sessions, ticket, ident,
                    image=program.output == "image", dispatching=dispatching,
                ),
                timeout=snapshot["timeout_seconds"] - 15,
            )
        finally:
            cleaned = runner.kill(box)
        _complete(sessions, ticket, ident, program, snapshot, output, cleaned)
    except Exception as exc:
        log.warning("Sandbox execution interrupted (%s)", type(exc).__name__)
        _failed(
            sessions, ticket, ident, exc, cleaned, sandbox_id=getattr(box, "sandbox_id", None)
        )
