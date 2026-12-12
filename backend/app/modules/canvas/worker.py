"""One durable scheduling step per transaction; generation owns external execution."""

import copy
import logging
import threading
import uuid
from collections import defaultdict
from datetime import UTC, datetime, timedelta

from sqlalchemy import any_, case, func, or_, select

from app.adapters.contracts import ReferenceImage
from app.core.database import SessionLocal
from app.core.deps import ProjectContext
from app.core.errors import AppError, Forbidden
from app.core.localization import msg
from app.core.permissions import require
from app.models.canvas import CanvasRun
from app.models.generation import Generation, GenerationJob
from app.models.identity import Membership, Project, User
from app.modules.canvas.service import graph_order
from app.modules.generation import jobs, schemas, service

log = logging.getLogger(__name__)


def _identity(db, run):
    row = db.execute(
        select(Project, Membership, User)
        .select_from(Membership)
        .join(Project, Project.id == Membership.project_id)
        .join(User, User.id == Membership.user_id)
        .where(
            Project.id == run.project_id, Project.deleted_at.is_(None),
            User.id == run.created_by, User.is_active.is_(True),
        )
    ).one_or_none()
    if not row:
        raise Forbidden(msg("canvas.theInitiatorOrProjectIsNoLongerAvailable"))
    ctx = ProjectContext(*row)
    require(ctx.role, "generation.trigger")
    return ctx


def node_inputs(snapshot, node_id, d, incoming, steps):
    text = [
        steps[e["source"]]["output"]["text"]
        for e in incoming
        if e["targetHandle"] == "prompt"
    ]
    refs = []
    for e in incoming:
        if e["targetHandle"] == "reference":
            output = steps[e["source"]]["output"]
            if not output.get("blob_hash"):
                raise AppError(
                    msg("canvas.thereAreNoAvailableReferenceImagesAvailableInUpstream")
                )
            refs.append(ReferenceImage(blob_hash=output["blob_hash"], role="reference"))
    generation = schemas.GenerateIn.model_validate(d["generate"])
    own_text = (
        generation.prompt_override or snapshot["resolved"][node_id]["text"] or d["text"]
    )
    image_sources = [e["source"] for e in incoming if e["targetHandle"] == "reference"]
    for mention in d.get("mentions", []):
        source_id = mention["node_id"]
        replacement = (
            f"[参考图{image_sources.index(source_id) + 1}：{mention['alias']}]"
            if source_id in image_sources
            else mention["alias"]
        )
        own_text = own_text.replace(f"@【{mention['alias']}】", replacement)
    generation.prompt_override = "\n".join(filter(None, [*text, own_text]))
    if len(generation.prompt_override) > 30000:
        raise AppError(msg('canvas.theCombinedPromptIsTooLongShortenTheInput'))
    # Existing asset reference collection would float with later edits.
    # Canvas only passes explicit frozen references and explicit controls.
    generation.use_references = False
    return generation, refs


def _reconcile(db, run, steps):
    """Read every outstanding job once, regardless of the number of independent branches."""
    refs = {
        key: uuid.UUID(step["job_id"]) for key, step in steps.items()
        if step["status"] != "succeeded" and step.get("job_id")
    }
    if not refs:
        return False
    job = GenerationJob
    rows = {
        j.id: j for j in db.execute(
            select(
                job.id, job.status, job.error,
                case(
                    (job.status == "succeeded", job.input_snapshot["prompt"].astext)
                ).label("prompt"),
            ).where(
                job.id.in_(refs.values()), job.project_id == run.project_id,
                job.created_by == run.created_by,
            )
        )
    }
    if len(rows) != len(set(refs.values())):
        raise AppError(msg("generation.taskNotFound"))
    done = [j.id for j in rows.values() if j.status == "succeeded"]
    outputs = defaultdict(list)
    if done:
        for value in db.execute(
            select(
                Generation.job_id, Generation.id, Generation.output_type,
                Generation.output_blob_hash,
            )
            .where(Generation.job_id.in_(done), Generation.project_id == run.project_id)
            .where(Generation.is_job_output())
            .order_by(
                Generation.job_id, Generation.input_refs["variant_index"].as_integer(),
                Generation.created_at, Generation.id,
            )
        ):
            outputs[value.job_id].append(value)
    changed = False
    for key, jid in refs.items():
        row = rows[jid]
        if row.status in jobs.ACTIVE:
            continue
        changed = True
        step = steps[key]
        if row.status != "succeeded" or not outputs[jid]:
            error = row.error or (
                msg("canvas.missingResult") if row.status == "succeeded"
                else msg("harness.canceledJobResultsKept")
            )
            step.update(status="failed", error=error)
            run.status = "failed"
            run.error = run.error or error[:1000]
            continue
        first = outputs[jid][0]
        step.update(
            status="succeeded",
            generation_ids=[str(g.id) for g in outputs[jid]],
            output={
                "text": row.prompt or "",
                "blob_hash": first.output_blob_hash if first.output_type == "image" else None,
                "generation_id": str(first.id),
            },
        )
    return changed


