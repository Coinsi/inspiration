"""Long actions, bounded handoffs, immutable delivery evidence and graph boundaries."""

# ruff: noqa: F811
import copy
import json
import uuid
from types import SimpleNamespace

import pytest

from app.core.errors import Conflict, NotFound
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun
from app.modules.conversation.production import _job_ids
from app.modules.harness import checkpoint, kernel, runtime, service
from app.modules.harness.evidence import collect_receipts
from app.modules.harness.prompt_budget import MAX_BYTES, bounded
from app.modules.harness.verification import artifact_outputs
from tests.test_harness_context import context
from tests.test_harness_evidence import produced
from tests.test_harness_runtime import plan, registered_fixture_kernel, seeded  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401


def test_oldest_output_survives_the_tool_window_and_revalidates(studio):
    sessions, ids, rid = seeded(studio)
    with sessions() as db:
        ctx = context(db, ids)
        reference, receipt = produced(db, ctx, ids)
        job_id = uuid.UUID(receipt["data"]["job_id"])
        run = db.get(ProductionRun, rid)
        task = service.tasks(db, run)[0]
        state = {}
        for i in range(1, 48):
            value = (
                receipt
                if i == 1
                else {"tool": "project.overview", "status": "succeeded", "data": {"step": i}}
            )
            checkpoint.record(
                state, value, SimpleNamespace(id=uuid.uuid4(), number=i), status="queued"
            )
            state["steps"] = [*state.get("steps", []), {"receipt": value}][-20:]
        task.state, task.attempts = state, 47
        db.commit()
        task = service.tasks(db, run)[0]
        assert len(checkpoint.snapshot(task.state)["recent"]) == 24
        assert list(_job_ids(task)) == [job_id]
        assert checkpoint.handoff(task)["latest_links"][0]["id"] == str(job_id)
        receipts = collect_receipts(db, run, task)
        assert (
            artifact_outputs(db, ctx, receipts, [reference])[0]["reference"]["id"]
            == reference["id"]
        )
        db.get(GenerationJob, job_id).status = "canceled"
        db.flush()
        with pytest.raises(Conflict):
            artifact_outputs(db, ctx, receipts, [reference])


def test_read_result_pages_only_current_graph_edges(studio):
    sessions, ids, rid = seeded(
        studio,
        plan(("source", {}), ("unrelated", {}), ("next", {"dependencies": ["source"]})),
    )
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        rows = {task.key: task for task in service.tasks(db, run)}
        for key in ("source", "unrelated"):
            rows[key].status = "succeeded"
            rows[key].result = {"message": key * 1800}
        pins = [validated_video() for _ in range(17)]
        rows["source"].result = {**rows["source"].result, "receipts": pins}
        ticket = service.claim(db, rid)
        db.commit()
        model = runtime.prepare(db, ticket)["packet"]
        assert model["dependencies"][0]["result"]["truncated"]
        execution = runtime.tool_context(run, ticket, rows["next"])
        ctx = context(db, ids)
        args = checkpoint.ReadResult(task_id=rows["source"].id, message_offset=2400)
        data = checkpoint.read_result(db, ctx, execution, args)
        assert len(data["message"]) == 2400 and data["message_length"] == 10800
        assert data["total_validated"] == 17
        args.output_offset = 12
        rest = checkpoint.read_result(db, ctx, execution, args)
        assert data["validated_receipts"] + rest["validated_receipts"] == pins
        with pytest.raises(NotFound):
            checkpoint.read_result(
                db, ctx, execution, checkpoint.ReadResult(task_id=rows["unrelated"].id)
            )
        rows["source"].status = "superseded"
        db.flush()
        with pytest.raises(NotFound):
            checkpoint.read_result(db, ctx, execution, args)


