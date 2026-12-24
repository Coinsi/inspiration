"""A whole chat project, with fresh workers and offline, inspectable provider requests."""

# ruff: noqa: F811

import uuid

from sqlalchemy import select

from app.adapters.generation.mock import MockProvider
from app.models.asset import Asset
from app.models.conversation import ConversationMessage
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.models.shot import Shot
from app.modules.harness import director, service
from tests import test_harness_assembly as edit
from tests.test_agent_authoring import Author
from tests.test_agent_canvas import execute_children
from tests.test_harness_outline import BOOK, MEDIA, SCRIPT, SHOTS, read
from tests.test_harness_runtime import command
from tests.test_media_workflow import studio  # noqa: F401

ASSET, IMAGES = director.ASSET, director.IMAGES
ORDER = [BOOK, SCRIPT, ASSET, ASSET, IMAGES, SHOTS, IMAGES, MEDIA, edit.CREATE, edit.EXPORT]


def inspect_requests(monkeypatch):
    caps = MockProvider.capabilities
    submit = MockProvider.submit
    requests = []

    def capabilities(self):
        return caps(self).model_copy(update={
            "features": {"first_frame", "reference"}, "max_reference_images": 4,
            "exclusive_frame_references": True, "param_schema": {"duration": {"enum": [2, 4]}},
        })

    def record(self, request):
        requests.append(request)
        return submit(self, request)

    monkeypatch.setattr(MockProvider, "capabilities", capabilities)
    monkeypatch.setattr(MockProvider, "submit", record)
    return requests


def root(author, expected):
    with author.sessions() as db:
        task = service.tasks(db, db.get(ProductionRun, author.run_id))[0]
        assert task.status == expected, (
            task.status, task.error, task.state.get("decision_feedback"),
            task.state.get("steps", [{}])[-1].get("receipt", {}).get("error"),
        )
        return task


def approve(author):
    with author.sessions() as db:
        revision = db.get(ProductionRun, author.run_id).revision
    request = uuid.uuid4()
    for _ in range(2):
        with author.sessions.begin() as db:
            command(
                db, author.ids, author.run_id, "approve_plan", budget_points=500,
                expected_revision=revision, request_key=request,
            )


def image_plan(author):
    state = root(author, "queued").state
    pins = director.targets(state["outline"])
    author.action(kind="tool", tool="media.models", arguments={"modality": "image"})
    author.action(kind="tool", tool=IMAGES, arguments={"items": [
        {"target": p, "generation": {"provider": "mock", "prompt": f"制作第 {n} 张设定图"}}
        for n, p in enumerate(pins)
    ]})
    estimate = root(author, "waiting_plan").state["pending_plan_estimate"]
    if pins[0]["kind"] == "shot":
        for quote, pin in zip(estimate["items"], pins, strict=True):
            assert quote["target"]["continuity"]["id"] == pin["id"]
            assert quote["media_inputs"][0]["kind"] == "image"
    return pins


def images(author):
    pins = image_plan(author)
    approve(author)
    execute_children(author, len(pins) * 2)
    root(author, "queued")


def start(studio, monkeypatch):
    author = Author(
        studio, monkeypatch,
        content="写归港小说和两场剧本，建人物与码头设定，画设定图，逐场拆镜，出关键帧、视频并剪辑导出。",
    )
    key = author.action(
        kind="outline", tools=ORDER, edit=edit.OPTIONS, all_scenes=True,
        goals=[{"proof": "project", "outcome": "保存故事和分镜"},
               {"proof": "video", "outcome": "导出完整短片"}],
    )
    root(author, "queued")
    _, chapter = author.save(
        BOOK, title="归港", opening_title="灯塔", opening_text="阿宁举灯。渡轮驶向旧码头。",
    )
    read(author, "chapter", chapter["id"])
    _, first, second = author.save(
        SCRIPT, source_chapter_id=chapter["id"], title="归港", scenes=[
            {"heading": "外景 灯塔 夜", "blocks": [{"block_type": "action", "text": "阿宁举灯。"}]},
            {"heading": "外景 旧码头 夜", "blocks": [
                {"block_type": "action", "text": "渡轮驶向旧码头。"},
            ]},
        ],
    )
    from app.modules.harness import kernel

    person, = author.save(ASSET, type="character", name="阿宁", description="蓝色风衣")
    visible = kernel.prepare_cloud_prompt(author.packets[-1]).view["outline"]
    assert visible["script"][1]["source"]["id"] == second["id"]
    assert "旧码头" in visible["script"][1]["excerpt"]
    place, = author.save(ASSET, type="location", name="旧码头", description="木板栈桥")
    return author, key, [person, place], [first, second]


