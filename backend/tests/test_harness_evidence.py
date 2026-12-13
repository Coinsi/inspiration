"""Aggregate only reachable durable outputs; final-file selection is not a trust grant."""

# ruff: noqa: F811
import io
import uuid

import pytest
from PIL import Image
from pydantic import ValidationError

from app.core.errors import Conflict
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.modules.harness import runtime, schemas, service
from app.modules.harness.evidence import collect_receipts, evidence_tasks
from app.modules.harness.media_tools import observe_job
from app.modules.harness.technical_validation import validate_output
from app.modules.harness.verification import verify_output
from app.storage import cas
from tests.test_harness_context import context
from tests.test_harness_runtime import plan, registered_fixture_kernel, seeded  # noqa: F401
from tests.test_media_workflow import changing_video, studio  # noqa: F401


def produced(db, ctx, ids, *, raw=None, expected=None):
    if raw is None:
        data = io.BytesIO()
        Image.new("RGB", (80, 40), "red").save(data, "PNG")
        raw, kind, metadata = data.getvalue(), "image", {"width": 80, "height": 40}
    else:
        kind, metadata = "video", {"width": 320, "height": 180, "duration_ms": 2000}
    blob = cas.put_bytes(db, raw, "image/png" if kind == "image" else "video/mp4", **metadata)
    job = GenerationJob(
        project_id=ctx.project.id,
        created_by=ctx.user.id,
        target_id=uuid.UUID(ids["shot"]),
        provider="fixture-local-encoded",
        status="succeeded",
        request_type=kind,
    )
    db.add(job)
    db.flush()
    gen = Generation(
        project_id=ctx.project.id,
        job_id=job.id,
        target_id=uuid.UUID(ids["shot"]),
        provider=job.provider,
        output_blob_hash=blob.hash,
        output_type=kind,
    )
    db.add(gen)
    db.flush()
    reference = {"kind": "generation", "id": str(gen.id), "expected_blob_hash": blob.hash}
    assert validate_output(db, ctx, reference, expected=expected)["status"] == "passed"
    receipt = {
        "tool": "media.job_observe",
        "status": "succeeded",
        "data": observe_job(db, ctx, job, check_storage=False),
    }
    return reference, receipt


def complete(task, receipt):
    task.status = "succeeded"
    task.state = {"steps": [{"receipt": receipt}], "job_receipt": receipt}
    task.result = {"receipts": [receipt]}


def nested(studio, *, requirements=None):
    sessions, ids, rid = seeded(
        studio,
        plan(("film", {"expected_output": "artifact", "output_requirements": requirements or {}})),
    )
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        parent = service.tasks(db, run)[0]
        service.add_plan(
            db,
            run,
            plan(
                ("cover", {"expected_output": "artifact"}),
                ("render", {"expected_output": "artifact"}),
            ),
            parent,
        )
        children = [row for row in service.tasks(db, run) if row.parent_id == parent.id]
        unrelated = ProductionTask(
            run_id=run.id, key="unrelated", goal="另一件事", status="succeeded"
        )
        db.add(unrelated)
        db.flush()
        db.commit()
        return sessions, ids, rid, parent.id, [row.id for row in children], unrelated.id


def test_default_delivery_uses_approved_order_even_for_legacy_results(studio):
    sessions, ids, rid, parent, children, _ = nested(studio)
    with sessions.begin() as db:
        ctx = context(db, ids)
        second, right = produced(db, ctx, ids)
        first, left = produced(db, ctx, ids)
        complete(db.get(ProductionTask, children[1]), right)
        complete(db.get(ProductionTask, children[0]), left)
        service.reconcile(db, db.get(ProductionRun, rid))
    with sessions() as db:
        receipts = collect_receipts(db, db.get(ProductionRun, rid), db.get(ProductionTask, parent))
        ctx = context(db, ids)
        default = verify_output(db, ctx, "artifact", receipts)
        assert [item["reference"] for item in default] == [first, second]
        explicit = verify_output(db, ctx, "artifact", receipts, artifact_refs=[second, first])
        assert [item["reference"] for item in explicit] == [second, first]


