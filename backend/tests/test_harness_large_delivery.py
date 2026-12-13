"""Large approved collections can finish without handing a bulk selector to a model."""

# ruff: noqa: F811
import io
import uuid

import pytest
from PIL import Image
from pydantic import ValidationError
from sqlalchemy import event

from app.core.errors import Conflict
from app.models.generation import Generation
from app.models.harness import ProductionRun, ProductionTask
from app.modules.harness import checkpoint, runtime, schemas, service, technical_validation
from app.storage import cas
from tests.test_harness_context import context
from tests.test_harness_evidence import complete, nested, produced
from tests.test_harness_finish_validation import claim
from tests.test_harness_kernel_control import switch_then_disconnect
from tests.test_harness_runtime import registered_fixture_kernel  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401


def add_output(db, first_id, index):
    source = db.get(Generation, uuid.UUID(first_id))
    data = io.BytesIO()
    Image.new("RGB", (80, 40), (index, 10, 20)).save(data, "PNG")
    blob = cas.put_bytes(db, data.getvalue(), "image/png", width=80, height=40)
    extra = Generation(
        project_id=source.project_id, job_id=source.job_id, target_id=source.target_id,
        provider=source.provider, output_blob_hash=blob.hash, output_type="image",
    )
    db.add(extra)


def queue_collection(studio):
    sessions, ids, rid, parent, children, _ = nested(studio, requirements={"media_type": "image"})
    with sessions.begin() as db:
        ctx = context(db, ids)
        for i, child_id in enumerate(children):
            receipts = []
            for batch in range(3):
                ref, receipt = produced(db, ctx, ids)
                for j in range(7):
                    add_output(db, ref["id"], i * 21 + batch * 7 + j)
                receipts.append(receipt)
            child = db.get(ProductionTask, child_id)
            complete(child, receipts[0])
            child.state = {"steps": [{"receipt": r} for r in receipts]}
            child.result = {"receipts": receipts}
        service.reconcile(db, db.get(ProductionRun, rid))
    ticket = claim(sessions, rid)
    with sessions.begin() as db:
        runtime.apply_action(db, ticket, schemas.FinishAction(kind="finish", message="完成整组"))
    with sessions() as db:
        task = db.get(ProductionTask, parent)
        assert task.status == "validating_job"
        selected = task.state["validation_finish"]["action"]["artifacts"]
        assert len(selected) == 48 and len({r["id"] for r in selected}) == len(selected)
        assert not task.result.get("verified_outputs")
    return sessions, ids, rid, parent, selected


def test_model_cannot_use_the_server_only_selection_or_enlarge_a_replay():
    action = {"kind": "finish", "message": "完成", "artifacts": [{"id": i} for i in range(33)]}
    with pytest.raises(ValidationError):
        schemas.FinishAction.model_validate(action)
    state = {}
    checkpoint.bind_delivery(state, action, {})
    assert checkpoint.pending_origin(state) == "delivery"
    assert not state["pending_action"]["artifacts"]
    assert checkpoint.delivery_selection(state) == action["artifacts"]
    state["pending_delivery"]["references"].pop()
    with pytest.raises(Conflict):
        checkpoint.pending_origin(state)


def test_batch_recheck_preserves_every_id_and_order_across_restart_and_model_switch(
    studio, monkeypatch
):
    sessions, ids, rid, parent, selected = queue_collection(studio)
    engine, statements = sessions.kw["bind"], []

    def record(_conn, _cursor, sql, *_):
        statements.append(sql)

    ticket = claim(sessions, rid)
    event.listen(engine, "before_cursor_execute", record)
    try:
        runtime.execute(ticket, sessions)
    finally:
        event.remove(engine, "before_cursor_execute", record)
    with sessions.begin() as db:
        task = db.get(ProductionTask, parent)
        assert task.status == "queued", task.error
        assert checkpoint.delivery_selection(task.state) == selected
        assert len(task.state["finish_technical_checks"]) == len(selected)
        # Do not include another file which only became available after approval.
        add_output(db, selected[0]["id"], 100)
    print("Rechecked", len(selected), "outputs with", len(statements), "statements")
    assert sum("FROM generation " in " ".join(q.split()) for q in statements) <= 8
    switch_then_disconnect(sessions, ids, rid, monkeypatch)
    technical_validation._CACHE.clear()
    runtime.execute(claim(sessions, rid), sessions)
    with sessions() as db:
        task = db.get(ProductionTask, parent)
        assert task.status == "succeeded", task.error
        assert task.result["message"] == "完成整组"
        assert [o["reference"] for o in task.result["verified_outputs"]] == selected
        assert "pending_delivery" not in task.state


@pytest.mark.parametrize("drift", ["eligibility", "requirements"])
def test_changed_selection_after_decode_cannot_replan_or_broaden_the_handoff(studio, drift):
    sessions, _, rid, parent, selected = queue_collection(studio)
    runtime.execute(claim(sessions, rid), sessions)
    with sessions.begin() as db:
        task = db.get(ProductionTask, parent)
        assert task.status == "queued", task.error
        if drift == "eligibility":
            db.delete(db.get(Generation, uuid.UUID(selected[-1]["id"])))
        else:
            task.specification = {**task.specification, "output_requirements": {}}
    runtime.execute(claim(sessions, rid), sessions)
    with sessions() as db:
        task = db.get(ProductionTask, parent)
        assert task.status == "failed"
        assert not task.result.get("verified_outputs")
        assert "repair_finish" not in task.state
