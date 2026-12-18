"""One paid batch, an independently approved cut and an immutable local film."""

# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import select

from app.models.billing import CreditReservation
from app.models.conversation import ConversationMessage
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.models.timeline import Timeline
from app.modules.generation import jobs
from app.modules.harness import runtime
from app.modules.harness.assembly import CREATE, EXPORT
from tests.test_generation_billing import account
from tests.test_harness_credit_retry import claim
from tests.test_harness_runtime import command
from tests.test_harness_story_timing import submitted_video
from tests.test_media_workflow import studio  # noqa: F401

OPTIONS = {"name": "归港初剪", "height": 720, "aspect_ratio": "9:16", "mute": True}


def present(studio, monkeypatch, tmp_path, *, render=True):
    author, key, pairs = submitted_video(
        studio, monkeypatch, tmp_path, finish=[CREATE, EXPORT] if render else [CREATE],
        edit=OPTIONS if render else {"name": OPTIONS["name"]},
    )
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "queued", (task.status, task.error)
        assert task.state["pending_action"]["tool"] == CREATE
        assert task.state["outline"]["index"] == 3
        expected = task.state["outline"]["assembly"]["sources"]
        assert [s["duration_ms"] for s in expected] == [2000, 4000]
        assert not db.scalar(select(Timeline.id))
    before = len(author.packets)
    author.action(kind="finish", message="服务端创建草案")
    assert len(author.packets) == before
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "waiting_review", (
            task.status, task.error, task.state["steps"][-1], task.state.get("decision_feedback"),
        )
        ctx = db.get(ConversationMessage, author.message_id).context
        view = ctx["production"]
        assert [out["job_id"] for out in ctx["outputs"]] == [str(pairs[t]) for t in (2, 4)]
        assert view["outline"]["completed"] == 3
        review, = view["reviews"]
        assert review["tool"] == CREATE
        assert review["arguments"]["name"] == OPTIONS["name"]
        assert review["proposal"]["duration_ms"] == 6000
        assert [i["generation_id"] for i in review["arguments"]["clips"]] == [
            source["id"] for source in expected
        ]
        proposal = review["proposal"]["assembly"]
        assert [s["blob_hash"] for s in proposal["sources"]] == [
            source["expected_blob_hash"] for source in expected
        ]
        assert proposal["render"] == (
            {k: v for k, v in OPTIONS.items() if k != "name"} if render else None
        )
        assert not db.scalar(select(Timeline.id))
        assert not db.scalar(select(GenerationJob.id).where(GenerationJob.provider == "local"))
        return author, key, expected, {
            "task_ids": [key], "review_id": review["review_id"],
            "expected_revision": view["revision"], "request_key": uuid.uuid4(),
        }


def approve_cut(author, decision):
    for _ in range(2):
        with author.sessions.begin() as db:
            command(db, author.ids, author.run_id, "approve_tool", **decision)
    with author.sessions() as db:
        line, = db.scalars(select(Timeline))
        assert line.name == OPTIONS["name"]
        return line.id, line.revision


def run_export(author, key, line_id, revision, *, steps=5):
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        action = task.state["pending_action"]
        assert action["tool"] == EXPORT and task.state["outline"]["index"] == steps - 1
        assert action["arguments"] == {
            "timeline_id": str(line_id), "revision": revision, "height": 720,
            "aspect_ratio": "9:16", "mute": True,
        }
        assert not db.scalar(select(GenerationJob.id).where(GenerationJob.provider == "local"))
    ticket = claim(author.sessions, author.run_id)
    runtime.execute(ticket, author.sessions)
    runtime.execute(ticket, author.sessions)
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "waiting_job", (
            task.status, task.error, task.state["steps"][-1], task.state.get("decision_feedback"),
        )
        render, = db.scalars(select(GenerationJob).where(GenerationJob.provider == "local"))
        assert render.target_id == line_id and render.input_snapshot["options"]["mute"] is True
        assert [c["duration_ms"] for c in render.input_snapshot["clips"]] == [2000, 4000]
        render_id = render.id
        jobs.execute(db, render_id)
    runtime.execute(claim(author.sessions, author.run_id), author.sessions)
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "queued", (task.status, task.error)
        check, = task.state["technical_checks"]
        assert check["status"] == "passed"
        assert check["metadata"]["width"] == 720 and check["metadata"]["height"] == 1280
        assert check["coverage"]["full_decode"]
        assert abs(check["coverage"]["video_duration_ms"] - 6000) <= 125
        assert task.state["outline"]["index"] == steps
        assert task.state["outline"]["delivery"]["expected_blob_hash"] == check["blob_hash"]
    return render_id