def test_parent_finish_selects_real_video_after_children_without_requiring_image_to_be_video(
    studio, changing_video
):
    requirements = {"has_video": True, "width": 320, "height": 180, "duration_ms": 2000}
    sessions, ids, rid, parent_id, children, _ = nested(studio, requirements=requirements)
    with sessions() as db:
        ctx = context(db, ids)
        image, image_receipt = produced(db, ctx, ids)
        video, video_receipt = produced(db, ctx, ids, raw=changing_video, expected=requirements)
        complete(db.get(ProductionTask, children[0]), image_receipt)
        complete(db.get(ProductionTask, children[1]), video_receipt)
        service.reconcile(db, db.get(ProductionRun, rid))
        db.commit()
        ticket = service.claim(db, rid)
        assert ticket["task_id"] == str(parent_id)
        db.commit()
        runtime.apply_action(
            db,
            ticket,
            schemas.FinishAction(kind="finish", message="完成最终视频", artifacts=[video]),
        )
        db.commit()
        task = db.get(ProductionTask, parent_id)
        assert task.status == "succeeded"
        assert [row["id"] for row in task.result["verified_outputs"]] == [video["id"]]
        assert (
            task.result["verified_outputs"][0]["technical_validation"]["expected"]["has_video"]
            is True
        )
        assert image["id"] not in {row["id"] for row in task.result["verified_outputs"]}


def test_finish_cannot_select_unrelated_or_invented_media_even_when_context_mentions_it(studio):
    sessions, ids, rid, parent_id, children, unrelated_id = nested(studio)
    with sessions() as db:
        ctx = context(db, ids)
        own, receipt = produced(db, ctx, ids)
        foreign, foreign_receipt = produced(db, ctx, ids)
        for child in children:
            complete(db.get(ProductionTask, child), receipt)
        complete(db.get(ProductionTask, unrelated_id), foreign_receipt)
        parent = db.get(ProductionTask, parent_id)
        parent.state = {
            **parent.state,
            "preserved_results": [
                {"id": str(unrelated_id), "result": {"receipts": [foreign_receipt]}}
            ],
        }
        run = db.get(ProductionRun, rid)
        service.reconcile(db, run)
        db.commit()
        ticket = service.claim(db, rid)
        db.commit()
        for selected in [
            foreign,
            {**own, "id": str(uuid.uuid4())},
            {**own, "expected_blob_hash": "a" * 64},
            {"id": own["id"]},
        ]:
            with pytest.raises(Conflict):
                runtime.apply_action(
                    db,
                    ticket,
                    schemas.FinishAction(kind="finish", message="不应接受", artifacts=[selected]),
                )
        assert parent.status == "running"
        runtime.apply_action(
            db,
            ticket,
            schemas.FinishAction(kind="finish", message="只交付本流程结果", artifacts=[own]),
        )
        db.commit()
        assert parent.status == "succeeded"


def test_default_aggregate_deduplicates_and_ignores_superseded_child_snapshots(studio):
    sessions, ids, rid, parent_id, children, unrelated_id = nested(studio)
    with sessions() as db:
        ctx = context(db, ids)
        current, receipt = produced(db, ctx, ids)
        replaced, old = produced(db, ctx, ids)
        complete(db.get(ProductionTask, children[0]), receipt)
        stale = db.get(ProductionTask, children[1])
        complete(stale, old)
        stale.status = "superseded"
        parent = db.get(ProductionTask, parent_id)
        parent.state = {
            **parent.state,
            "child_results": [{"id": str(stale.id), "result": {"receipts": [old]}}],
        }
        db.flush()
        run = db.get(ProductionRun, rid)
        receipts = collect_receipts(db, run, parent)
        verified = verify_output(db, ctx, "artifact", receipts)
        assert [row["id"] for row in verified] == [current["id"]]
        with pytest.raises(Conflict):
            verify_output(db, ctx, "artifact", receipts, artifact_refs=[replaced])
        # Same-run parent_id alone is insufficient: current declared children wins.
        extra = db.get(ProductionTask, unrelated_id)
        extra.parent_id = parent.id
        complete(extra, old)
        db.flush()
        assert extra.id not in {row.id for row in evidence_tasks(db, run, parent)}