def test_large_fan_in_fits_without_losing_ids_decisions_or_recent_steps():
    items = [
        {
            "id": str(uuid.uuid4()),
            "goal": "镜头合成" * 900,
            "result": {"message": "交付记录" * 900, "receipts": [{"data": "x" * 9000}]},
        }
        for _ in range(64)
    ]
    packet = {
        "dependencies": items,
        "child_results": copy.deepcopy(items),
        "context": {"facts": {"user_decision": [{"text": "不要改结尾"}]}},
        "steps": [{"receipt": {"tool": "project.overview", "status": "succeeded"}}],
    }
    value = bounded(packet, kernel.SYSTEM)
    assert len((kernel.SYSTEM + json.dumps(value, ensure_ascii=False)).encode()) <= MAX_BYTES
    assert value["context"] == packet["context"]
    assert value["steps"] == packet["steps"]
    assert [d["id"] for d in value["dependencies"]] == [d["id"] for d in items]
    assert all(d["result"]["truncated"] for d in value["child_results"])
    assert len(packet["dependencies"][0]["goal"]) == 3600


def validated_video():
    return {
        "tool": "media.job_observe",
        "status": "succeeded",
        "data": {
            "job_id": str(uuid.uuid4()),
            "technical_validated": True,
            "outputs": [
                {
                    "kind": "video",
                    "reference": {
                        "kind": "generation",
                        "id": str(uuid.uuid4()),
                        "expected_blob_hash": "a" * 64,
                    },
                    "technical_validation": {"status": "passed"},
                }
            ],
        },
    }


def test_handoff_retains_verified_selection_and_legacy_executor_progress():
    state = {"checkpoint": 12}
    kept, intermediate, failed = [validated_video() for _ in range(3)]
    failed["data"]["outputs"][0]["technical_validation"]["status"] = "failed"
    checkpoint.record(state, kept, SimpleNamespace(id=uuid.uuid4(), number=13), status="queued")
    assert state["checkpoint"] == 12
    assert checkpoint.snapshot(state)["counts"] == {"media.job_observe": 1}
    assert checkpoint.snapshot({"checkpoint": 8}) == {}
    assert len(checkpoint.references({"checkpoint": state["agent_checkpoint"]})) == 1
    source = {
        "message": "验证" * 9000,
        "receipts": [intermediate, failed, kept],
        "verified_outputs": [kept["data"]["outputs"][0]],
    }
    result = checkpoint.compact_result(source)
    assert result["receipts"] == [kept]
    assert len(json.dumps(result, ensure_ascii=False).encode()) <= 2800
    source.pop("verified_outputs")
    result = checkpoint.compact_result(source)
    assert result["receipts"] == [intermediate, kept]


def test_independent_batch_reports_verified_files_without_repeating_large_selectors():
    from app.modules.harness import kernel

    children = []
    for index in range(64):
        job = validated_video()
        data = job["data"]
        data.update(status="succeeded", is_mock=(index == 3))
        for _ in range(4):
            data["outputs"].extend(validated_video()["data"]["outputs"])
        # A long output set is compacted twice on high fan-in.
        data["metadata"] = "x" * 48000
        saved = checkpoint.compact_result(job)
        minimal = checkpoint.compact_result(saved, max_bytes=1200)
        assert checkpoint.validated_media_counts(minimal) == {"video": 5}
        assert len(minimal["receipts"]) < 5
        children.append({"result": minimal, "id": str(uuid.uuid4())})

    packet = {"task": {}, "tools": [], "child_results": children}
    view = kernel.decision_packet(packet, kernel.BATCH_RESULT_SYSTEM)
    assert view["batch_totals"] == {"video": 320}
    assert len(view["child_results"]) == 64 and view["child_results"][3]["is_mock"] is True
    assert "expected_blob_hash" not in str(view) and "expected_blob_hash" in str(packet)
    assert len(json.dumps(view).encode()) < 8000
    # Other tasks, including the downstream editor, retain all available locators.
    assert kernel.decision_packet(packet, kernel.SYSTEM) == packet
    for issue in [
        {"result": {**minimal, "status": "failed"}},
        {"result": {"truncated": True}},
        children[0],
    ]:
        incomplete = {**packet, "child_results": [*children, issue]}
        fallback = kernel.decision_packet(incomplete, kernel.BATCH_RESULT_SYSTEM)
        assert "batch_totals" not in fallback
        assert fallback["child_results"] == incomplete["child_results"]


