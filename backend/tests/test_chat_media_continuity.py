"""Real pinned media, actual chat projections and quotes, no external generation."""
# ruff: noqa: F811

import json
import uuid
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.adapters.contracts import Capabilities
from app.adapters.generation.mock import MockProvider
from app.models.conversation import ConversationMessage
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.models.material import GeneratedMaterialState
from app.models.storage import Blob
from app.modules.conversation.service import history_snapshot
from app.modules.generation import jobs
from app.modules.harness import chat_media, kernel, runtime, service
from tests.test_agent_authoring import Author
from tests.test_agent_media_plan import batch, load
from tests.test_agent_plan_quotes import approve
from tests.test_attachment_model_context import vision
from tests.test_harness_credit_retry import claim
from tests.test_harness_editing_tools import png, source
from tests.test_harness_storyboard_source import follow
from tests.test_media_workflow import studio  # noqa: F401


def message(ordinal, role, text, **kw):
    return {
        "id": str(uuid.uuid4()), "ordinal": ordinal, "role": role,
        "status": "completed", "content": text, **kw,
    }


def drawings(studio):
    _, sessions, ids = studio
    outputs = []
    history = {"messages": [], "history_truncated": False}
    for i, (color, size, name) in enumerate([
        ("red", (90, 160), "初稿竖版"), ("blue", (1600, 900), "第二版横图"),
    ], 1):
        pin = source(sessions, ids, png(color, size))
        with sessions.begin() as db:
            blob = db.get(Blob, pin["expected_blob_hash"])
            blob.width, blob.height = size
        item = {
            "type": "image", "id": pin["id"], "blob_hash": pin["expected_blob_hash"],
            "width": size[0], "height": size[1],
        }
        outputs.append(item)
        history["messages"].extend([
            message(i * 2 - 1, "user", name),
            message(i * 2, "assistant", "已完成", media_outputs=[item]),
        ])
    return history, outputs


def observe(author, monkeypatch, result, *, count=2):
    seen = {}

    def decide(config, packet, media):
        seen.update(packet=packet, media=media, prompt=kernel.prepare_cloud_prompt(packet, media))
        return result

    decide.input_capabilities = vision(count)
    monkeypatch.setitem(kernel._KERNELS, "mock", decide)
    ticket = claim(author.sessions, author.run_id)
    runtime.execute(ticket, author.sessions)
    with author.sessions() as db:
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert seen, (task.status, task.error)
    return seen


def enable_video(monkeypatch):
    monkeypatch.setattr(MockProvider, "capabilities", lambda self: Capabilities(
        modalities={"image", "video"}, features={"reference", "video_reference", "first_frame"},
        max_reference_images=4, max_reference_videos=2, max_video_seconds=10,
    ))


@pytest.mark.parametrize("trimmed", [False, True])
def test_landscape_drawing_to_video_reuses_original_once(studio, monkeypatch, trimmed):
    history, (first, second) = drawings(studio)
    author = Author(studio, monkeypatch, history=history, ordinal=6,
                    content="用横版那张先写一个视频方案")
    seen = observe(author, monkeypatch, {
        "kind": "finish", "intent": "draft", "message": "从横版第二稿开始，镜头缓慢推近。",
        "draft_images": [second["id"], str(uuid.uuid4())],
    })
    rows = seen["prompt"].view["chat_media"]
    assert [(r["ordinal"], r["width"], r["input"]["generation_id"]) for r in rows] == [
        (2, 90, first["id"]), (4, 1600, second["id"]),
    ]
    assert "无须重新上传" in seen["prompt"].system
    note, picture = seen["media"]
    assert json.loads(note["text"])["generation_id"] == second["id"]
    assert json.loads(note["text"])["decoded_size"] == {"width": 640, "height": 360}
    assert picture["image_url"]["url"].startswith("data:image/jpeg;base64,")
    with author.sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        assert run.status == "succeeded", run.error
        msg = db.get(ConversationMessage, author.message_id)
        draft, = history_snapshot([msg])["messages"]
        assert draft["draft_reply"] and draft["draft_images"] == [second["id"]]
        assert "base64" not in json.dumps([run.context, msg.context])
    if trimmed:
        history = {"messages": [], "history_truncated": True}
    history["messages"].extend([message(5, "user", "按第二版写方案"), draft])
    follow(author, history, "帮我生成视频吧，我看看效果")
    seen = observe(author, monkeypatch, {
        "kind": "tool", "tool": "capabilities.discover", "intent": "video",
        "arguments": {"names": ["media.models", "media.plan", "media.generate"]},
    })
    assert json.loads(seen["media"][0]["text"])["generation_id"] == second["id"]
    assert second["id"] in json.dumps(seen["prompt"].view["context"]["history"][-1])
    selected = seen["prompt"].view["chat_media"][-1]["input"]
    if trimmed:
        only, = seen["prompt"].view["chat_media"]
        assert only["source"] == "draft" and only["input"]["generation_id"] == second["id"]
    enable_video(monkeypatch)
    plan = batch("从横版画面缓缓推近")
    plan["items"][0]["references"] = [{**selected, "role": "first_frame"}]
    parent = author.action(kind="tool", tool="media.plan", arguments=plan, intent="video")
    with author.sessions.begin() as db:
        run = db.get(ProductionRun, author.run_id)
        task = db.get(ProductionTask, parent)
        assert run.status == "needs_plan_approval", (task.error, task.state.get("steps", [])[-1:])
        assert not db.scalar(select(GenerationJob.id).where(GenerationJob.request_type == "video"))
        approve(author, db, uuid.uuid4(), run.revision)
    dispatched = []
    monkeypatch.setattr(jobs, "dispatch", lambda db, job: dispatched.append(job.id))
    ticket = claim(author.sessions, author.run_id)
    runtime.execute(ticket, author.sessions)
    runtime.execute(ticket, author.sessions)
    with author.sessions() as db:
        video, = db.scalars(select(GenerationJob).where(GenerationJob.request_type == "video"))
        assert dispatched == [video.id]
        ref, = video.input_snapshot["reference_sources"]
        assert ref["generation_id"] == second["id"] and ref["role"] == "first_frame"