def boards(author, scenes):
    shots = []
    for scene, (kind, name, evidence, seconds) in zip(scenes, [
        ("character", "阿宁", "阿宁举灯", 2), ("location", "旧码头", "渡轮驶向旧码头", 4),
    ], strict=True):
        read(author, "scene", scene["id"])
        shot, = author.save(SHOTS, scene_id=scene["id"], shots=[{
            "title": name, "description": evidence, "duration_sec": seconds,
            "subjects": [{"type": kind, "name": name, "evidence": evidence}],
        }])
        shots.append(shot)
    return shots


def video_quote(author):
    author.action(kind="tool", tool="media.models", arguments={"modality": "video"})
    author.action(kind="tool", tool=MEDIA, arguments={"summary": "按分镜生成", "items": [
        {"provider": "mock", "request_type": "video", "prompt": text,
         "provider_params": {"duration": seconds}}
        for text, seconds in (("举灯", 2), ("归港", 4))
    ]})
    return root(author, "waiting_plan").state["pending_plan_estimate"]


def test_director_keeps_designs_and_frames_across_workers(studio, monkeypatch):
    requests = inspect_requests(monkeypatch)
    author, key, assets, scenes = start(studio, monkeypatch)
    images(author)
    designs = root(author, "queued").state["outline"]["studio"]["designs"]
    assert list(sorted(designs)) == sorted(row["id"] for row in assets)
    shots = boards(author, scenes)
    images(author)
    frames = root(author, "queued").state["outline"]["studio"]["frames"]
    assert len(frames) == len(shots) == 2
    assert_bounded_reads(author)
    quote = video_quote(author)
    assert [item["continuity"]["subjects"] for item in quote["items"]] == [["阿宁"], ["旧码头"]]
    assert [item["media_inputs"][0]["role"] for item in quote["items"]] == ["first_frame"] * 2
    approve(author)
    execute_children(author, 4)
    assert len(requests) == 6
    with author.sessions() as db:
        pending = db.get(ProductionTask, key)
        assert pending.state["pending_action"]["tool"] == edit.CREATE
        jobs = db.scalars(select(GenerationJob)).all()
        assert len(jobs) == 6
        for asset, shot, detail in zip(assets, shots, ["蓝色风衣", "木板栈桥"], strict=True):
            assert not db.get(Asset, uuid.UUID(asset["id"])).representative_blob_hash
            assert not db.get(Shot, uuid.UUID(shot["id"])).selected_generation_id
            for medium, source in [
                ("image", designs[asset["id"]]), ("video", frames[shot["id"]]),
            ]:
                job, = [j for j in jobs if str(j.target_id) == shot["id"]
                        and j.input_snapshot["request_type"] == medium]
                snap = job.input_snapshot
                child = db.get(ProductionTask, uuid.UUID(snap["harness_origin"]["task_id"]))
                assert source["task_id"] in child.dependencies
                assert snap["reference_sources"][0]["generation_id"] == source["generation_id"]
                assert snap["shot_dependencies"][0]["asset_id"] == asset["id"]
                request, = [r for r in requests if r.prompt == snap["prompt"]]
                assert detail in request.prompt
                assert request.references[0].blob_hash == source["blob_hash"]
    author.action(kind="finish", message="保存前预览")
    with author.sessions() as db:
        view = db.get(ConversationMessage, author.message_id).context["production"]
        review, = view["reviews"]
        assert review["proposal"]["duration_ms"] == 6000
        decision = dict(task_ids=[key], review_id=review["review_id"],
                        expected_revision=view["revision"], request_key=uuid.uuid4())
    line, revision = edit.approve_cut(author, decision)
    from tests.test_generation_receipt_recovery import non_eager

    non_eager(studio, monkeypatch)
    render = edit.run_export(author, key, line, revision, steps=len(ORDER))
    author.action(kind="finish", message="成片已导出")
    with author.sessions() as db:
        assert db.get(ProductionRun, author.run_id).status == "succeeded"
        message = db.get(ConversationMessage, author.message_id)
        output, = message.context["outputs"]
        assert output["job_id"] == str(render)


