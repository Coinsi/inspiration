"""Check the direct chat path end to end without a live model or external charges."""

# ruff: noqa: F811
import io
import urllib.request
import uuid

import pytest
from sqlalchemy import select

from app.adapters.generation.provider_media import JsonMedia
from app.core.config import settings
from app.models.billing import CreditReservation
from app.models.conversation import ConversationMessage
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionAttempt, ProductionEvent, ProductionRun, ProductionTask
from app.modules.generation import jobs, media_engine
from app.modules.harness import runtime, validation_feedback, video_timing, wake
from app.modules.harness.temporal_activities import dispatch_run, inspect_run
from tests.test_generation_billing import account
from tests.test_generation_receipt_recovery import make_poll_due
from tests.test_harness_context import context
from tests.test_harness_conversation import conversation, start
from tests.test_harness_credit_retry import claim, endpoint
from tests.test_harness_editing_tools import source
from tests.test_harness_story_timing import video_model
from tests.test_harness_technical_validation import video
from tests.test_media_workflow import studio  # noqa: F401


def execute_step(sessions, rid):
    if settings.production_orchestrator == "temporal":
        assert inspect_run(sessions, rid)["ready"] == 1
        assert dispatch_run(sessions, rid)
    else:
        runtime.execute(claim(sessions, rid), sessions)


def direct_clip(studio, monkeypatch, tmp_path, *, seconds=107 / 24, goal="生成一段转头回眸的视频"):
    provider = video_model(studio, monkeypatch)
    monkeypatch.setattr(settings, "production_harness_enabled", True)
    _, sessions, ids = studio
    with sessions.begin() as db:
        reply, run, _ = start(
            db, ids, conversation(db, ids), mode="standard", content=goal,
            media={
                "provider": provider, "request_type": "video", "provider_params": {"duration": 4},
            },
        )
        rid, mid = run.id, reply.id
    sample = video(tmp_path / "direct.mp4", audio=False, seconds=seconds)
    requests = []

    def upstream(_adapter, method, url, **kwargs):
        if method == "POST":
            requests.append(dict(kwargs["files"])["seconds"][1])
            return {"id": "clip-4"}
        assert method == "GET"
        return {"status": "completed", "url": "https://media.invalid/direct.mp4"}

    monkeypatch.setattr(JsonMedia, "_request", upstream)
    monkeypatch.setattr(urllib.request, "urlopen", lambda url, timeout: io.BytesIO(sample))
    execute_step(sessions, rid)
    with sessions() as db:
        jid = db.scalars(select(GenerationJob.id)).one()
        jobs.execute(db, jid)
        make_poll_due(db, jid)
        jobs.execute(db, jid, receipt_only=True)
    assert requests == ["4"]
    assert account(studio) == (500, 0)
    monkeypatch.setattr(jobs, "dispatch", lambda *a, **kw: pytest.fail("unexpected new dispatch"))
    return rid, mid, jid


@pytest.mark.parametrize(("frames", "prompt", "accepted", "limit"), [
    (96, "回眸", True, 500),
    (107, "转头回眸", True, 500),
    (108, "转头回眸", True, 500),
    (109, "转头回眸", False, 500),
    (82, "转头回眸", False, 500),
    (107, "按照分镜，严格控制在 4 秒", False, 250),
])
def test_nominal_preset_is_separate_from_exact_timing(
    studio, monkeypatch, tmp_path, frames, prompt, accepted, limit,
):
    client, sessions, ids = studio
    rid, mid, jid = direct_clip(studio, monkeypatch, tmp_path, seconds=frames / 24, goal=prompt)
    ticket = claim(sessions, rid)
    runtime.execute(ticket, sessions)
    with sessions() as db:
        task = db.scalars(select(ProductionTask)).one()
        reply = db.get(ConversationMessage, mid)
        check, = task.state["technical_checks"]
        assert check["expected"]["duration_tolerance_ms"] == limit
        assert task.status == ("succeeded" if accepted else "failed"), task.error
        output, = reply.context["outputs"]
        assert output["job_id"] == str(jid)
        assert db.get(GenerationJob, jid).status == "succeeded"
        assert check["coverage"]["full_decode"] is accepted
        if accepted:
            assert reply.status == "completed" and not reply.error
            assert bool(output.get("clip_timing")) == (frames != 96)
            if frames == 107:
                assert output["clip_timing"] == {"target_ms": 4000, "actual_ms": 4460}
        else:
            assert "目标 4 秒" in reply.error and "clip_timing" not in output
            assert not task.error["retryable"]
    result = client.get(endpoint(ids, rid) + "?view=inspector", headers={"Accept-Language": "en"})
    assert result.status_code == 200
    error = result.json()["tasks"][0]["error"]
    assert not error.get("recovery")
    if not accepted:
        assert "The target is 4 s" in error["message"]
        assert f"tolerance of {limit / 1000} s" in error["message"]
    assert account(studio) == (500, 0)


