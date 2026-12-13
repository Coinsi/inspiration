"""Request duration is a structured, quoted, decoded part of a video delivery."""

# ruff: noqa: F811
import io
import urllib.request
import uuid
from decimal import Decimal

import pytest
from sqlalchemy import select

from app.adapters.generation.provider_media import JsonMedia
from app.models.billing import BillingSettings, CreditReservation
from app.models.conversation import ConversationMessage
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.modules.billing import wallet
from app.modules.generation import jobs
from app.modules.harness import runtime
from tests.test_agent_plan_quotes import approve
from tests.test_creative_models import group
from tests.test_generation_billing import account
from tests.test_generation_receipt_recovery import make_poll_due, non_eager
from tests.test_harness_credit_retry import claim
from tests.test_harness_outline import MEDIA, SCENES, SCRIPT, SHOTS, read, start
from tests.test_harness_technical_validation import video
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_model_channels import add
from tests.test_platform_models import ROOT, admin


def video_model(studio, monkeypatch, *, timed=True):
    client, sessions, ids = non_eager(studio, monkeypatch)
    admin(sessions, ids)
    response = client.post(
        ROOT + "/model-channels",
        json={
            "name": "Offline video", "endpoint": "http://127.0.0.1:1/v1",
            "token": "offline", "provider_template_id": "muse",
        },
    )
    assert response.status_code == 200, response.text
    model = add(
        client, ROOT, response.json()["id"], name="内部视频", modality="video",
        protocol="muse_video", model="muse-video",
        parameters={"duration": [2, 4, 6]} if timed else {},
        price={"mode": "per_second" if timed else "per_request", "amount": "1.25"},
    )
    provider = group(client, ROOT, [model], name="潮声视频", modality="video")["provider_name"]
    with sessions.begin() as db:
        db.add(BillingSettings(id=1, payment_required=True))
        wallet.change(db, ids["user"], "test_funding", uuid.uuid4(), available=1000)
    return provider


def story(studio, monkeypatch, *, timed=True, finish=None, edit=None):
    provider = video_model(studio, monkeypatch, timed=timed)
    if finish:
        from tests.test_agent_authoring import Author

        author = Author(studio, monkeypatch, content="保存剧本和分镜，生成视频后剪辑成片。")
        tools = [SCRIPT, SHOTS, MEDIA, *finish]
        key = author.action(kind="outline", tools=tools, edit=edit)
        with author.sessions() as db:
            row = db.get(ProductionTask, key)
            assert row.state.get("outline"), (row.status, row.error, row.state)
    else:
        author, key = start(studio, monkeypatch, [SCRIPT, SHOTS, MEDIA])
    _, scene = author.save(SCRIPT, title="码头夜色", scenes=SCENES)
    read(author, "scene", scene["id"])
    author.save(SHOTS, scene_id=scene["id"], shots=[
        {"title": "灯塔", "description": "蓝灯。", "duration_sec": 2},
        {"title": "渡轮", "description": "归港。", "duration_sec": 4},
    ])
    author.action(kind="tool", tool="media.models", arguments={"modality": "video"})
    return author, key, [
        {"provider": provider, "prompt": word, "request_type": "video"}
        for word in ("蓝色灯塔", "渡轮归港")
    ]