def control(author, action, **fields):
    with author.sessions.begin() as db:
        return command(db, author.ids, author.run_id, action, **fields)


def test_pause_after_verified_batch_and_revise_stage(studio, monkeypatch):
    requests = inspect_requests(monkeypatch)
    author, key, _, scenes = start(studio, monkeypatch)
    control(author, "pause_after_stage", stage=5)
    images(author)
    with author.sessions() as db:
        from app.modules.harness import inspector
        from tests.test_harness_context import context

        run = db.get(ProductionRun, author.run_id)
        assert run.status == "paused"
        assert not service.claim(db, run.id)
        assert not run.context.get("stage_pause")
        state = db.get(ProductionTask, key).state
        assert state["pending_action"]["arguments"]["id"] == scenes[0]["id"]
        assert state["outline"]["index"] == 5
        snapshot = inspector.read(db, context(db, author.ids), run.id)
        assert snapshot["workflow"]["can_revise"]
        assert snapshot["workflow"]["scene"] == 1
        assert snapshot["workflow"]["scene_count"] == 2
        assert "studio" not in str(snapshot["workflow"])
    control(author, "revise_stage", stage=6, message="后续镜头使用蓝调")
    assert root(author, "queued").state["answer"] == "后续镜头使用蓝调"
    control(author, "resume")
    boards(author, scenes)
    assert author.packets[-1]["answer"] == "后续镜头使用蓝调"
    assert len(requests) == 2
    with author.sessions() as db:
        assert db.get(ProductionTask, key).state["outline"]["index"] == 6
        assert len(db.scalars(select(GenerationJob)).all()) == 2


def test_revised_unapproved_quote_cannot_be_approved_with_old_revision(studio, monkeypatch):
    import pytest

    from app.core.errors import Conflict

    requests = inspect_requests(monkeypatch)
    author, key, _, _ = start(studio, monkeypatch)
    pins = director.targets(root(author, "queued").state["outline"])
    author.action(kind="tool", tool=IMAGES, arguments={"items": [
        {"target": p, "generation": {"provider": "mock", "prompt": f"画面 {i}"}}
        for i, p in enumerate(pins)
    ]})
    root(author, "waiting_plan")
    with author.sessions() as db:
        before = db.get(ProductionRun, author.run_id).revision
    control(author, "revise_stage", stage=5, message="改成写实风格")
    with pytest.raises(Conflict):
        control(author, "approve_plan", expected_revision=before, budget_points=100)
    state = root(author, "queued").state
    assert state["outline"]["index"] == 4
    assert not state.get("pending_target") and not state.get("pending_plan")
    assert not requests
    with author.sessions() as db:
        assert not db.scalar(select(GenerationJob.id))