def test_selecting_an_existing_image_answers_the_old_question_once(studio, monkeypatch):
    from tests.test_chat_continuity import CONSENT
    from tests.test_conversations import message as request_message
    from tests.test_run_automation import put

    client, sessions, _ = studio
    history, (first, second) = drawings(studio)
    # Model a running task whose startup snapshot included a different source.
    # Sending an answer can introduce a file outside that old reference window.
    history["messages"] = history["messages"][:2]
    author = Author(studio, monkeypatch, history=history, content="就按这个方案做视频")
    question = author.action(kind="question", message="请补充原图。")
    with sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        url = f"/api/v1/projects/{run.project_id}/conversations/{run.conversation_id}/messages"
        assert [item["id"] for item in run.context["references"]] == [first["id"]]
    put(client, author, None)
    current = put(client, author, CONSENT)
    assert current["status"] == "needs_attention"
    payload = request_message(
        "我选这张图。", references=[{"generation_id": second["id"]}],
        production={
            "action": "respond", "run_id": str(author.run_id),
            "expected_revision": current["revision"],
            "expected_event_sequence": current["event_sequence"],
        },
    )
    for _ in range(2):
        response = client.post(url, json=payload)
        assert response.status_code == 200, response.text
        reply = response.json()["messages"][-1]
        assert reply["context"]["production"]["run_id"] == str(author.run_id)
    with sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        assert db.get(ProductionTask, question).status == "queued"
        assert run.context["current_attachments"][0]["id"] == second["id"]
        assert run.context["references"][0]["id"] == second["id"]
    load(author)
    assert second["id"] in {
        row["reference"]["id"] for row in author.packets[-1]["context"]["references"]
    }
    chosen = author.packets[-1]["chat_media"][-1]
    assert chosen["source"] == "current" and chosen["input"] == {"generation_id": second["id"]}
    enable_video(monkeypatch)
    plan = batch("从横版画面起笔")
    plan["items"][0]["references"] = [{**chosen["input"], "role": "first_frame"}]
    author.action(kind="tool", tool="media.plan", arguments=plan, intent="video")
    with sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        assert run.context["approved_media_count"] == 1
        assert len(run.context["plan_grants"]) == 1
        worker, = [t for t in service.tasks(db, run) if t.parent_id == question]
        assert worker.specification["arguments"]["references"][0]["generation_id"] == second["id"]
        assert {r["id"] for r in worker.specification["references"]} == {second["id"]}


def test_ambiguous_images_offer_only_real_scoped_choices(studio, monkeypatch):
    history, (first, second) = drawings(studio)
    author = Author(studio, monkeypatch, history=history, ordinal=6, content="用一张图生成视频")
    author.action(kind="question", message="哪一版？",
                  image_choices=[second["id"], str(uuid.uuid4()), first["id"], second["id"]])
    with author.sessions() as db:
        msg = db.get(ConversationMessage, author.message_id)
        question, = msg.context["production"]["questions"]
        assert question["image_choices"] == [second["id"], first["id"]]
        assert db.get(ProductionRun, author.run_id).status == "needs_attention"