def test_retained_old_revision_dependency_is_valid_but_unlinked_result_is_not(studio):
    sessions, ids, rid = seeded(
        studio,
        plan(
            ("source", {}),
            ("consumer", {"dependencies": ["source"], "expected_output": "artifact"}),
            ("other", {}),
        ),
    )
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        rows = {row.key: row for row in service.tasks(db, run)}
        ctx = context(db, ids)
        ref, receipt = produced(db, ctx, ids)
        complete(rows["source"], receipt)
        rows["consumer"].revision = 2
        run.revision = 2
        db.flush()
        assert rows["source"].id in {row.id for row in evidence_tasks(db, run, rows["consumer"])}
        assert (
            verify_output(db, ctx, "artifact", collect_receipts(db, run, rows["consumer"]))[0]["id"]
            == ref["id"]
        )
        rows["consumer"].dependencies = []
        rows["consumer"].state = {
            "preserved_results": [{"id": str(rows["source"].id), "result": rows["source"].result}]
        }
        db.flush()
        with pytest.raises(Conflict):
            verify_output(db, ctx, "artifact", collect_receipts(db, run, rows["consumer"]))


def test_creative_quality_requirements_only_apply_to_actual_artifact_delivery():
    quality = {"criteria": [{"id": "look", "instruction": "武器精美", "kind": "visual"}]}
    for expected in ["reply", "observation", "candidate"]:
        with pytest.raises(ValidationError):
            schemas.TaskSpec(
                key="invalid", goal="校验", expected_output=expected, quality_requirements=quality
            )
    assert schemas.TaskSpec(
        key="valid", goal="校验", expected_output="artifact", quality_requirements=quality
    )


def test_repair_malformed_final_reference_without_regenerating_or_accepting_model_evidence(
    studio, monkeypatch
):
    from app.modules.harness import kernel

    sessions, ids, rid, parent_id, children, _ = nested(studio)
    with sessions() as db:
        ctx = context(db, ids)
        own, receipt = produced(db, ctx, ids)
        for child in children:
            complete(db.get(ProductionTask, child), receipt)
        service.reconcile(db, db.get(ProductionRun, rid))
        db.commit()

    calls = []

    def decide(_, packet, media):
        calls.append(True)
        if len(calls) == 1:
            # A real local writer nested a claimed technical result inside the locator.
            forged = {"reference": {**own, "technical_validation": {"status": "passed"}}}
            return {"kind": "finish", "message": "未经核对", "artifacts": [forged]}
        assert packet["repair_finish"] and not packet["tools"]
        assert "artifacts" in packet["decision_feedback"]
        if len(calls) == 2:
            # Even another attempt at discovery cannot reopen the tool phase.
            return {"kind": "tool", "tool": "capabilities.discover", "arguments": {}}
        return {"kind": "finish", "message": "已经核对了结果", "artifacts": []}

    monkeypatch.setitem(kernel._KERNELS, "fixture", decide)
    for index in range(3):
        ticket = runtime._schedule(sessions, rid, allow_dispatch=True)
        assert ticket and ticket["task_id"] == str(parent_id)
        runtime.execute(ticket, sessions)
        with sessions() as db:
            parent = db.get(ProductionTask, parent_id)
            if index < 2:
                assert parent.status == "queued", parent.error
                assert parent.state["repair_finish"] is True
                assert parent.state["decision_retries"] == index + 1
                assert not parent.state.get("steps") and not parent.result.get("verified_outputs")
            else:
                assert parent.status == "succeeded", parent.error
                assert parent.result["message"] == "已经核对了结果"
                assert not parent.state.get("repair_finish")
                assert [out["id"] for out in parent.result["verified_outputs"]] == [own["id"]]
            assert all(db.get(ProductionTask, c).status == "succeeded" for c in children)
    assert len(calls) == 3


