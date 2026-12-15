# ruff: noqa: F811
import uuid

from sqlalchemy import func, select

from app.core.config import settings
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionRun
from app.modules.harness import kernel, runtime, schemas, service
from tests.test_harness_runtime import plan
from tests.test_media_workflow import studio  # noqa: F401


def root(ids):
    return "/api/v1/projects/" + str(ids["project"])


def ok(response):
    assert response.status_code == 200, response.text
    return response.json()


def request():
    return str(uuid.uuid4())


def control(client, path, action, **fields):
    state = ok(client.get(path))
    return client.post(
        path + "/control",
        json={
            "action": action,
            "expected_revision": state["revision"],
            "request_key": request(),
            **fields,
        },
    )


def approved(studio, monkeypatch, *keys):
    client, sessions, ids = studio
    monkeypatch.setitem(
        kernel._KERNELS, "fixture", lambda *_: {"kind": "finish", "message": "done"}
    )
    endpoint = root(ids) + "/production/runs"
    created = ok(
        client.post(
            endpoint,
            json={
                "request_key": request(),
                "goal": "Work on independent shots",
                "engine": "fixture",
                "plan": plan(*[(k, {}) for k in keys]).model_dump(mode="json"),
            },
        )
    )
    rid = uuid.UUID(created["id"])
    path = endpoint + "/" + str(rid)
    ok(control(client, path, "approve_plan"))
    return client, sessions, rid, path


def take(sessions, rid):
    with sessions() as db:
        t = service.claim(db, rid)
        db.commit()
        return t


def action(sessions, ticket, decision):
    with sessions() as db:
        runtime.apply_action(db, ticket, decision)
        db.commit()


def test_pause_limits_resume(studio, monkeypatch):
    client, sessions, rid, path = approved(studio, monkeypatch, "opening")
    assert ok(control(client, path, "pause"))["status"] == "paused"
    assert (
        ok(control(client, path, "update_limits", limits={"max_total_actions": 500}))["status"]
        == "paused"
    )
    assert ok(control(client, path, "resume"))["status"] == "running"
    assert take(sessions, rid)


def test_targeted_reply_preserves_sibling_plan_approval(studio, monkeypatch):
    client, sessions, rid, path = approved(studio, monkeypatch, "ask", "propose")
    a, b = take(sessions, rid), take(sessions, rid)
    assert a and b
    action(sessions, a, schemas.QuestionAction(kind="question", message="Which voice?"))
    action(sessions, b, schemas.PlanAction(kind="plan", plan=plan(("render", {}))))
    assert ok(client.get(path))["status"] == "needs_plan_approval"
    ok(control(client, path, "reply", task_ids=[a["task_id"]], message="Voice A"))
    assert ok(client.get(path))["status"] == "needs_plan_approval"
    ok(control(client, path, "approve_plan"))
    assert take(sessions, rid)


def test_plain_chat_requires_a_file_before_reporting_video_delivery(studio, monkeypatch):
    client, sessions, ids = studio
    monkeypatch.setattr(settings, "production_harness_enabled", True)
    monkeypatch.setitem(
        kernel._KERNELS,
        "mock",
        lambda *_: {"kind": "finish", "message": "The final MP4 has been rendered and delivered."},
    )
    path = root(ids) + "/conversations"
    conv = ok(client.post(path, json={"title": "Deliver film"}))
    path += "/" + conv["id"]
    chat = ok(
        client.post(
            path + "/messages",
            json={
                "request_key": request(),
                "content": "Produce and deliver a playable final MP4, not a description.",
                "mode": "test",
            },
        )
    )
    rid = uuid.UUID(chat["messages"][-1]["task_id"])
    t = take(sessions, rid)
    runtime.execute(t, sessions)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        task = service.tasks(db, run)[0]
        # Conversational goals are no longer frozen from a keyword. Even an
        # untyped legacy action cannot get a false claim accepted as a reply.
        assert run.status != "succeeded" and task.status == "queued"
        assert task.state["decision_retries"] == 1
        assert "media.plan" in task.state["decision_feedback"]
        assert not task.model_preview and not task.result
        assert db.scalar(select(func.count()).select_from(Generation)) == 0
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == 0
    reply = ok(client.get(path))["messages"][-1]
    assert reply["status"] != "completed"
    assert not reply["context"].get("outputs")


def test_repeat_agent_decision_after_output_validation(studio, monkeypatch):
    from app.adapters.generation.mock import MockProvider
    from tests.test_harness_media_tools import args
    from tests.test_harness_runtime import seeded

    calls = []
    actual = MockProvider.submit

    def counted(self, req):
        calls.append(req.prompt)
        return actual(self, req)

    monkeypatch.setattr(MockProvider, "submit", counted)
    decisions = []

    def scripted(*_):
        decisions.append("generate")
        return {
            "kind": "tool",
            "tool": "media.generate",
            "arguments": args(),
            "message": "Create requested candidate",
        }

    monkeypatch.setitem(kernel._KERNELS, "fixture", scripted)
    sessions, ids, rid = seeded(
        studio,
        plan(("shot_a", {"tools": ["media.generate"], "expected_output": "artifact"})),
        budget_points=100,
        effects=["read", "generate"],
    )
    for _ in range(3):
        with sessions() as db:
            ticket = service.claim(db, rid)
            assert ticket, [
                (t.status, t.error) for t in service.tasks(db, db.get(ProductionRun, rid))
            ]
            db.commit()
        runtime.execute(ticket, sessions)
    with sessions() as db:
        tasks = service.tasks(db, db.get(ProductionRun, rid))
        assert len(decisions) == 2 and len(calls) == 1, (
            decisions,
            calls,
            [(t.status, t.error) for t in tasks],
        )
        assert len(set(calls)) == 1
        jobs = list(db.scalars(select(GenerationJob)))
        assert len(jobs) == 1 and all(j.status == "succeeded" for j in jobs)
        assert len({j.input_snapshot["harness_origin"]["task_id"] for j in jobs}) == 1
        assert len({j.input_snapshot["harness_origin"]["request_key"] for j in jobs}) == 1
        assert db.scalar(select(func.count()).select_from(Generation)) == 1


def test_media_planning_questions_keep_the_reply_contract():
    from app.modules.harness.plan_contracts import initial_output

    assert initial_output("Write a plan to generate a video.") == {}
    assert initial_output("写一个制作短片的脚本") == {}
    assert initial_output("如何制作 MP4？") == {}
    assert initial_output("请导出一段视频")["output_requirements"] == {
        "media_type": "video",
        "has_video": True,
    }