@pytest.mark.parametrize("deleted_during_run", [True, False])
def test_deleted_history_is_optional(studio, monkeypatch, deleted_during_run):
    history, (first, second) = drawings(studio)

    def remove():
        with studio[1].begin() as db:
            db.add(GeneratedMaterialState(
                generation_id=uuid.UUID(second["id"]), deleted_at=service.now(),
            ))

    if not deleted_during_run:
        remove()
    author = Author(studio, monkeypatch, history=history, ordinal=6, content="第一版的尺寸是多少？")
    if deleted_during_run:
        remove()
    seen = observe(author, monkeypatch, {
        "kind": "finish", "intent": "answer", "message": "第一版尺寸为 90 × 160。",
    })
    assert [r["input"]["generation_id"] for r in seen["packet"]["chat_media"]] == [first["id"]]
    assert not seen["media"]


def test_text_model_and_explicit_selection_take_precedence(studio, monkeypatch):
    history, (first, second) = drawings(studio)
    history["current_attachments"] = [{
        "id": first["id"], "source_type": "generation", "blob_hash": first["blob_hash"],
        "kind": "image", "role": "first_frame", "title": "竖版",
    }]
    author = Author(studio, monkeypatch, history=history, ordinal=6, content="改用第一版")
    load(author)
    rows = author.packets[0]["chat_media"]
    assert [row["input"]["generation_id"] for row in rows] == [second["id"], first["id"]]
    assert rows[-1]["source"] == "current" and rows[-1]["input"]["role"] == "first_frame"
    assert "base64" not in json.dumps(author.packets)


@pytest.mark.parametrize("failure", ["hash", "offline"])
def test_optional_preview_failure_keeps_the_reference(studio, monkeypatch, failure):
    from minio.error import MinioException

    from app.storage import cas

    history, (_, second) = drawings(studio)
    author = Author(studio, monkeypatch, history=history, ordinal=6, content="横版的尺寸？")

    def missing(_blob):
        if failure == "offline":
            raise MinioException("unavailable")
        return png("yellow", (160, 90))

    monkeypatch.setattr(cas, "read_bytes", missing)
    seen = observe(author, monkeypatch, {
        "kind": "finish", "intent": "answer", "message": "1600 × 900。",
    })
    assert not seen["media"]
    assert seen["packet"]["chat_media"][-1]["input"]["generation_id"] == second["id"]
    with author.sessions() as db:
        assert db.get(ProductionRun, author.run_id).status == "succeeded"


def test_planning_inputs_only_supplement_pins_with_new_selected_images():
    def pin(kind="generation"):
        return {"kind": kind, "id": str(uuid.uuid4()), "required": True,
                "expected_blob_hash": "a" * 64}

    whole, new, stale, private, optional = pin(), pin(), pin(), pin("attachment"), pin()
    optional["required"] = False
    crop = {**whole, "region": {"x": 0, "y": 0, "width": 24, "height": 24}}
    pins = [whole, new, stale, private, optional]
    run = SimpleNamespace(conversation_id="chat", context={
        "conversation_request": {}, "references": pins,
        "current_attachments": [
            {"source_type": ref["kind"], "kind": "image", "id": ref["id"],
             "blob_hash": "b" * 64 if ref is stale else ref["expected_blob_hash"]}
            for ref in pins
        ],
    })
    task = SimpleNamespace(
        parent_id=None, kind="agent", key="coordinator",
        specification={"references": [crop], "contract": {"references": [crop]}},
    )
    assert chat_media.planning_inputs(run, task) == ([new, crop], True)
    task.specification["contract"]["references"] = [whole]
    assert chat_media.planning_inputs(run, task) == ([crop], False)
    task.specification["contract"]["references"] = [crop]
    task.parent_id = uuid.uuid4()
    assert chat_media.planning_inputs(run, task) == ([crop], False)


def test_unrelated_answer_does_not_carry_automatic_visual_input(studio, monkeypatch):
    history, _ = drawings(studio)
    history["messages"].extend([
        message(5, "user", "换个话题，什么是长镜头？"),
        message(6, "assistant", "一个连续拍摄的镜头。"),
    ])
    author = Author(studio, monkeypatch, history=history, ordinal=8, content="举个例子")
    seen = observe(author, monkeypatch, {"kind": "finish", "intent": "answer", "message": "例如…"})
    assert not seen["media"]