@pytest.mark.parametrize("retries", [0, 1, 2])
@pytest.mark.parametrize("has_output", [False, True])
def test_unknown_finish_selector_can_never_turn_into_a_result(
    studio, monkeypatch, retries, has_output
):
    from app.modules.harness import kernel

    if has_output:
        sessions, ids, rid, _, children, _ = nested(studio)
        with sessions() as db:
            run = db.get(ProductionRun, rid)
            run.policy = {**run.policy, "max_retries": retries}
            _, receipt = produced(db, context(db, ids), ids)
            for child in children:
                complete(db.get(ProductionTask, child), receipt)
            service.reconcile(db, run)
            db.commit()
    else:
        sessions, _, rid = seeded(
            studio, plan(("deliver", {"expected_output": "artifact"})), max_retries=retries
        )
    forged = {"kind": "generation", "id": str(uuid.uuid4()), "expected_blob_hash": "1" * 64}
    monkeypatch.setitem(kernel._KERNELS, "fixture", lambda *_: {
        "kind": "finish", "message": "不应发布", "artifacts": [forged],
    })
    attempts = 1 + (retries if has_output else 0)
    for _ in range(attempts):
        ticket = runtime._schedule(sessions, rid, allow_dispatch=True)
        assert ticket
        runtime.execute(ticket, sessions)
    assert runtime._schedule(sessions, rid, allow_dispatch=True) is None
    with sessions() as db:
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert task.status == "failed" and task.attempts == attempts
        assert not task.result.get("verified_outputs") and not task.result.get("message")
        assert forged["id"] not in str(task.error)


def test_aggregate_only_retrieves_proof_fields_for_reachable_tasks(studio):
    import json

    from sqlalchemy import event

    from app.modules.harness import checkpoint
    from tests.test_screenplay_performance import measured

    _, sessions, ids = studio
    with sessions.begin() as db:
        ctx = context(db, ids)
        run = ProductionRun(
            project_id=ctx.project.id, created_by=ctx.user.id,
            request_key=uuid.uuid4(), goal="多段工作交接", status="running",
        )
        db.add(run)
        db.flush()
        large = "unneeded-body-" + "x" * 16_000
        sources = []
        for index in range(24):
            job_id = str(uuid.uuid4())
            ref = {"id": str(uuid.uuid4()), "kind": "generation", "expected_blob_hash": "a" * 64}
            receipt = {
                "status": "succeeded", "tool": "media.job_observe",
                "data": {
                    "job_id": job_id, "status": "succeeded", "technical_validated": True,
                    "is_mock": False, "outputs": [{
                        "kind": "image", "reference": ref,
                        "technical_validation": {"status": "passed", "checks": [large]},
                    }],
                },
            }
            read = {
                "status": "succeeded", "tool": "project.read",
                "data": {"id": str(uuid.uuid4()), "body": large},
            }
            row = ProductionTask(
                run_id=run.id, key=str(index), goal="创作", status="succeeded",
                plan_position=index,
                state={"steps": [{"receipt": read}], "job_receipt": receipt, "review": large},
                result={"receipts": [read, receipt], "message": large},
                specification={"directives": large},
            )
            db.add(row)
            sources.append(row)
        db.flush()
        parent = ProductionTask(
            run_id=run.id, key="verify", status="running", goal="检查",
            dependencies=[str(source.id) for source in sources],
        )
        db.add(parent)
        db.flush()
        ids = run.id, parent.id
    with sessions() as db:
        run = db.get(ProductionRun, ids[0])
        task = db.get(ProductionTask, ids[1])
        loaded = []

        @event.listens_for(db, "loaded_as_persistent")
        def record(_, instance):
            if isinstance(instance, ProductionTask):
                loaded.append(instance.id)

        with measured(db) as statements:
            results = collect_receipts(db, run, task)
        bundle = {"receipts": results}
        assert len(list(checkpoint._pinned_receipts(bundle))) == 24
        assert len([v for v in results if v["tool"] == "project.read"]) == 24
        serialized = json.dumps(bundle)
        print("handoff SELECTs rows bytes", statements["SELECT"], len(loaded), len(serialized))
        assert statements["SELECT"] <= 2 and not loaded
        assert len(serialized) < 24_000 and "unneeded-body-" not in serialized


