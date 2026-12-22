"""A terminal batch declared in an outline can finish without a last language request."""

from types import SimpleNamespace

import pytest

from app.modules.harness import batch_delivery, checkpoint, outline, schemas


def approved(*, medium="video", count=1, n=2, expected="artifact", quality=None, final=True):
    steps = [
        schemas.TaskSpec(
            key=f"clip_{i}", goal=f"Clip {i}", kind="tool", tool="media.generate",
            arguments={"request_type": medium, "count": count},
        )
        for i in range(n)
    ]
    state = {"children": [str(i) for i in range(n)]}
    if final:
        state["outline"] = {"tools": ["story.append_shots", "media.plan"], "index": 1}
    return outline.approved_batch(
        state, plan=schemas.Plan(summary="Approved", tasks=steps),
        spec={
            "expected_output": expected, "quality_requirements": quality or {},
            "output_requirements": {"media_type": "video", "has_video": True},
        },
    )


def child(ident, count=1, *, simulated=False):
    outputs = []
    for i in range(count):
        key = f"{ident}.{i}"
        outputs.append({
            "id": key, "kind": "video", "blob_hash": key,
            "reference": {"kind": "generation", "id": key, "expected_blob_hash": key},
            "technical_validation": {
                "blob_hash": key, "media_type": "video", "status": "passed",
                "technical_ready": True, "coverage": {"full_decode": True},
            },
        })
    return SimpleNamespace(id=str(ident), kind="tool", result={
        "tool": "media.job_observe", "status": "succeeded",
        "data": {
            "job_id": str(ident), "status": "succeeded", "outputs": outputs, "is_mock": simulated,
            "technical_validated": True, "materialized": True,
        },
    })


@pytest.mark.parametrize("options", [
    {"final": False}, {"quality": {"require_human_review": True}},
    {"quality": {"criteria": [{"id": "cut"}]}}, {"medium": "audio"}, {"expected": "reply"},
])
def test_optional_or_creative_steps_cannot_be_closed_by_a_media_receipt(options):
    state = approved(**options)
    assert "batch_target" not in state.get("outline", {})
    assert not checkpoint.pending_origin(state)


def test_full_fan_in_preserves_order_and_simulation_disclosure():
    state = approved(n=64, count=8)
    result = batch_delivery.join(state, [child(i, 8, simulated=i == 60) for i in range(64)])
    assert checkpoint.pending_origin(result) == "delivery"
    assert result["outline"]["batch"] == {"count": 512, "kind": "video", "simulated": True}
    assert "batch_target" not in result["outline"]
    assert not result["pending_action"]["artifacts"]
    assert "512" in result["pending_action"]["message"]
    assert [ref["id"] for ref in checkpoint.delivery_selection(result)] == [
        f"{i}.{j}" for i in range(64) for j in range(8)
    ]


@pytest.mark.parametrize("other", ["text", "source", "quote", "project", "image", "video"])
def test_do_not_close_incomplete_media_or_mixed_goals(other):
    state = approved(n=1)
    state["goals"] = [{"proof": "video", "count": 1}, {"proof": other, "count": 1}]
    assert batch_delivery.join(state, [child(0)]) is state
    state["goals"][1]["deferred"] = True
    assert checkpoint.pending_origin(batch_delivery.join(state, [child(0)])) == "delivery"


@pytest.mark.parametrize("case", [
    "missing", "duplicate", "swapped", "truncated", "not_passed", "not_ready", "hash", "count",
    "prior", "other_task", "conflict",
])
def test_incomplete_or_unrelated_results_do_not_claim_the_original_batch(case):
    state, items = approved(), [child(0), child(1)]
    data = items[1].result["data"]
    output = data["outputs"][0]
    if case == "missing":
        items.pop()
    if case == "duplicate":
        data["job_id"] = "0"
    if case == "swapped":
        items.reverse()
    if case == "truncated":
        items[1].result["truncated"] = True
    if case == "not_passed":
        output["technical_validation"]["status"] = "failed"
    if case == "not_ready":
        data["materialized"] = False
    if case == "hash":
        output["reference"]["expected_blob_hash"] = "unrelated"
    if case == "count":
        items[1] = child(1, 2)
    if case == "prior":
        state["pending_action"] = {"kind": "question", "message": "clarify"}
    if case == "other_task":
        items[1].kind = "agent"
    if case == "conflict":
        state["children"][-1] = "another"
    result = batch_delivery.join(state, items)
    assert result is state and "pending_delivery" not in result