def _submit(db, ctx, run, key, data, incoming, steps):
    step = steps[key]
    origin = {"run_id": str(run.id), "node_id": key, "attempt": step["attempt"] + 1}
    if prior := step.get("retry_job_id"):
        # Recover an accepted handle using the generation module's normal checks.
        # A fresh submit here could bill a second time after a download failure.
        job = jobs.retry(
            db, ctx, uuid.UUID(prior), defer_dispatch=True,
            request_key=uuid.uuid5(run.id, f"{key}:{origin['attempt']}"),
        )
        job.input_snapshot = {**job.input_snapshot, "canvas_origin": origin}
        step.pop("retry_job_id")
    else:
        generation, refs = node_inputs(run.snapshot, key, data, incoming, steps)
        job = service.submit(
            db, ctx, data["target_type"], uuid.UUID(data["target_id"]), generation,
            extra_references=refs,
            skill_snapshot=run.snapshot.get("skill_snapshots", {}).get(key),
            project_guidance=run.snapshot.get("project_guidance"),
            defer_dispatch=True, execution_origin=origin,
        )
    step.update(status="running", job_id=str(job.id), attempt=origin["attempt"])
    run.steps = steps
    if job.status == "running":
        jobs.dispatch_receipt(db, job)
    else:
        jobs.dispatch(db, job)


def advance(db, run_id):
    # Mapping + job are committed together before any provider is invoked.
    r = db.scalar(
        select(CanvasRun)
        .where(CanvasRun.id == run_id, CanvasRun.status == "running")
        .with_for_update(skip_locked=True)
    )
    if not r:
        return False
    steps = copy.deepcopy(r.steps)
    current = None
    try:
        ctx = _identity(db, r)
        r.waiting_job_ids = r.next_inspection_at = None
        if _reconcile(db, r, steps):
            r.steps = steps
            db.commit()
            return True
        nodes = {n["id"]: n for n in r.snapshot["nodes"]}
        incoming = defaultdict(list)
        for edge in r.snapshot["edges"]:
            incoming[edge["target"]].append(edge)
        outstanding = []
        resolved = False
        ready = None
        for key in graph_order(r.snapshot):
            step = steps[key]
            if step["status"] == "succeeded":
                continue
            if step.get("job_id"):
                outstanding.append(uuid.UUID(step["job_id"]))
                continue
            if any(steps[e["source"]]["status"] != "succeeded" for e in incoming[key]):
                continue
            data = nodes[key]["data"]
            if data["kind"] != "generate":
                step.update(status="succeeded", output=r.snapshot["resolved"][key])
                resolved = True
            elif not ready:
                ready = key
        if resolved:
            # Pure text, group and pinned-source steps have no external effects.
            r.steps = steps
        elif ready:
            current = ready
            _submit(db, ctx, r, ready, nodes[ready]["data"], incoming[ready], steps)
            return True
        elif outstanding:
            # Remove parked graphs from the hot page until any receipt changes.
            # A bounded safety sweep also handles missing jobs and revoked users.
            r.waiting_job_ids = outstanding
            r.next_inspection_at = datetime.now(UTC) + timedelta(minutes=1)
            db.commit()
            return False
        elif all(step["status"] == "succeeded" for step in steps.values()):
            r.status = "succeeded"
        else:
            raise AppError(msg("canvas.batchStatusHasChangedPleaseRefreshThePageBefore"))
        db.commit()
        return True
    except Exception as exc:
        # Provider dispatch commits before invocation; never erase a durable job
        # mapping on an exception after that boundary. The next tick reconciles it.
        db.rollback()
        r = db.scalar(select(CanvasRun).where(CanvasRun.id == run_id).with_for_update())
        if not r or r.status != "running":
            return False
        durable = copy.deepcopy(r.steps)
        if current and durable[current].get("job_id"):
            job = db.get(GenerationJob, uuid.UUID(durable[current]["job_id"]))
            has_outputs = job and db.scalar(
                select(Generation.id).where(Generation.job_id == job.id).limit(1)
            )
            if job and (job.status in jobs.ACTIVE or has_outputs):
                db.commit()
                log.warning("Canvas job reconciliation deferred: %s", type(exc).__name__)
                return False
        message = (
            exc.message
            if isinstance(exc, AppError)
            else msg("canvas.nodeInterrupted")
        )
        if current:
            durable[current].update(status="failed", error=message)
        r.steps = durable
        r.status = "failed"
        r.error = message[:1000]
        db.commit()
        return True


def candidates(db):
    finished = (
        select(GenerationJob.id)
        .where(
            GenerationJob.id == any_(CanvasRun.waiting_job_ids),
            GenerationJob.status.not_in(jobs.ACTIVE),
        )
        .exists()
    )
    return list(db.scalars(
        select(CanvasRun.id)
        .where(
            CanvasRun.status == "running",
            or_(CanvasRun.next_inspection_at.is_(None), CanvasRun.next_inspection_at <= func.now(),
                finished),
        )
        .order_by(CanvasRun.updated_at, CanvasRun.id)
        .limit(20)
    ))


def run_once():
    with SessionLocal() as db:
        ids = candidates(db)
    worked = False
    for run_id in ids:
        with SessionLocal() as db:
            worked = advance(db, run_id) or worked
    return worked


def start():
    stop = threading.Event()

    def loop():
        while not stop.is_set():
            try:
                worked = run_once()
            except Exception:
                log.warning("Canvas queue unavailable; check migrations")
                worked = False
            stop.wait(0.25 if worked else 2)

    thread = threading.Thread(target=loop, name="canvas-queue", daemon=True)
    thread.start()

    def shutdown():
        stop.set()
        thread.join(timeout=5)

    shutdown.is_alive = thread.is_alive
    return shutdown