def historical_clip(studio, monkeypatch, tmp_path):
    rid, mid, jid = direct_clip(studio, monkeypatch, tmp_path)
    client, sessions, ids = studio
    with monkeypatch.context() as old:
        old.setattr(video_timing, "casual_clip", lambda *args: False)
        execute_step(sessions, rid)
    with sessions.begin() as db:
        task = db.scalars(select(ProductionTask)).one()
        assert task.status == "failed"
        assert validation_feedback.recheckable(task.state["technical_checks"][0])
        task.error = {
            "code": "TECHNICAL_VALIDATION_FAILED", "message": "old generic failure",
            "retryable": False, "job_id": str(jid),
        }
        msg = db.get(ConversationMessage, mid)
        msg.error = "old generic failure"
    url = endpoint(ids, rid)
    response = client.get(url + "?view=inspector", headers={"Accept-Language": "zh"})
    assert response.status_code == 200
    view = response.json()
    step, = view["tasks"]
    assert all(s in step["error"]["message"] for s in ["4.46 秒", "0.25 秒", "0.5 秒"])
    assert step["error"]["recovery"] == "recheck_media" and "state" not in step
    assert "blob_hash" not in response.text and "source_fingerprint" not in response.text
    control = {
        "action": "recheck_media", "request_key": str(uuid.uuid4()),
        "expected_revision": view["revision"], "task_ids": [step["id"]],
    }
    return rid, mid, jid, url + "/control?view=inspector", control


def test_recheck_only_decodes_the_original_and_never_charges(studio, monkeypatch, tmp_path):
    client, sessions, _ = studio
    rid, mid, jid, url, control = historical_clip(studio, monkeypatch, tmp_path)
    with sessions() as db:
        original = db.scalars(select(Generation.id)).one()
        assert db.get(ProductionRun, rid).status == "failed"
    for _ in range(2):
        response = client.post(url, json=control)
        assert response.status_code == 200, response.text
        assert response.json()["tasks"][0]["status"] == "validating_job"
    assert client.post(url, json={**control, "request_key": str(uuid.uuid4())}).status_code == 409
    ticket = claim(sessions, rid)
    runtime.execute(ticket, sessions)
    runtime.execute(ticket, sessions)
    assert claim(sessions, rid) is None
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        assert run.status == "succeeded", run.error
        task = db.scalars(select(ProductionTask)).one()
        check, = task.state["technical_checks"]
        assert check["status"] == "passed" and check["coverage"]["full_decode"]
        assert "recheck_refs" not in task.state
        reply = db.get(ConversationMessage, mid)
        assert not reply.error and reply.status == "completed"
        output, = reply.context["outputs"]
        assert output["id"] == str(original) and output["job_id"] == str(jid)
        assert output["clip_timing"] == {"target_ms": 4000, "actual_ms": 4460}
        assert db.scalars(select(Generation.id)).one() == original
        assert db.scalars(select(GenerationJob.id)).one() == jid
        assert db.scalars(select(CreditReservation.settled_units)).one() == 500
        event = db.scalars(select(ProductionEvent).where(
            ProductionEvent.kind == "user.recheck_media"
        )).one()
        assert event.run_id == rid
        attempt = db.get(ProductionAttempt, uuid.UUID(ticket["attempt_id"]))
        assert attempt.operation["phase"] == "validate" and attempt.operation["job_id"] == str(jid)
    assert client.post(url, json=control).json()["status"] == "succeeded"
    assert account(studio) == (500, 0)


def test_temporal_recheck_reopens_retired_run_without_new_generation(studio, monkeypatch, tmp_path):
    client, sessions, _ = studio
    monkeypatch.setattr(settings, "production_orchestrator", "temporal")
    rid, mid, jid, url, control = historical_clip(studio, monkeypatch, tmp_path)
    assert inspect_run(sessions, rid) == {"status": "failed", "terminal": True}
    assert not wake.take(sessions)
    assert client.post(url, json=control).status_code == 200
    assert len(wake.take(sessions)) == 1
    assert inspect_run(sessions, rid)["ready"] == 1
    assert dispatch_run(sessions, rid)
    assert inspect_run(sessions, rid) == {"status": "succeeded", "terminal": True}
    assert not wake.take(sessions) and not dispatch_run(sessions, rid)
    with sessions() as db:
        assert db.get(ConversationMessage, mid).status == "completed"
        assert db.scalars(select(GenerationJob.id)).one() == jid
    assert account(studio) == (500, 0)