@pytest.mark.parametrize("reader", ["delivery", "bridge", "detail", "conversation"])
def test_old_parent_aggregate_cannot_restore_a_replaced_dependency(studio, reader):
    from app.modules.conversation import production, production_view

    sessions, ids, rid = seeded(
        studio, plan(("original", {}), ("current", {}), ("bridge", {"dependencies": ["current"]}),
                     ("delivery", {"dependencies": ["bridge"]})),
    )
    with sessions() as db:
        ctx = context(db, ids)
        run = db.get(ProductionRun, rid)
        rows = {task.key: task for task in service.tasks(db, run)}
        previous, old = produced(db, ctx, ids)
        current, new = produced(db, ctx, ids)
        complete(rows["original"], old)
        rows["original"].status = "superseded"
        complete(rows["current"], new)
        rows["bridge"].status = "succeeded"
        rows["bridge"].result = {"message": "old handoff", "receipts": [old]}
        db.flush()
        # A leaf from an older release can still rely on its own receipt list.
        rows["current"].state = {}
        rows["current"].result = {
            "receipts": [{"status": "succeeded", "data": {"job_id": new["data"]["job_id"]}}]
        }
        db.flush()
        if reader in {"conversation", "detail"}:
            active = list(production_view.tasks(db, [rid])) if reader == "conversation" else [
                t for t in rows.values() if t.status != "superseded"
            ]
            jobs, tasks, owned = production._projection_jobs(db, run, active)
            assert not tasks[rows["bridge"].id]
            assert list(jobs[rid]) == [uuid.UUID(new["data"]["job_id"])]
            outputs = production._outputs(db, run, jobs[rid], owned)
            assert [o["id"] for o in outputs] == [current["id"]]
            return

        available = collect_receipts(db, run, rows[reader])
        with pytest.raises(Conflict):
            verify_output(db, ctx, "artifact", available, artifact_refs=[previous])
        assert verify_output(db, ctx, "artifact", available)[0]["id"] == current["id"]


@pytest.mark.parametrize("authority", ["other_member", "unrecognized_tool", "malformed_id"])
def test_a_read_cannot_substitute_a_different_members_file_for_delivery(studio, authority):
    from app.models.identity import Membership, User
    from app.modules.harness.verification import artifact_outputs

    _, sessions, ids = studio
    with sessions.begin() as db:
        ctx = context(db, ids)
        mine, accepted = produced(db, ctx, ids)
        theirs, received = produced(db, ctx, ids)
        # Matching bytes do not establish ownership, even inside one project.
        assert mine["expected_blob_hash"] == theirs["expected_blob_hash"]
        if authority == "other_member":
            colleague = User(
                username="another", email="another@example.com",
                display_name="Another", password_hash="unused",
            )
            db.add(colleague)
            db.flush()
            db.add(Membership(project_id=ctx.project.id, user_id=colleague.id, role="admin"))
            job = db.get(GenerationJob, uuid.UUID(received["data"]["job_id"]))
            job.created_by = colleague.id
            db.flush()
            assert observe_job(db, ctx, job)["outputs"][0]["id"] == theirs["id"]
        elif authority == "unrecognized_tool":
            received["tool"] = "project.read"
        else:
            received["data"]["job_id"] = "unusable"
        with pytest.raises(Conflict):
            artifact_outputs(db, ctx, [received], [theirs])
        with pytest.raises(Conflict):
            artifact_outputs(db, ctx, [received, accepted], [theirs])
        visible = artifact_outputs(db, ctx, [received, accepted])
        assert [item["id"] for item in visible] == [mine["id"]]