def test_save_then_export_publishes_only_the_approved_verified_film(studio, monkeypatch, tmp_path):
    author, key, expected, decision = present(studio, monkeypatch, tmp_path)
    ident, revision = approve_cut(author, decision)
    from tests.test_harness_kernel_control import switch_then_disconnect

    before = len(author.packets)
    # Each explicit selection validates its replacement before it goes
    # offline. Keep the first outage in force through export, then restore
    # the resolver only for the second user-initiated configuration check.
    with monkeypatch.context() as first_outage:
        switch_then_disconnect(author.sessions, author.ids, author.run_id, first_outage)
        render_id = run_export(author, key, ident, revision)
    switch_then_disconnect(author.sessions, author.ids, author.run_id, monkeypatch)
    # A paid generation and a separate creative decision are both unnecessary.
    author.action(kind="finish", message="不能替换成品", artifacts=[expected[1]])
    assert len(author.packets) == before
    with author.sessions() as db:
        needs_check = db.get(ProductionTask, key).status == "validating_job"
    if needs_check:
        for _ in range(2):
            runtime.execute(claim(author.sessions, author.run_id), author.sessions)
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "succeeded", (task.status, task.error)
        assert db.get(ProductionRun, author.run_id).status == "succeeded"
        message = db.get(ConversationMessage, author.message_id)
        ctx = message.context
        assert ctx["production"]["outline"]["completed"] == 5
        assert "720 × 1280" in message.content and "6 秒" in message.content
        assert ctx["system_copy"][0]["key"] == "harness.assemblyMutedFile"
        film, = ctx["outputs"]
        assert film["job_id"] == str(render_id)
        verified, = task.result["verified_outputs"]
        assert film["id"] == verified["id"] == task.state["outline"]["delivery"]["id"]
        assert sorted(db.scalars(select(CreditReservation.settled_units))) == [250, 500]
        assert len(list(db.scalars(select(GenerationJob)))) == 3
    assert account(studio) == (250, 0)

def test_timeline_only_does_not_export_without_a_render_grant(studio, monkeypatch, tmp_path):
    author, key, _, decision = present(studio, monkeypatch, tmp_path, render=False)
    line_id, _ = approve_cut(author, decision)
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert "pending_action" not in task.state
        assert task.state["outline"]["index"] == 4
        assert not db.scalar(select(GenerationJob.id).where(GenerationJob.provider == "local"))
    author.action(kind="tool", tool=EXPORT, arguments={"timeline_id": str(line_id), "revision": 1})
    with author.sessions() as db:
        assert db.get(ProductionTask, key).state["decision_retries"] == 1
        assert not db.scalar(select(GenerationJob.id).where(GenerationJob.provider == "local"))


def test_refusal_waits_for_user_before_allowing_a_different_cut(studio, monkeypatch, tmp_path):
    from app.modules.harness import service

    author, key, original, decision = present(studio, monkeypatch, tmp_path)
    for _ in range(2):
        with author.sessions.begin() as db:
            command(db, author.ids, author.run_id, "reject_tool", **decision)
    with author.sessions.begin() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "waiting_input" and not db.scalar(select(Timeline.id))
        assert not service.claim(db, author.run_id)
        command(db, author.ids, author.run_id, "reply", message="渡轮在前，灯塔只留后 1 秒。")

    def propose(clips):
        author.action(kind="tool", tool=CREATE, arguments={
            "name": OPTIONS["name"], "summary": "重排并缩短第二段", "clips": clips,
        })

    first = {"generation_id": original[1]["id"], "duration_ms": 4000}
    second = {"generation_id": original[0]["id"], "in_point_ms": 1000, "duration_ms": 1000}
    propose([first, {**second, "in_point_ms": 1001}])
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "queued"
        assert task.state["steps"][-1]["receipt"]["status"] == "failed"
        assert not db.scalar(select(Timeline.id))
    propose([first, second])
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "waiting_review", (task.error, task.state["steps"][-1])
        review = task.state["review"]["review"]
        assert review["result"]["duration_ms"] == 5000
        decision.update(review_id=task.state["review_id"], request_key=uuid.uuid4(),
                        expected_revision=db.get(ProductionRun, author.run_id).revision)
    line_id, _ = approve_cut(author, decision)
    runtime.execute(claim(author.sessions, author.run_id), author.sessions)
    with author.sessions() as db:
        render, = db.scalars(select(GenerationJob).where(GenerationJob.target_id == line_id))
        clips = render.input_snapshot["clips"]
        assert [c["generation_id"] for c in clips] == [original[1]["id"], original[0]["id"]]
        assert [c["duration_ms"] for c in clips] == [4000, 1000]
        assert clips[1]["in_point_ms"] == 1000
        assert sorted(db.scalars(select(CreditReservation.settled_units))) == [250, 500]