def test_long_story_parts_survive_pause_without_publishing_incomplete_text(studio, monkeypatch):
    from app.models.narrative import Chapter, Novel, Script
    from app.modules.harness import kernel

    author = Author(studio, monkeypatch, content="分段写一篇小说，保存并改编为两场剧本")
    key = author.action(kind="outline", tools=[BOOK, SCRIPT])
    args = {"title": "归港", "opening_title": "出发", "summary": "保存首章"}
    first = "　　天还没亮，他们就已经出发。\n" * 680
    second = "　　到家了。\n" * 900
    author.action(
        kind="tool", tool=BOOK, more=True, part=1, message="出发后返航。",
        arguments={**args, "opening_text": first},
    )
    with author.sessions() as db:
        root_row = db.get(ProductionTask, key)
        assert root_row.state["draft_parts"]["part"] == 1
        assert not db.scalar(select(Novel.id))
        message = db.get(ConversationMessage, author.message_id)
        assert first not in str(message.context)
        assert message.context["production"]["workflow"]["parts"] == 1
    control(author, "pause")
    control(author, "revise_stage", stage=1, message="后半段写到归家，不改前半段")
    control(author, "resume")
    author.action(
        kind="tool", tool=BOOK, part=2, arguments={**args, "opening_text": second},
    )
    packet = author.packets[-1]
    cloud = kernel.prepare_cloud_prompt(packet)
    assert len(cloud.view["outline"]["continuation"]["tail"]) <= 900
    assert first not in str(cloud.view)
    assert "后半段写到归家" in cloud.view["answer"]
    assert "next_part" in cloud.system
    state = root(author, "waiting_review").state
    assert not state.get("draft_parts")
    control(author, "approve_tool", task_ids=[key], review_id=state["review_id"])
    with author.sessions() as db:
        chapter, = db.scalars(select(Chapter))
        assert chapter.content == first + second
        ident = str(chapter.id)
    author.action(kind="finish", message="只执行已保存的自动分页读取")
    progress = root(author, "queued").state
    assert progress["pending_action"]["arguments"]["offset"] == 10_000
    assert not progress["outline"].get("read_ids")
    control(author, "pause")
    control(author, "revise_stage", stage=2, message="按完整章节的起点和终点拆成两场")
    assert root(author, "queued").state["pending_action"]["arguments"]["offset"] == 10_000
    control(author, "resume")
    read(author, "chapter", ident)
    base = {"title": "港口", "source_chapter_id": ident, "summary": "两场"}
    for part, line in enumerate(("推船", "靠岸"), start=1):
        author.action(kind="tool", tool=SCRIPT, part=part, more=part == 1, arguments={
            **base, "scenes": [
                {"heading": line, "blocks": [{"block_type": "action", "text": line}]},
            ],
        })
    cloud = kernel.prepare_cloud_prompt(author.packets[-1]).view
    source = [step["receipt"]["data"]["item"] for step in cloud["steps"]
              if step["receipt"]["tool"] == "project.read"]
    assert "".join(p["content"] for p in source) == first + second
    assert cloud["outline"]["passages"][-1]["next_offset"] is None
    state = root(author, "waiting_review").state
    with author.sessions() as db:
        assert not db.scalar(select(Script.id).where(Script.title == base["title"]))
    control(author, "approve_tool", task_ids=[key], review_id=state["review_id"])
    with author.sessions() as db:
        script, = db.scalars(select(Script).where(Script.title == base["title"]))
        assert [s.title for s in script.screenplay] == ["推船", "靠岸"]


def test_paged_image_plans_only_review_complete_batches_and_reject_swaps():
    import pytest

    from app.modules.harness import draft_parts, outline, schemas
    from app.modules.harness.runtime import DecisionCorrection

    pins = [
        {"kind": "shot", "id": str(uuid.uuid4()), "expected_updated_at": "2026-01-01T12:00:00Z"}
        for _ in range(24)
    ]
    state = {"outline": {
        "tools": [IMAGES, MEDIA], "index": 0, "shots": pins,
        "descriptions": [{"title": str(i), "description": "长镜头" * 100} for i in range(24)],
    }}

    def action(targets, part):
        return schemas.ToolAction(kind="tool", tool=IMAGES, part=part, arguments={"items": [
            {"target": pin, "generation": {"provider": "mock", "prompt": pin["id"]}}
            for pin in targets
        ]})

    assert len(outline.model_view(state)["image_targets"]) == draft_parts.PAGE
    assert draft_parts.collect(state, action(pins[:8], 1)) is None
    with pytest.raises(DecisionCorrection):
        draft_parts.collect(state, action(pins[:8], 1))
    with pytest.raises(DecisionCorrection):
        draft_parts.collect(state, action(pins[16:], 2))
    assert draft_parts.collect(state, action(pins[8:16], 2)) is None
    page = outline.model_view(state)
    assert page["page"] == {"start": 17, "end": 24, "total": 24}
    assert page["image_targets"] == pins[16:]
    result = draft_parts.collect(state, action(pins[16:], 3))
    outline.guard(state, result)
    assert [row["target"] for row in result.arguments["items"]] == pins
    assert "draft_parts" not in state