def test_count_requires_evidence_for_every_media_record():
    source = validated_video()
    source["data"].update(status="succeeded", is_mock=False)
    assert checkpoint.validated_media_counts(source) == {"video": 1}
    for edit in [
        {"technical_validation": {"status": "failed"}},
        {"reference": {"id": str(uuid.uuid4())}},
        {"kind": "not_a_media_type"},
    ]:
        broken = copy.deepcopy(source)
        broken["data"]["outputs"][0].update(edit)
        assert checkpoint.validated_media_counts(broken) is None
    source["data"]["outputs"] *= 2
    assert checkpoint.validated_media_counts(source) is None


def test_cloud_batch_projects_before_trimming_or_reserving(studio, monkeypatch):
    """A menu no longer needed for delivery must not displace checked files."""
    from app.adapters.assist import cloud_llm
    from app.models.harness import ProductionAttempt
    from app.modules.harness import kernel_modalities

    sessions, _, rid = seeded(studio, plan(("coordinator", {})))
    children = []
    for _ in range(64):
        job = validated_video()
        job["data"].update(
            is_mock=False, status="succeeded", metadata="x" * 5000,
            outputs=[validated_video()["data"]["outputs"][0] for _ in range(4)],
        )
        children.append({"id": str(uuid.uuid4()), "result": checkpoint.compact_result(job)})
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        run.engine = "cloud_llm"
        task, = service.tasks(db, run)
        task.state = {
            "outline": {"tools": ["story.create_novel", "media.plan"], "index": 2},
            "steps": [
                {"receipt": {
                    "tool": "media.models", "status": "succeeded",
                    "data": {"models": [{"description": "未选用的通道" * 80}] * 22},
                }},
                {"receipt": {
                    "tool": "media.plan", "status": "succeeded",
                    "data": {"estimate": "user-approved"},
                }},
            ],
            "saved_resources": [{"id": str(uuid.uuid4()), "kind": "novel", "title": "归港"}],
            "child_results": children,
        }
        db.flush()
        ticket = service.claim(db, rid)
    assert ticket
    monkeypatch.setattr(kernel_modalities, "resolve_cloud_input", lambda *_a, **_kw: {
        "config": {"base_url": "local", "api_key": "", "model": "isolated"},
        "input_contract": kernel_modalities.InputCapabilities().model_dump(),
        "profile": None,
    })
    seen = []

    def capture(system, content, *_args, **_kw):
        seen.append((system, content[0]["text"]))
        return '{"kind":"finish","message":"共 256 段视频。"}', {"total_tokens": 777}

    monkeypatch.setattr(cloud_llm, "_chat", capture)
    runtime.execute(ticket, sessions)
    with sessions() as db:
        attempt = db.get(ProductionAttempt, uuid.UUID(ticket["attempt_id"]))
        assert len(seen) == 1, (attempt.status, attempt.error)
        amount = attempt.operation["model_reservation"]["reserved"]["model_tokens"]
        system, wire = seen[0]
        view = json.loads(wire)
        print("Batch prompt and reservation", len((system + wire).encode()), amount)
        assert system == kernel.BATCH_RESULT_SYSTEM
        assert view.get("batch_totals") == {"video": 256}
        assert len(view["child_results"]) == 64
        assert view["steps"][-1]["receipt"]["data"] == {"estimate": "user-approved"}
        assert view["saved_resources"][0]["title"] == "归港"
        assert "media.models" not in wire and "expected_blob_hash" not in wire
        assert 0 < len((system + wire).encode()) <= amount < 30_000
        assert attempt.operation["input_hash"] and attempt.status == "succeeded"