@pytest.mark.parametrize("phase", ["proposal", "revision", "file"])
def test_changed_sources_or_timeline_cannot_silently_replace_the_reviewed_film(
    studio, monkeypatch, tmp_path, phase
):
    from app.core.errors import Conflict
    from app.models.generation import Generation

    author, key, original, decision = present(studio, monkeypatch, tmp_path)
    if phase != "proposal":
        line_id, _ = approve_cut(author, decision)
    with author.sessions.begin() as db:
        if phase == "revision":
            db.get(Timeline, line_id).revision += 1
        else:
            source = db.get(Generation, uuid.UUID(original[0]["id"]))
            source.output_blob_hash = original[1]["expected_blob_hash"]
    if phase == "proposal":
        with pytest.raises(Conflict), author.sessions.begin() as db:
            command(db, author.ids, author.run_id, "approve_tool", **decision)
        with author.sessions() as db:
            assert not db.scalar(select(Timeline.id))
            assert db.get(ProductionTask, key).status == "waiting_review"
    else:
        runtime.execute(claim(author.sessions, author.run_id), author.sessions)
        with author.sessions() as db:
            parent = db.get(ProductionTask, key)
            assert parent.state["steps"][-1]["receipt"]["status"] == "failed"
            assert "delivery" not in parent.state["outline"]
    with author.sessions() as db:
        assert not db.scalar(select(GenerationJob.id).where(GenerationJob.provider == "local"))
        assert len(list(db.scalars(select(GenerationJob)))) == 2
    assert account(studio) == (250, 0)


def test_failed_child_keeps_paid_results_without_starting_a_cut(studio, monkeypatch, tmp_path):
    author, key, _ = submitted_video(
        studio, monkeypatch, tmp_path, wrong=True, finish=[CREATE, EXPORT]
    )
    with author.sessions() as db:
        parent = db.get(ProductionTask, key)
        assert parent.status == "blocked"
        assert parent.state["outline"]["joining"] and "pending_action" not in parent.state
        assert not db.scalar(select(Timeline.id))
        assert len(list(db.scalars(select(GenerationJob)))) == 2

@pytest.mark.parametrize("tools,edit", [
    (["media.plan", EXPORT], None), ([CREATE, EXPORT], None),
    (["media.plan", CREATE, CREATE], None),
    (["media.plan", CREATE, EXPORT, EXPORT], None),
    (["story.create_script", "media.plan"], OPTIONS),
    (["media.plan", CREATE], OPTIONS),
])
def test_only_one_ordered_assembly_after_generation(studio, monkeypatch, tools, edit):
    from tests.test_agent_authoring import Author

    author = Author(studio, monkeypatch)
    key = author.action(kind="outline", tools=tools, edit=edit)
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert not task.state.get("outline") and task.state["decision_retries"] == 1
        assert not db.scalar(select(GenerationJob.id))
        assert not db.scalar(select(Timeline.id))


@pytest.mark.parametrize("fault", ["count", "image", "missing", "length"])
def test_invalid_assembly_fails_before_pricing_or_reservation(studio, monkeypatch, fault):
    from tests.test_harness_story_timing import story

    author, key, items = story(studio, monkeypatch, finish=[CREATE, EXPORT])
    if fault == "missing":
        items.pop()
    elif fault == "length":
        items[0]["provider_params"] = {"duration": 1800}
    elif fault == "count":
        items[1]["count"] = 2
    else:
        items[1]["request_type"] = "image"
    author.action(
        kind="tool", tool="media.plan", arguments={"summary": "制作并剪辑", "items": items}
    )
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "queued"
        assert not task.state.get("pending_plan") and not task.state.get("pending_media_plan")
        assert not db.scalar(select(CreditReservation.job_id))
        assert not db.scalar(select(GenerationJob.id))