def submitted_video(studio, monkeypatch, tmp_path, *, wrong=False, finish=None, edit=None):
    author, key, items = story(studio, monkeypatch, finish=finish, edit=edit)
    sessions = author.sessions
    author.action(kind="tool", tool=MEDIA, arguments={"summary": "按分镜生成", "items": items})
    with sessions() as db:
        root = db.get(ProductionTask, key)
        assert root.status == "waiting_plan", (
            root.status, root.error, root.state.get("decision_feedback")
        )
        visible = author.packets[-1]["outline"]["approved_shots"]
        assert [s["duration_sec"] for s in visible] == [2, 4]
        review = db.get(ConversationMessage, author.message_id).context["production"]
        assert review["plan_estimate"]["shot_seconds"] == [2, 4]
        assert review["plan_estimate"]["minimum_budget"] == 8
        assert Decimal(review["plan_estimate"]["points"]) == Decimal("7.50")
        steps = review["plan"]["tasks"]
        assert [s["arguments"]["provider_params"]["duration"] for s in steps] == [2, 4]
        assert [s["output_requirements"]["duration_ms"] for s in steps] == [2000, 4000]
        assert not db.scalar(select(GenerationJob.id))
        assert not db.scalar(select(CreditReservation.job_id))
        revision = db.get(ProductionRun, author.run_id).revision
    req = uuid.uuid4()
    for _ in range(2):
        with sessions.begin() as db:
            approve(author, db, req, revision, budget=8)

    requests = []
    samples = {
        f"https://media.invalid/clip-{seconds}.mp4": video(
            tmp_path / f"clip-{seconds}.mp4", seconds=(1 if wrong and seconds == 4 else seconds)
        )
        for seconds in (2, 4)
    }

    def upstream(_adapter, method, url, **kwargs):
        if method == "POST":
            form = dict(kwargs["files"])
            seconds = form["seconds"][1]
            requests.append(seconds)
            return {"id": f"clip-{seconds}"}
        assert method == "GET"
        return {"status": "completed", "url": f"https://media.invalid/{url.split('/')[-1]}.mp4"}

    monkeypatch.setattr(JsonMedia, "_request", upstream)
    monkeypatch.setattr(urllib.request, "urlopen", lambda url, timeout: io.BytesIO(samples[url]))
    for _ in items:
        ticket = claim(sessions, author.run_id)
        runtime.execute(ticket, sessions)
        runtime.execute(ticket, sessions)
    with sessions() as db:
        pairs = {
            j.input_snapshot["provider_params"]["duration"]: j.id
            for j in db.scalars(select(GenerationJob))
        }
        assert set(pairs) == {2, 4}
    assert account(studio) == (250, 750)
    # Complete the last planned shot first.
    for jid in (pairs[4], pairs[2]):
        with sessions() as db:
            jobs.execute(db, jid)
            make_poll_due(db, jid)
            jobs.execute(db, jid, receipt_only=True)
            jobs.execute(db, jid, receipt_only=True)
    assert sorted(requests) == ["2", "4"]
    assert account(studio) == (250, 0)
    for _ in items:
        ticket = claim(sessions, author.run_id)
        runtime.execute(ticket, sessions)
    with sessions() as db:
        by_duration = {
            t.specification["arguments"]["provider_params"]["duration"]: t
            for t in db.scalars(select(ProductionTask).where(ProductionTask.parent_id == key))
        }
        assert by_duration[2].status == "succeeded"
        last = by_duration[4]
        check, = last.state["technical_checks"]
        if wrong:
            assert last.status == "failed"
            assert last.error["code"] == "TECHNICAL_VALIDATION_FAILED"
            assert check["error"]["code"] == "EXPECTATION_MISMATCH"
            timing, = [item for item in check["checks"] if item["name"] == "expected_duration_ms"]
            assert timing["expected"] == 4000 and abs(timing["actual"] - 1000) < 100
            assert not last.error["retryable"]
            assert db.get(ProductionRun, author.run_id).status != "succeeded"
        else:
            assert last.status == "succeeded"
            assert check["status"] == "passed" and check["coverage"]["full_decode"]
        assert sorted(db.scalars(select(CreditReservation.settled_units))) == [250, 500]
        assert len(list(db.scalars(select(GenerationJob)))) == 2
    return author, key, pairs


@pytest.mark.parametrize("wrong", [True, False])
def test_shot_duration_reaches_quote_wire_and_full_decode(studio, monkeypatch, tmp_path, wrong):
    author, key, pairs = submitted_video(studio, monkeypatch, tmp_path, wrong=wrong)
    sessions = author.sessions
    if not wrong:
        with sessions.begin() as db:
            # The coordinator may also have looked at these jobs in a
            # different order. Reads cannot reorder the approved sequence.
            parent = db.get(ProductionTask, key)
            parent.state = {**parent.state, "steps": [
                {"receipt": {"tool": "media.job_observe", "status": "succeeded",
                             "data": {"job_id": str(pairs[t])}}}
                for t in (4, 2)
            ]}
            from app.modules.harness import checkpoint

            assert checkpoint.pending_origin(parent.state) == "delivery"
        from tests.test_harness_kernel_control import switch_then_disconnect

        switch_then_disconnect(sessions, author.ids, author.run_id, monkeypatch)
        before = len(author.packets)
        author.action(kind="finish", message="不应再由模型判断")
        assert len(author.packets) == before
        # The parent has a separate validation policy for final delivery.
        with sessions() as db:
            needs_check = db.get(ProductionTask, key).status == "validating_job"
        if needs_check:
            for _ in range(2):
                runtime.execute(claim(sessions, author.run_id), sessions)
        with sessions() as db:
            parent = db.get(ProductionTask, key)
            assert parent.status == "succeeded", parent.error
            published = db.get(ConversationMessage, author.message_id)
            assert "已交付 2 段视频" in published.content
            assert published.context["system_copy"][0]["key"] == "harness.batchVideos"
            completed = published.context["outputs"]
            assert [r["job_id"] for r in completed] == [str(pairs[t]) for t in (2, 4)]
            assert [r["id"] for r in parent.result["verified_outputs"]] == [
                r["id"] for r in completed
            ]