def test_approved_still_and_design_require_the_original_sources(studio, monkeypatch):
    from types import SimpleNamespace

    import pytest

    from app.core.errors import Conflict
    from app.models.narrative import Scene
    from app.modules.harness import story_inputs
    from tests.test_harness_context import context

    requests = inspect_requests(monkeypatch)
    author, _, assets, scenes = start(studio, monkeypatch)
    images(author)
    boards(author, scenes)
    images(author)
    state = root(author, "queued").state["outline"]
    video_quote(author)

    with author.sessions() as db:
        ctx = context(db, author.ids)
        target = state["shots"][0]

        def recipe(studio):
            request = SimpleNamespace(request_type="video")
            story_inputs.attach(db, ctx, [request], [target], studio)
            return request._continuity

        studio_state = state["studio"]
        assert recipe(studio_state)["pictures"][0]["frame"]
        damaged = {**studio_state, "boards": [
            {**studio_state["boards"][0], "asset_ids": [assets[1]["id"]]},
        ]}
        with pytest.raises(Conflict) as unbound:
            recipe(damaged)
        assert unbound.value.message.key == "harness.unboundCast"
        with db.begin_nested() as savepoint:
            db.get(Scene, uuid.UUID(scenes[0]["id"])).title = "换了一场戏"
            db.flush()
            with pytest.raises(Conflict):
                recipe(studio_state)
            # Even without the scene index, the verified frame cannot be reused
            # against a different script revision.
            with pytest.raises(Conflict):
                recipe({k: v for k, v in studio_state.items() if k != "scenes"})
            savepoint.rollback()
        assert recipe(studio_state)["pictures"][0]["frame"]

    with author.sessions.begin() as db:
        db.get(Asset, uuid.UUID(assets[0]["id"])).summary = "换成红色风衣"
    with pytest.raises(Conflict) as changed:
        approve(author)
    assert changed.value.message.key == "harness.storyChanged"
    assert len(requests) == 4
    with author.sessions() as db:
        assert db.get(ProductionRun, author.run_id).status == "needs_plan_approval"
        assert len(db.scalars(select(GenerationJob)).all()) == 4


def test_verified_frame_takes_priority_on_single_image_models():
    from types import SimpleNamespace

    import pytest

    from app.adapters.contracts import Capabilities, ReferenceImage
    from app.core.errors import CapabilityUnsupported
    from app.modules.generation import shot_references

    frame = {
        "generation_id": str(uuid.uuid4()), "blob_hash": "a" * 64, "name": "船上",
        "mime": "image/png", "width": 640, "height": 360, "size_bytes": 125,
    }
    still = {**frame, "frame": True}
    portrait = {**frame, "generation_id": str(uuid.uuid4()), "blob_hash": "b" * 64}
    request = SimpleNamespace(_continuity={
        "pictures": [still, portrait], "subjects": [], "working": {"frames": {"s": {}}},
    })
    gen = SimpleNamespace(prompt_override="渡口")
    caps = Capabilities(features={"first_frame", "reference"}, max_reference_images=1)
    refs = []
    shot_references.apply(request, gen, caps, refs)
    assert [(r.role, r.blob_hash) for r in refs] == [("first_frame", still["blob_hash"])]
    with pytest.raises(CapabilityUnsupported) as mismatch:
        shot_references.apply(request, gen, caps, [ReferenceImage(
            role="first_frame", blob_hash=portrait["blob_hash"],
        )])
    assert mismatch.value.message.key == "harness.frameMismatch"


def test_local_chat_guidance_revises_pending_review_without_replacing_project(studio, monkeypatch):
    from app.modules.harness import guidance
    from tests.test_harness_guidance import decision, received

    author = Author(studio, monkeypatch, content="小说再改编剧本")
    key = author.action(kind="outline", tools=[BOOK, SCRIPT])
    _, chapter = author.save(BOOK, title="灯塔", opening_title="港口", opening_text="一艘小船。")
    read(author, "chapter", chapter["id"])
    original = author.propose(SCRIPT, title="归港", source_chapter_id=chapter["id"], scenes=[{
        "heading": "港口", "blocks": [{"block_type": "action", "text": "小船进港。"}],
    }])
    note = "场景改到傍晚，保留人物"
    with author.sessions.begin() as db:
        _, ticket, gid = received(db, author.ids, author.run_id, text=note)
    with author.sessions.begin() as db:
        assert guidance.resolve(db, ticket, decision(gid, text=note, task_ids=[key]))
    task = root(author, "queued")
    assert task.id == key
    assert task.state["answer"] == note
    assert task.state["outline"]["sources"][0]["id"] == chapter["id"]
    assert not task.state.get("review_id")
    with author.sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        assert not run.context.get("guidance_pending")
        assert run.context["facts"][-1]["text"] == note
        assert str(run.context["facts"][-1]["evidence"]["guidance_id"]) == str(gid)
        assert run.context["automation_revoked"]
    import pytest

    from app.core.errors import Conflict

    with pytest.raises(Conflict):
        control(author, "approve_tool", **original)