def test_historical_ratio_cannot_override_selected_render():
    from app.modules.harness import assembly_settings, schemas

    options = schemas.AssemblyOptions(name="片尾", aspect_ratio="9:16", mute=False)
    edit = assembly_settings.propose(
        "之前导出的是 16:9，这回竖屏。导出时请勿静音", options, rendering=True,
    )
    assert edit["render"] == {"height": 720, "aspect_ratio": "9:16", "mute": False}


@pytest.mark.parametrize("fault", ["contract", "effect", "storage"])
def test_recheck_export_policy_before_spending_a_credit(studio, monkeypatch, fault):
    import copy

    from app.core.errors import Conflict, RunLimitExceeded
    from tests.test_agent_plan_quotes import approve
    from tests.test_harness_story_timing import story

    author, key, items = story(studio, monkeypatch, finish=[CREATE, EXPORT])
    author.action(
        kind="tool", tool="media.plan", arguments={"summary": "制作并剪辑", "items": items}
    )
    with author.sessions.begin() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "waiting_plan", task.error
        run = db.get(ProductionRun, author.run_id)
        revision = run.revision
        if fault == "contract":
            frozen = copy.deepcopy(task.state["contract"])
            frozen["tool_contracts"][EXPORT]["version"] = "retired"
            task.state = {**task.state, "contract": frozen}
        if fault == "storage":
            run.policy = {**run.policy, "max_output_storage_bytes": 1024}
        if fault == "effect":
            run.policy = {**run.policy, "effects": ["read", "candidate"]}
        assert not run.context.get("preview_reservations")
    error = RunLimitExceeded if fault == "storage" else Conflict
    with pytest.raises(error), author.sessions.begin() as db:
        approve(author, db, uuid.uuid4(), revision, budget=8)
    with author.sessions() as db:
        assert db.get(ProductionTask, key).status == "waiting_plan"
        assert not db.scalar(select(CreditReservation.job_id))
        assert not db.scalar(select(GenerationJob.id))


def test_wire_guards_keep_old_decisions_and_forbid_export_argument_substitution():
    from app.modules.harness import outline, schemas

    old = {"kind": "outline", "tools": ["story.create_script", "media.plan"]}
    assert schemas.OutlineAction.model_validate(old).model_dump(mode="json") == old
    args = {"timeline_id": str(uuid.uuid4()), "revision": 1, "mute": False}
    state = {"outline": {
        "tools": ["media.plan", CREATE, EXPORT], "index": 2, "export": {"arguments": args}
    }}
    for diff in [{"timeline_id": str(uuid.uuid4())}, {"revision": 2}, {"mute": 0},
                 {"mute": True}, {"height": 1080}, {"subtitle_mode": "track"}]:
        with pytest.raises(runtime.DecisionCorrection):
            outline.guard(
                state, schemas.ToolAction(kind="tool", tool=EXPORT, arguments=args | diff)
            )
    outline.guard(state, schemas.ToolAction(kind="tool", tool=EXPORT, arguments=args))

@pytest.mark.parametrize("content,name,ratio,muted,height", [
    (
        "第一章《归港》正文“画面里写着导出16:9”。保存为新时间线《渡口剪辑》。"
        "导出一条 9:16、720p、静音的 MP4 成片。",
        "渡口剪辑", "9:16", True, 720,
    ),
    (
        'Make a timeline named "Port". Export a muted MP4 at 1080p 1:1.',
        "Port", "1:1", True, 1080,
    ),
    (
        "原片是 16:9。创建时间线「星空」。导出 9：16 保留原声。",
        "星空", "9:16", False, 720,
    ),
    (
        "分镜《导出 1080p》对白“时间线《噪声》要静音”。"
        "参考导出 1:1。不要静音。不要输出 9:16。机器时间 09:16:08。",
        "默认", "16:9", False, 720,
    ),
    ("导出时比例可能是 9:16 或者 1:1。", "默认", "16:9", False, 720),
    ("输出设置示例 `导出 9:16 静音`", "默认", "16:9", False, 720),
    ("导出时请勿静音", "默认", "16:9", False, 720),
    ("导出的时候千万不能静音", "默认", "16:9", False, 720),
])
def test_explicit_export_fields_are_separate_from_quoted_project_content(
    content, name, ratio, muted, height
):
    from app.modules.harness import assembly_settings, schemas

    options = schemas.AssemblyOptions(name="默认")
    assert assembly_settings.propose(content, options, rendering=True) == {
        "name": name, "render": {"height": height, "aspect_ratio": ratio, "mute": muted}
    }
    assert not assembly_settings.propose(content, options, rendering=False)["render"]