def test_nonmatching_requested_duration_remains_visible_through_requote(studio, monkeypatch):
    from tests.test_agent_plan_quotes import change_inputs

    author, key, items = story(studio, monkeypatch)
    items[0]["provider_params"] = {"duration": 6}
    items[1]["params"] = {"duration": 2.0}
    author.action(kind="tool", tool=MEDIA, arguments={"summary": "调整时长", "items": items})
    change_inputs(author)
    with author.sessions.begin() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "waiting_plan"
        quote = task.state["pending_plan_estimate"]
        assert quote["shot_seconds"] == [2, 4]
        assert Decimal(quote["points"]) == 10
        assert task.state["outline"]["shot_seconds"] == [2, 4]
        run = db.get(ProductionRun, author.run_id)
        plan = run.plan["tasks"]
        assert [s["arguments"]["provider_params"]["duration"] for s in plan] == [6, 2]
        assert "duration" not in plan[1]["arguments"]["params"]
        result = approve(author, db, uuid.uuid4(), run.revision, budget=10)
        assert result["plan_estimate"]["shot_seconds"] == [2, 4]
        assert result["status"] == "needs_plan_approval"
        assert not db.scalar(select(GenerationJob.id))
        assert not db.scalar(select(CreditReservation.job_id))


@pytest.mark.parametrize("mode", [
    "unavailable", "truncated", "different", "inactive", "unknown", "missing", "bool",
    "fractional", "mixed", "copies", "count", "length", "removed",
])
def test_do_not_infer_for_ambiguous_batch_or_unsupported_model(mode):
    from app.modules.harness import media_plan, video_timing

    model = {
        "modality": "video", "provider": "tide", "available": True, "generation_allowed": True,
        "param_schema": {"duration": {"enum": [1, 2, 4]}},
    }
    receipt = {"tool": "media.models", "status": "succeeded", "data": {"models": [model]}}
    state = {
        "outline": {"shots": [{"id": "a"}], "shot_seconds": [2]},
        "steps": [{"receipt": receipt}],
    }
    item = media_plan.Item(request_type="video", provider="tide", prompt="甲")
    if mode == "unavailable":
        receipt["status"] = "failed"
    elif mode == "truncated":
        receipt["truncated"] = True
    elif mode == "different":
        model["provider"] = "wave"
    elif mode == "inactive":
        model["generation_allowed"] = False
    elif mode == "unknown":
        model.pop("param_schema")
    elif mode == "missing":
        state["outline"].pop("shot_seconds")
    elif mode == "bool":
        state["outline"]["shot_seconds"] = [True]
    elif mode == "fractional":
        state["outline"]["shot_seconds"] = [2.9]
    elif mode == "mixed":
        item.request_type = "image"
    elif mode in {"copies", "count"}:
        setattr(item, mode, 2)
    elif mode == "length":
        state["outline"]["shot_seconds"].append(4)
    elif mode == "removed":
        # A newer catalogue supersedes a previous offer, even if the price was identical.
        state["steps"].append({"receipt": {
            **receipt, "data": {"models": [{**model, "param_schema": {}}]},
        }})
    overrides, original = video_timing.match(video_timing.from_outline(state), [item])
    assert not overrides
    if mode in {"copies", "count", "mixed", "length", "missing"}:
        assert not original


@pytest.mark.parametrize(("params", "provider_params"), [
    ({"duration": 4}, {"duration": 2}), ({"duration": True}, {}), ({}, {"duration": False}),
    ({}, {"duration": 0}), ({}, {"duration": "4s"}), ({}, {"duration": -2}),
    ({"duration": 1.5}, {}), ({}, {"duration": 2.1}), ({}, {"duration": []}),
])
def test_invalid_duration_is_never_treated_as_provider_default(params, provider_params):
    from pydantic import ValidationError

    from app.modules.harness import media_plan

    with pytest.raises(ValidationError, match="duration"):
        media_plan.Item(
            provider="tide", request_type="video", prompt="港口",
            provider_params=provider_params, params=params,
        )


def test_acceptance_never_relaxes_or_conflicts_with_plan():
    from app.core.errors import CapabilityUnsupported
    from app.modules.harness.video_timing import acceptance

    options = {"duration": 2}
    strict = {"width": 640, "duration_tolerance_ms": 20}
    assert acceptance("video", options, strict) == {
        **strict, "media_type": "video", "has_video": True, "duration_ms": 2000,
    }
    loose = acceptance("video", options, {"duration_tolerance_ms": 1000})
    assert loose["duration_tolerance_ms"] == 250
    for requirement in [{"duration_ms": 4000}, {"has_video": False}, {"media_type": "audio"}]:
        with pytest.raises(CapabilityUnsupported):
            acceptance("video", options, requirement)
    assert acceptance("image", options, strict) == strict


def test_normalized_duration_is_part_of_the_read_only_quote():
    from app.modules.harness import media_quote

    batch = media_quote.Request(items=[{
        "request_type": "video", "provider": "tide", "prompt": "海浪",
        "params": {"duration": 4, "project": "not-for-display"}, "copies": 3,
    }])
    item, = batch.items
    assert item.generation().provider_params == {"duration": 4}
    assert item.generation().params == {"project": "not-for-display"}
    quote = media_quote.report(batch.items, [{"estimated_points": 5}])
    assert quote["items"][0]["duration_sec"] == 4
    assert quote["points"] == "15" and "not-for-display" not in str(quote)