def test_recheck_rejects_replaced_output_and_wrong_origin(studio, monkeypatch, tmp_path):
    client, sessions, _ = studio
    rid, _, jid, url, control = historical_clip(studio, monkeypatch, tmp_path)
    with sessions.begin() as db:
        job = db.get(GenerationJob, jid)
        original = job.input_snapshot
        job.input_snapshot = {**original, "harness_origin": {"run_id": str(uuid.uuid4())}}
    assert client.post(url, json=control).status_code == 409
    with sessions.begin() as db:
        db.get(GenerationJob, jid).input_snapshot = original
        row = db.scalars(select(Generation)).one()
        row.id = uuid.uuid4()
    assert client.post(url, json=control).status_code == 409
    assert claim(sessions, rid) is None
    assert account(studio) == (500, 0)


def test_longer_audio_cannot_consume_both_sides_of_chat_tolerance(studio, tmp_path):
    from app.modules.harness.technical_validation import validate_output

    _, sessions, ids = studio
    path = tmp_path / "short-picture.mp4"
    media_engine.run([
        "-f", "lavfi", "-i", "testsrc=size=160x90:rate=24:duration=3.75",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=4.25",
        "-c:a", "aac", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path),
    ])
    ref = source(sessions, ids, path.read_bytes(), "video", duration_ms=4250)
    with sessions() as db:
        check = validate_output(
            db, context(db, ids), ref, expected={"duration_ms": 4000, "duration_tolerance_ms": 500},
        )
    assert check["status"] == "failed" and check["checks"][-1]["name"] == "picture_coverage"
    assert "画面只有 3.75 秒" in validation_feedback.failure(check)["message"]


def test_precision_contracts_and_private_diagnostics():
    for prompt in ("必须是4秒", "4秒整", "Keep it exactly 4 seconds"):
        assert not video_timing.casual_clip(True, "generate", prompt, {})
    assert not video_timing.casual_clip(False, "generate", "回眸", {})
    assert not video_timing.casual_clip(True, "generation_1", "回眸", {})
    for requirements in ({"duration_ms": 4000}, {"duration_tolerance_ms": 80}, {"width": 1920}):
        assert not video_timing.casual_clip(True, "generate", "回眸", requirements)
    for code in ("CONTENT_MISMATCH", "SOURCE_UNAVAILABLE", "DECODE_FAILED", "not public"):
        check = {
            "error": {"code": code, "message": "not public"},
            "checks": [{"status": "failed", "name": "content_integrity", "actual": "not public"}],
        }
        result = validation_feedback.failure(check, index=2)
        assert "not public" not in str(result) and "第 2 个" in result["message"]


@pytest.mark.parametrize(("prompt", "frames", "accepted"), [
    ("不超过4秒", 100, False),
    ("不要超过 4 秒", 104, False),
    ("至少 4 秒", 92, False),
    ("画面保持 4 秒以内", 96, True),
    ("at least 4 seconds", 98, True),
])
def test_numeric_limits_survive_validation_and_decode(
    studio, monkeypatch, tmp_path, prompt, frames, accepted,
):
    _, sessions, _ = studio
    rid, _, _ = direct_clip(studio, monkeypatch, tmp_path, seconds=frames / 24, goal=prompt)
    runtime.execute(claim(sessions, rid), sessions)
    with sessions() as db:
        task = db.scalars(select(ProductionTask)).one()
        check, = task.state["technical_checks"]
        assert task.status == ("succeeded" if accepted else "failed")
        assert check["expected"]["duration_tolerance_ms"] == video_timing.STRICT_MS
        if not accepted:
            assert not validation_feedback.recheckable(check)
            assert "4 秒" in validation_feedback.failure(check)["message"]


def test_duration_range_stays_out_of_provider_arguments():
    from app.modules.harness import media_plan

    item = media_plan.Item(
        provider="test", request_type="video", prompt="风景", provider_params={"duration": 4},
        min_duration_ms=3800, max_duration_ms=4000,
    )
    assert item.limits() == {"min_duration_ms": 3800, "max_duration_ms": 4000}
    assert "min_duration_ms" not in item.generation().model_dump()
    with pytest.raises(ValueError):
        media_plan.Item(**{**item.model_dump(), "max_duration_ms": 3900})