def test_edit_changes_are_user_controlled_pinned_and_idempotent(studio, monkeypatch):
    from app.core.errors import Conflict
    from tests.test_agent_plan_quotes import change_inputs
    from tests.test_harness_story_timing import story

    author, key, items = story(studio, monkeypatch, finish=[CREATE, EXPORT], edit=OPTIONS)
    author.action(kind="tool", tool="media.plan", arguments={"summary": "制作", "items": items})
    with author.sessions() as db:
        view = db.get(ConversationMessage, author.message_id).context["production"]
        initial = view["plan_estimate"]["assembly"]
        assert initial["render"]["mute"] is True and initial["name"] == OPTIONS["name"]
    edited = {
        "name": "夜港", "render": {"aspect_ratio": "1:1", "height": 1080, "mute": False},
    }

    def submit(revision, value, request):
        with author.sessions.begin() as db:
            return command(
                db, author.ids, author.run_id, "approve_plan",
                expected_revision=revision, request_key=request, budget_points=8, assembly=value,
            )

    with pytest.raises(Conflict):
        submit(view["revision"], {**edited, "render": None}, uuid.uuid4())
    change_inputs(author)
    fresh = submit(view["revision"], edited, uuid.uuid4())
    assert fresh["status"] == "needs_plan_approval"
    assert fresh["plan_estimate"]["assembly"] == initial
    token = uuid.uuid4()
    for _ in range(2):
        submit(fresh["revision"], edited, token)
    with pytest.raises(Conflict):
        submit(fresh["revision"], initial, token)
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.state["outline"]["edit"] == edited
        assert task.status == "waiting_children" and len(task.state["children"]) == 2
        assert not db.scalar(select(GenerationJob.id))
        assert not db.scalar(select(Timeline.id))


def test_clients_cannot_add_export_to_a_save_only_plan(studio, monkeypatch):
    from pydantic import ValidationError

    from app.core.errors import Conflict
    from app.modules.conversation.schemas import ProductionControl
    from app.modules.harness import schemas
    from tests.test_harness_story_timing import story

    author, _, items = story(studio, monkeypatch, finish=[CREATE])
    author.action(kind="tool", tool="media.plan", arguments={"summary": "制作", "items": items})
    edit = {"name": "私改", "render": {"aspect_ratio": "9:16", "height": 720, "mute": True}}
    with pytest.raises(Conflict), author.sessions.begin() as db:
        command(db, author.ids, author.run_id, "approve_plan", budget_points=8, assembly=edit)
    with author.sessions() as db:
        assert not db.scalar(select(GenerationJob.id))
        assert not db.get(ProductionRun, author.run_id).context.get("plan_grants")
    for schema, options in (
        (schemas.Control, {"request_key": uuid.uuid4()}),
        (ProductionControl, {"run_id": author.run_id}),
    ):
        base = {"expected_revision": 1, **options}
        assert "assembly" not in schema(**base, action="approve_plan").model_dump(mode="json")
        with pytest.raises(ValidationError):
            schema(**base, action="reply", assembly=edit)
        with pytest.raises(ValidationError):
            schema(**base, action="approve_plan", assembly={**edit, "render": {"mute": True}})


