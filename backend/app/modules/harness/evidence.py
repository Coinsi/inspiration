"""Authoritative task edges for result aggregation and evidence reuse.

The kernel's context may mention other preserved work for navigation. That does
not make it an output dependency. Only current database edges authorize evidence.
"""

import json
import uuid

from sqlalchemy import select

from app.models.harness import ProductionTask
from app.modules.harness import checkpoint


def evidence_ids(db, run, task):
    """Current authorized source IDs in delivery order, without large task payloads."""
    if task.run_id != run.id:
        return []
    if not task.dependencies and not task.state.get("children"):
        return [task.id]
    # Traverse compact edges first. Do not pull every unrelated task's prompts,
    # receipts, histories and technical checks into each leaf's transaction.
    from app.modules.harness.service import task_order

    by_id = {
        str(row.id): row
        for row in db.execute(
            select(
                ProductionTask.id, ProductionTask.parent_id, ProductionTask.status,
                ProductionTask.dependencies, ProductionTask.state["children"].label("children"),
            ).where(ProductionTask.run_id == run.id).order_by(*task_order())
        )
    }
    if str(task.id) not in by_id:
        return []
    found, pending = {}, [by_id[str(task.id)]]
    while pending:
        current = pending.pop()
        if current.id in found:
            continue
        found[current.id] = current
        # A retained old revision is valid while the authoritative edge still
        # points to its succeeded node. Replaced nodes are never traversed.
        for ident in current.dependencies:
            dependency = by_id.get(str(ident))
            if dependency and dependency.status == "succeeded":
                pending.append(dependency)
        for ident in current.children or []:
            child = by_id.get(str(ident))
            if child and child.parent_id == current.id and child.status == "succeeded":
                pending.append(child)
    # DFS establishes membership only. Delivery follows the approved plan.
    return [row.id for row in by_id.values() if row.id in found]


def evidence_tasks(db, run, task, *, jobs_only=False):
    """Read only delivery evidence for completed sources. Keep the active caller live."""
    from app.modules.harness.evidence_view import sources

    ids = evidence_ids(db, run, task)
    selected = {task.id: task}
    if len(ids) > 1:
        others = [ident for ident in ids if ident != task.id]
        selected.update({
            row.id: row for row in sources(db, run.id, others, jobs_only=jobs_only)
        })
    return [selected[ident] for ident in ids if ident in selected]


def collect_receipts(db, run, task, *, state=None, jobs_only=False):
    """Collect real current receipts, never suggested IDs or cached child snapshots."""
    result, produced = {}, {}
    for source in evidence_tasks(db, run, task, jobs_only=jobs_only):
        current = state if source.id == task.id and state is not None else source.state
        # Reads by an earlier coordinator cannot preempt the actual producer.
        material = source.result if source.status == "succeeded" else {}
        for job_id, tool in checkpoint.job_sources(current, material).items():
            if tool in checkpoint.JOB_PRODUCERS:
                produced.setdefault("job:" + str(job_id), None)
        values = [
            *checkpoint.receipts(current),
            *(step.get("receipt") for step in current.get("steps", [])),
        ]
        values.append(current.get("job_receipt"))
        if source.status == "succeeded":
            values.append(source.result)
            values.extend(source.result.get("receipts", []))
        for receipt in values:
            if not isinstance(receipt, dict) or receipt.get("status") != "succeeded":
                continue
            data = receipt.get("data")
            if not isinstance(data, dict):
                continue
            job = data.get("job_id") or data.get("preview_job_id")
            if job:
                try:
                    key = "job:" + str(uuid.UUID(str(job)))
                except (ValueError, TypeError):
                    continue
            elif jobs_only:
                continue
            else:
                link = checkpoint.link_key(receipt)
                key = link or json.dumps(receipt, sort_keys=True, ensure_ascii=False, default=str)
            if not receipt.get("locator_only") or key not in result:
                result[key] = receipt
    return [result[key] for key in produced if key in result] + [
        value for key, value in result.items() if key not in produced
    ]
