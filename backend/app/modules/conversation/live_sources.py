"""Detect changes to waiting workflow projections without reading task JSON."""

from sqlalchemy import Text, cast, func, literal, select
from sqlalchemy.dialects.postgresql import aggregate_order_by

from app.models.generation import Generation
from app.models.generation import GenerationJob as Job
from app.models.harness import ProductionRun as Run
from app.models.harness import ProductionTask as Task
from app.models.storage import Blob


def observe(watches, message, run, tasks, task_jobs, jobs):
    """Use every projected link, including ones outside the visible batch sample."""
    if run.status not in {"running", "paused", "needs_plan_approval", "needs_attention"}:
        return
    if not tasks or any(t.status in {"running", "validating_job", "uncertain"} for t in tasks):
        return
    if run.status == "running" and not any(t.status.startswith("waiting_") for t in tasks):
        return
    ids = {key for task in tasks for key in task_jobs[task.id]}
    if len(ids) > 192 or not ids.issubset(jobs):
        return
    waiting = {"pending", "queued", "submitted", "running"}
    statuses = {jobs[key].status for key in ids}
    # With no pending receipts left, keep reading normally until finalization.
    # A partial batch must track late output records, posters, blobs, targets
    # and membership in addition to ordinary job and task transitions.
    if ids and (not statuses & waiting or not statuses <= waiting | {"succeeded"}):
        return
    delivered = {
        key: (jobs[key].target_type, jobs[key].target_id)
        for key in ids if jobs[key].status == "succeeded"
    }
    watches[str(message.id)] = (run.id, ids, delivered)


def sources(watches, messages):
    """Only skip a refresh when every active turn has complete dependencies."""
    if not watches:
        return None
    from app.modules.conversation.service import ACTIVE

    if any(key not in watches and status in ACTIVE for key, (_, status) in messages.items()):
        return None
    runs, jobs, delivered = set(), set(), {}
    for run_id, ids, completed in watches.values():
        runs.add(run_id)
        jobs.update(ids)
        delivered.update(completed)
    if len(jobs) > 384:
        return None
    return tuple(sorted(runs)), tuple(sorted(jobs)), tuple(sorted(delivered.items()))


def _versions(model, criteria, *extra):
    # The hash is a change detector only. The enclosing query separately
    # authorizes every tick. Sorting makes changes independent of query order.
    value = cast(func.row(model.id, model.status, model.updated_at, *extra), Text)
    summary = func.string_agg(value, aggregate_order_by(literal(","), model.id))
    return select(func.md5(summary)).where(*criteria).scalar_subquery()


def versions(keys, user_id, project_id, conversation_id):
    run_ids, job_ids, delivered = keys
    owned = (
        Run.id.in_(run_ids), Run.created_by == user_id,
        Run.conversation_id == conversation_id, Run.project_id == project_id,
    )
    yield _versions(Run, owned, Run.event_sequence, Run.revision)
    yield _versions(Task, (Task.run_id.in_(select(Run.id).where(*owned)),))
    if job_ids:
        yield _versions(Job, (
            Job.id.in_(job_ids), Job.created_by == user_id, Job.project_id == project_id,
        ), Job.target_type, Job.target_id)
    if delivered:
        yield from _delivery_versions(project_id, delivered)


def _delivery_versions(project_id, delivered):
    from app.modules.generation.jobs import available_target_query

    ids, targets = zip(*delivered, strict=True)
    visible = available_target_query(project_id, targets)
    if visible is not None:
        t = visible.subquery()
        key = cast(func.row(t.c.kind, t.c.id), Text)
        yield select(func.md5(func.string_agg(
            key, aggregate_order_by(literal(","), t.c.kind, t.c.id),
        ))).scalar_subquery()
    # Use the same output filter as output_records. No blob bodies, prompt
    # snapshots or provider payloads are loaded. Missing blobs also invalidate.
    fields = cast(func.row(
        Generation.id, Generation.job_id, Generation.updated_at, Generation.output_type,
        Generation.output_blob_hash, Generation.thumbnail_hash, Blob.size_bytes, Blob.width,
        Blob.height, Blob.duration_ms,
    ), Text)
    digest = func.md5(func.string_agg(fields, aggregate_order_by(literal(","), Generation.id)))
    yield (
        select(digest)
        .select_from(Generation)
        .outerjoin(Blob, Blob.hash == Generation.output_blob_hash)
        .where(
            Generation.project_id == project_id, Generation.job_id.in_(ids),
            Generation.is_job_output(),
        )
        .scalar_subquery()
    )