@pytest.mark.parametrize("when", ["before", "after"])
@pytest.mark.parametrize("replaced", [False, True], ids=["intact", "changed-grant"])
def test_approved_export_recovers_on_either_side_of_enqueue(
    studio, monkeypatch, tmp_path, when, replaced
):
    from datetime import timedelta

    from app.models.harness import ProductionAttempt
    from app.modules.harness import service
    from tests.test_agent_timeline_exports import WorkerGone, crash_before_enqueue

    author, key, _, decision = present(studio, monkeypatch, tmp_path)
    approve_cut(author, decision)
    sessions, rid = author.sessions, author.run_id
    ticket = claim(sessions, rid)
    if when == "before":
        request = crash_before_enqueue(monkeypatch, sessions, ticket)
    else:
        original = runtime.invoke

        def crash_after(db, *args, **kwargs):
            assert original(db, *args, **kwargs).status == "succeeded"
            db.commit()
            raise WorkerGone()

        with monkeypatch.context() as mp:
            mp.setattr(runtime, "invoke", crash_after)
            with pytest.raises(WorkerGone):
                runtime.execute(ticket, sessions)
        with sessions.begin() as db:
            op = db.get(ProductionAttempt, uuid.UUID(ticket["attempt_id"])).operation
            request = op["request_key"]
            db.get(ProductionTask, key).lease_expires_at = service.now() - timedelta(seconds=2)
        assert claim(sessions, rid) is None

    if replaced:
        from sqlalchemy.orm.attributes import flag_modified

        with sessions.begin() as db:
            task = db.get(ProductionTask, key)
            assert task.status == "uncertain"
            action = task.state["pending_action"]
            # 1 compares equal to True in Python but is a different wire value.
            changed = {**action, "arguments": {**action["arguments"], "mute": 1}}
            task.state = {**task.state, "pending_action": changed}
            flag_modified(task, "state")  # SQLAlchemy also compares True == 1.
        with sessions() as db:
            state = db.get(ProductionTask, key).state
            assert type(state["pending_action"]["arguments"]["mute"]) is int
            assert state["outline"]["export"]["arguments"]["mute"] is True
        assert claim(sessions, rid) is None
        runtime.execute(ticket, sessions)
        with sessions() as db:
            task = db.get(ProductionTask, key)
            assert task.status == "uncertain"
            assert type(task.state["pending_action"]["arguments"]["mute"]) is int
            assert not task.state.get("waiting_job_id")
            renders = db.scalars(select(GenerationJob).where(GenerationJob.provider == "local"))
            assert len(list(renders)) == int(when == "after")
        return

    if when == "before":
        retry = claim(sessions, rid)
        assert retry and retry["attempt_id"] != ticket["attempt_id"]
        runtime.execute(ticket, sessions)
        runtime.execute(retry, sessions)
    else:
        assert claim(sessions, rid) is None
    with sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "waiting_job"
        assert not task.state.get("pending_action")
        (render,) = db.scalars(select(GenerationJob).where(GenerationJob.provider == "local"))
        assert render.input_snapshot["harness_origin"]["request_key"] == request
        assert task.state["waiting_job_id"] == str(render.id)
        assert sorted(db.scalars(select(CreditReservation.settled_units))) == [250, 500]


