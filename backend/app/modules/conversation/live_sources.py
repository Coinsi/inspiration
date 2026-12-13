"""Detect changes to waiting workflow projections without reading task JSON."""

from sqlalchemy import Text, cast, func, literal, select
from sqlalchemy.dialects.postgresql import aggregate_order_by

from app.models.generation import GenerationJob as Job
from app.models.harness import ProductionRun as Run
from app.models.harness import ProductionTask as Task


def observe(watches, message, run, tasks, task_jobs, jobs):
    """Use every projected link, including ones outside the visible batch sample."""
    if run.status not in {"running", "paused", "needs_plan_approval", "needs_attention"}:
        return
    if not tasks or any(t.status in {"running", "validating_job", "uncertain"} for t in tasks):
        return
    if run.status == "running" and not any(t.status.startswith("waiting_") for t in tasks):
        return
    ids = {key for task in tasks for key in task_jobs[task.id]}
    # A successful receipt can materialize later or lose its target. Retain
    # full output, target and access checks for those and for unknown sources.
    if len(ids) > 192 or any(
        key not in jobs or jobs[key].status not in {"pending", "queued", "submitted", "running"}
        for key in ids
    ):
        return
    watches[str(message.id)] = (run.id, ids)


def sources(watches, messages):
    """Only skip a refresh when every active turn has complete dependencies."""
    if not watches:
        return None
    from app.modules.conversation.service import ACTIVE

    if any(key not in watches and status in ACTIVE for key, (_, status) in messages.items()):
        return None
    runs, jobs = set(), set()
    for run_id, ids in watches.values():
        runs.add(run_id)
        jobs.update(ids)
    if len(jobs) > 384:
        return None
    return tuple(sorted(runs)), tuple(sorted(jobs))


def _versions(model, criteria, *extra):
    # The hash is a change detector only. The enclosing query separately
    # authorizes every tick. Sorting makes changes independent of query order.
    value = cast(func.row(model.id, model.status, model.updated_at, *extra), Text)
    summary = func.string_agg(value, aggregate_order_by(literal(","), model.id))
    return select(func.md5(summary)).where(*criteria).scalar_subquery()


def versions(keys, user_id, project_id, conversation_id):
    run_ids, job_ids = keys
    owned = (
        Run.id.in_(run_ids), Run.created_by == user_id,
        Run.conversation_id == conversation_id, Run.project_id == project_id,
    )
    yield _versions(Run, owned, Run.event_sequence, Run.revision)
    yield _versions(Task, (Task.run_id.in_(select(Run.id).where(*owned)),))
    if job_ids:
        yield _versions(Job, (
            Job.id.in_(job_ids), Job.created_by == user_id, Job.project_id == project_id,
        ))