def test_separate_windows_keep_all_receipts_and_pause_only_at_stage_end(studio, monkeypatch):
    from app.models.generation import Generation

    requests = inspect_requests(monkeypatch)
    monkeypatch.setattr(director, "BATCH_SIZE", 1)
    author, key, _, scenes = start(studio, monkeypatch)
    images(author)
    assert root(author, "queued").state["outline"]["window"]["start"] == 2
    images(author)
    shots = boards(author, scenes)
    control(author, "pause_after_stage", stage=7)
    images(author)
    with author.sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        assert run.status != "paused" and run.context["stage_pause"]["stage"] == 7
    images(author)
    with author.sessions() as db:
        assert db.get(ProductionRun, author.run_id).status == "paused"
    control(author, "resume")
    assert len(root(author, "queued").state["outline"]["studio"]["frames"]) == 2
    for index, shot in enumerate(shots):
        # The same camera direction is legitimate for two different shots.
        author.action(kind="tool", tool="media.models", arguments={"modality": "video"})
        author.action(kind="tool", tool=MEDIA, arguments={"summary": "平移", "items": [
            {"provider": "mock", "request_type": "video", "prompt": "缓缓向右平移",
             "provider_params": {"duration": 2}},
        ]})
        state = root(author, "waiting_plan").state
        assert state["outline"]["index"] == 7
        assert state["outline"]["window"]["start"] == index + 1
        assert state["pending_plan_estimate"]["items"][0]["continuity"]["id"] == shot["id"]
        approve(author)
        execute_children(author, 2)
        if index == 0:
            control(author, "pause")
            assert len(root(author, "queued").state["outline"]["studio"]["clips"]) == 1
            control(author, "resume")
    with author.sessions() as db:
        row = db.get(ProductionTask, key)
        assert row.state["outline"]["index"] == 8
        action = row.state["pending_action"]
        assert action["tool"] == edit.CREATE
        expected = [shot["id"] for shot in shots]
        assert [str(db.get(Generation, uuid.UUID(item["generation_id"])).target_id)
                for item in action["arguments"]["clips"]] == expected
        assert len(db.scalars(select(GenerationJob)).all()) == len(requests) == 6
    author.action(kind="finish", message="核对剪辑")
    assert root(author, "waiting_review").state["review"]["tool"] == edit.CREATE