def test_inspect_the_delivered_film_before_a_required_quality_report(studio, monkeypatch, tmp_path):
    from app.modules.harness import kernel, plan_contracts

    original = plan_contracts.initial_output

    def reviewed(goal):
        return {
            **original(goal), "expected_output": "artifact",
            "quality_requirements": {
                "criteria": [{
                    "id": "picture", "kind": "visual", "coverage": "sampled",
                    "instruction": "核对两个片段的抽样画面",
                }],
            },
        }

    monkeypatch.setattr(plan_contracts, "initial_output", reviewed)
    author, key, sources, decision = present(studio, monkeypatch, tmp_path)
    line_id, revision = approve_cut(author, decision)
    render_id = run_export(author, key, line_id, revision)
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert "pending_action" not in task.state
        film = task.state["outline"]["delivery"]
        assert film["id"] not in {row["id"] for row in sources}
        assert set(task.state["loaded_tools"]) == {"media.inspect", "quality.check"}
    author.action(kind="finish", message="缺少验收回执")
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "queued" and task.state["decision_feedback"]
        assert not task.result.get("verified_outputs")
    author.action(
        kind="tool", tool="media.inspect", arguments={
            "reference": film, "frame_times_ms": [1000, 4000],
        },
    )
    decisions = []

    def assess(config, packet, media):
        prompt = kernel.prepare_cloud_prompt(packet, media)
        decisions.append((prompt, [part["type"] for part in media]))
        last = prompt.view["steps"][-1]["receipt"]
        if last["tool"] == "media.inspect":
            return {"kind": "tool", "tool": "quality.check", "arguments": {"report": {
                "artifacts": [last["data"]["reference"]],
                "findings": [{
                    "criterion_id": "picture", "outcome": "met",
                    "rationale": "仅核对了两处抽帧",
                    "observation_ids": [last["invocation_id"]],
                }],
            }}}
        return {
            "kind": "finish", "quality_report_id": last["data"]["report_id"],
            "message": "已交付成片，仅检查了指定的两处抽帧。",
            "artifacts": [sources[0]],
        }

    assess.input_capabilities = {"modalities": ["text", "image"], "max_images": 2}
    monkeypatch.setitem(kernel._KERNELS, "mock", assess)
    for _ in range(4):
        runtime.execute(claim(author.sessions, author.run_id), author.sessions)
        with author.sessions() as db:
            task = db.get(ProductionTask, key)
            status = task.status
            if status not in {"queued", "validating_job"}:
                break
    assert len(decisions) == 2, status
    for prompt, _ in decisions:
        assert prompt.system == kernel.OUTLINE_CHECK_SYSTEM
        assert prompt.view["outline"]["delivery"] == film
        assert {t["name"] for t in prompt.view["tools"]} == {"media.inspect", "quality.check"}
        assert "child_results" not in prompt.view
    observed, checked = [prompt.view["steps"][-1]["receipt"] for prompt, _ in decisions]
    assert observed["tool"] == "media.inspect" and observed["status"] == "succeeded"
    assert decisions[0][1] == ["text", "image_url"] * 2
    assert observed["data"]["coverage"]["frames_ms"] == [1000, 4000]
    assert checked["tool"] == "quality.check" and checked["status"] == "succeeded", checked
    assert checked["data"]["ready"], checked["data"]["technical"]
    assert decisions[1][1] == []
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "succeeded" and task.result["quality"]["ready"]
        assert task.result["quality"]["human_review"]["adopted"] is False
        result, = task.result["verified_outputs"]
        assert result["technical_validation"]["expected"]["duration_tolerance_ms"] == 125
        assert "finish_technical_checks" not in task.state
        visible, = db.get(ConversationMessage, author.message_id).context["outputs"]
        assert visible["job_id"] == str(render_id)
        assert visible["id"] == result["id"] == film["id"]
        assert len(list(db.scalars(select(GenerationJob)))) == 3
        assert sorted(db.scalars(select(CreditReservation.settled_units))) == [250, 500]
    assert account(studio) == (250, 0)


def test_checks_only_apply_to_completed_outlines_and_cannot_authorize_another_film():
    from app.modules.harness import outline, schemas

    delivery = {"kind": "generation", "id": str(uuid.uuid4()), "expected_blob_hash": "a" * 64}
    other = {**delivery, "id": str(uuid.uuid4())}
    spec = {"quality_requirements": {"criteria": [{"id": "visual"}]}}
    state = {"outline": {"tools": ["media.plan", CREATE, EXPORT], "index": 2}}

    def tool(name, **kwargs):
        return schemas.ToolAction(kind="tool", tool=name, arguments=kwargs)

    inspect = tool("media.inspect", reference=delivery)
    with pytest.raises(runtime.DecisionCorrection):
        outline.guard(state, inspect, spec=spec)
    state["outline"].update(index=3, delivery=delivery)
    with pytest.raises(runtime.DecisionCorrection):
        outline.guard(state, inspect)
    outline.guard(state, inspect, spec=spec)
    for action in (
        tool("media.inspect", reference=other),
        tool("media.inspect", reference={**delivery, "expected_blob_hash": "b" * 64}),
        tool("quality.check", report={"artifacts": [delivery, other]}),
        tool("quality.check", report={"artifacts": [{**delivery, "start_ms": 0, "end_ms": 1}]}),
        tool(EXPORT), tool("media.generate"), tool("media.plan"), tool("sandbox.run"),
    ):
        with pytest.raises(runtime.DecisionCorrection):
            outline.guard(state, action, spec=spec)


def test_human_adoption_cannot_be_replaced_by_an_outline(studio, monkeypatch):
    from app.modules.harness import plan_contracts
    from tests.test_agent_authoring import Author

    monkeypatch.setattr(plan_contracts, "initial_output", lambda _: {
        "expected_output": "artifact", "quality_requirements": {"require_human_review": True},
    })
    author = Author(studio, monkeypatch, content="导出候选，等待人工采用。")
    key = author.action(kind="outline", tools=["media.plan", CREATE, EXPORT])
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "queued" and task.state["decision_feedback"]
        assert "outline" not in task.state
        assert not db.scalar(select(GenerationJob.id))
        assert not db.scalar(select(CreditReservation.job_id))