def test_selected_chapter_then_existing_script_continue_into_film(studio, monkeypatch):
    from app.models.narrative import Chapter, Script
    from tests.test_harness_storyboard_source import follow

    inspect_requests(monkeypatch)
    author = Author(studio, monkeypatch, content="保存短篇小说归港。")
    _, chapter = author.save(
        BOOK, title="归港", opening_title="灯塔", opening_text="阿宁举灯。渡轮驶向旧码头。",
    )
    author.action(kind="finish", message="保存了归港。")
    follow(author, {"messages": [], "project_files": [chapter]}, "把这章改编成剧本，提取人物。")
    author.action(kind="tool", tool="capabilities.discover", arguments={"names": ["project.read"]})
    author.action(kind="tool", tool="project.read", arguments={
        field: chapter[field] for field in ("kind", "id", "expected_updated_at")
    })
    author.action(kind="outline", tools=[SCRIPT, ASSET], manuscript="selected")
    read(author, "chapter", chapter["id"])
    script, first, second = author.save(
        SCRIPT, title="归港", source_chapter_id=chapter["id"], scenes=[
            {"heading": "灯塔", "blocks": [{"block_type": "action", "text": "阿宁举灯。"}]},
            {"heading": "码头", "blocks": [{"block_type": "action", "text": "渡轮驶向旧码头。"}]},
        ],
    )
    author.save(ASSET, type="character", name="阿宁", description="蓝色风衣")
    author.action(kind="finish", message="已保存剧本与人物。")
    with author.sessions() as db:
        source = db.get(Script, uuid.UUID(script["id"]))
        script_pin = {
            "kind": "script", "id": str(source.id),
            "name": source.title, "expected_updated_at": source.updated_at.isoformat(),
        }
    follow(
        author, {"messages": [], "project_files": [script_pin]}, "按剧本逐场拆分镜，生成成片。",
    )
    author.action(
        kind="outline", tools=[SHOTS, MEDIA, edit.CREATE, edit.EXPORT],
        manuscript="selected", all_scenes=True,
    )
    state = root(author, "queued").state
    assert state["outline"]["progress"] == {"scene": 1, "scene_count": 2}
    assert "阿宁" in state["outline"]["studio"]["script_notes"][0]["excerpt"]
    boards(author, [first, second])
    quote = video_quote(author)
    assert len(quote["items"]) == 2
    with author.sessions() as db:
        assert len(db.scalars(select(Chapter.id)).all()) == 1
        assert db.get(Script, uuid.UUID(script["id"])).source_chapter_id == uuid.UUID(chapter["id"])
        assert not db.scalar(select(GenerationJob.id))


def test_selected_manuscript_cannot_read_other_versions_or_change_stage(studio, monkeypatch):
    import pytest

    from app.core.errors import Conflict
    from app.modules.harness import manuscript, plan_contracts
    from app.modules.harness.runtime import DecisionCorrection
    from tests.test_harness_context import context

    author = Author(studio, monkeypatch)
    _, chapter = author.save(BOOK, title="归港", opening_title="夜", opening_text="阿宁举灯。")
    with author.sessions() as db:
        ctx = context(db, author.ids)
        run = db.get(ProductionRun, author.run_id)
        outline = {"tools": [SCRIPT, SHOTS], "index": 0}
        with pytest.raises(DecisionCorrection):
            manuscript.bind(db, ctx, plan_contracts.tool_context(run), outline)
        run.context = {**run.context, "project_files": [
            {**chapter, "expected_updated_at": "2000-01-01T00:00:00+00:00"}
        ]}
        with pytest.raises(Conflict):
            manuscript.bind(db, ctx, plan_contracts.tool_context(run), outline)
        with pytest.raises(DecisionCorrection):
            manuscript.bind(db, ctx, plan_contracts.tool_context(run), {
                "tools": [SHOTS, MEDIA], "index": 0,
            })


def test_story_inputs_queries_do_not_scale_with_shot_count(studio, monkeypatch):
    from types import SimpleNamespace

    from app.modules.harness import story_inputs
    from tests.test_harness_context import context
    from tests.test_harness_storyboard_source import previous
    from tests.test_screenplay_performance import measured

    author, shots, _ = previous(studio, monkeypatch, count=40)
    counts = []
    for size in (1, 40):
        with author.sessions() as db:
            ctx = context(db, author.ids)
            requests = [SimpleNamespace(request_type="video") for _ in range(size)]
            with measured(db) as statements:
                story_inputs.attach(db, ctx, requests, shots[:size])
            assert [row._continuity["shot_id"] for row in requests] == [
                p["id"] for p in shots[:size]
            ]
            counts.append(sum(statements.values()))
    assert counts == [2, 2]  # batch of visible shots + their bound subjects


def assert_bounded_reads(author):
    from types import SimpleNamespace

    from app.modules.harness import story_inputs
    from tests.test_harness_context import context
    from tests.test_screenplay_performance import measured

    outline = root(author, "queued").state["outline"]
    counts = []
    for size in (1, 2):
        with author.sessions() as db:
            ctx = context(db, author.ids)
            requests = [SimpleNamespace(request_type="video") for _ in range(size)]
            with measured(db) as statements:
                story_inputs.attach(db, ctx, requests, outline["shots"][:size], outline["studio"])
            assert all(len(row._continuity["pictures"]) == 2 for row in requests)
            counts.append(sum(statements.values()))
    assert counts[0] == counts[1] <= 8
