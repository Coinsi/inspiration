"""Review, retry, reject and export the same revision through the production loop."""
# ruff: noqa: F811
import uuid

import pytest
from pydantic import ValidationError
from sqlalchemy import select

from app.core.errors import CapabilityUnsupported, Conflict, Forbidden, NotFound
from app.models.conversation import ConversationMessage
from app.models.harness import ProductionRun, ProductionTask
from app.models.timeline import TimelineRevision
from app.models.work import WorkTimeline
from app.modules.harness import authoring, timeline_tools
from app.modules.harness.timeline_changes import TOOL, TimelineUpdate
from app.modules.timeline import editing, schemas
from app.modules.tools.contracts import ToolContext
from tests.test_agent_authoring import Author
from tests.test_agent_timeline_exports import export_jobs, line
from tests.test_harness_context import context
from tests.test_harness_editing_tools import work
from tests.test_harness_runtime import command
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_production_scaling import queries


def document(db, ids, args):
    return editing.document(db, uuid.UUID(ids["project"]), uuid.UUID(args["timeline_id"]))


def operation(before, track, index=0, **values):
    return {"track": track, "action": "update", "id": before[track][index]["id"], **values}


def review_in_chat(db, author):
    production = db.get(ConversationMessage, author.message_id).context["production"]
    (review,) = production["reviews"]
    return review["proposal"]


def test_chat_multitrack_patch_replayed_once_and_matches_history(studio, monkeypatch):
    _, sessions, ids = studio
    args, sources = line(studio)
    author = Author(studio, monkeypatch)
    tid = uuid.UUID(args["timeline_id"])
    wid = uuid.UUID(str(work(studio)))
    with sessions.begin() as db:
        db.get(ProductionRun, author.run_id).work_id = wid
        db.add(WorkTimeline(work_id=wid, timeline_id=tid))
        before = document(db, ids, args)
    author.action(kind="tool", tool="capabilities.discover", arguments={"names": [
        timeline_tools.READ,
    ]})
    task_id = author.action(
        kind="tool", tool=timeline_tools.READ, arguments={**args, "offset": 1, "limit": 1}
    )
    with sessions() as db:
        task = db.get(ProductionTask, task_id)
        receipt = task.state["steps"][-1]["receipt"]
        item = receipt["data"]["items"][0]
        assert item["position"] == 2 and item["id"] == before["items"][1]["id"]
    edits = [
        operation(before, "items", 1, position=1, duration_ms=700,
                  transition={"type": "dissolve", "duration_ms": 100}),
        operation(before, "visuals", layer=2, x=0.1, opacity=0.8, fit="cover"),
        operation(before, "audio", gain_db=-6, fade_in_ms=100, fade_out_ms=300),
        operation(before, "subtitles", text="船回来了。", end_ms=850),
        {"track": "subtitles", "action": "add", "text": "归港", "start_ms": 850, "end_ms": 1100},
    ]
    review = author.propose(TOOL, **args, edits=edits)
    with sessions() as db:
        assert document(db, ids, args) == before
        assert not db.scalar(export_jobs())
        proposal = review_in_chat(db, author)
        assert proposal["parent"] == {
            "kind": "timeline", "name": "海边", "id": str(tid), "revision": before["revision"],
        }
        assert proposal["duration_before_ms"] == 1000 and proposal["duration_after_ms"] == 1100
        assert proposal["linked_count"] == 1 and len(proposal["linked_names"]) == 1
        assert proposal["media"] == [
            {"generation_id": src["id"], "media_type": kind,
             "blob_hash": src["expected_blob_hash"]}
            for src, kind in zip(sources, ["image", "image", "audio"], strict=True)
        ]
        changes = proposal["changes"]
        assert len(changes) == 5 and changes[0]["before"]["position"] == 2
        assert changes[0]["after"]["position"] == 1 and changes[-1]["before"] is None
        assert changes[-1]["after"]["text"] == "归港"
    for _ in range(2):
        with sessions.begin() as db:
            command(db, ids, author.run_id, "approve_tool", **review)
    with sessions() as db:
        after = document(db, ids, args)
        assert after["revision"] == before["revision"] + 1
        assert after["items"][0]["id"] == item["id"]
        assert after["items"][0]["duration_ms"] == 700
        assert after["visuals"][0]["track"] == 2 and after["visuals"][0]["x"] == 0.1
        assert after["audio"][0]["gain_db"] == -6 and after["audio"][0]["fade_out_ms"] == 300
        assert after["subtitles"][0]["text"] == "船回来了。"
        assert after["subtitles"][1]["id"] == changes[-1]["id"]
        assert db.get(WorkTimeline, (wid, tid)).document_revision
        (history,) = db.scalars(select(TimelineRevision).where(
            TimelineRevision.timeline_id == tid, TimelineRevision.revision > before["revision"]
        )).all()
        assert history.snapshot == after
        assert not db.scalar(export_jobs())
        receipt = db.get(ProductionTask, task_id).state["review_decision"]["applied"]
        (saved,) = receipt["resources"]
        assert saved == {**proposal["parent"], "revision": after["revision"]}
        target = timeline_tools.ExportTimeline(timeline_id=tid, revision=after["revision"])
        approved = timeline_tools.preflight(db, context(db, ids), ToolContext(work_id=wid), target)
        assert approved["duration_ms"] == 1100


@pytest.mark.parametrize("case", ["reject", "stale", "linked", "hidden"])
def test_declined_or_changed_proposal_does_not_apply(studio, monkeypatch, case):
    _, sessions, ids = studio
    args, (_, overlay, _) = line(studio)
    tid = uuid.UUID(args["timeline_id"])
    author = Author(studio, monkeypatch)
    with sessions() as db:
        before = expected = document(db, ids, args)
    review = author.propose(
        TOOL, **args, edits=[operation(before, "audio", action="remove")]
    )
    with sessions() as db:
        (change,) = review_in_chat(db, author)["changes"]
        assert change["before"]["generation_id"] and change["after"] is None
    if case == "reject":
        with sessions.begin() as db:
            command(db, ids, author.run_id, "reject_tool", **review)
    else:
        with sessions.begin() as db:
            if case == "stale":
                data = schemas.TimelineDocumentIn.model_validate(before)
                data.items[0].note = "另一位用户刚保存的版本"
                expected = editing.save_document(db, context(db, ids), tid, data)
            elif case == "linked":
                db.add(WorkTimeline(work_id=uuid.UUID(str(work(studio))), timeline_id=tid))
            else:
                from datetime import UTC, datetime

                from app.models.material import GeneratedMaterialState

                db.add(GeneratedMaterialState(
                    generation_id=uuid.UUID(overlay["id"]), deleted_at=datetime.now(UTC)
                ))
        with pytest.raises((Conflict, NotFound)), sessions.begin() as db:
            command(db, ids, author.run_id, "approve_tool", **review)
    with sessions() as db:
        assert document(db, ids, args) == expected
        assert not db.scalar(export_jobs())


def test_96_shots_preview_and_locked_add_remove_are_bounded(studio):
    _, sessions, ids = studio
    args, (pic, overlay, music) = line(studio, repeated=96)
    with sessions.begin() as db:
        ctx = context(db, ids)
        scope = ToolContext(input_context={"conversation_id": str(uuid.uuid4())})
        before = document(db, ids, args)
        edits = [
            operation(before, "subtitles", action="remove"),
            operation(before, "audio", action="remove"),
            operation(before, "visuals", action="remove"),
            operation(before, "items", 0, action="remove"),
            {"track": "items", "action": "add", "generation_id": pic["id"],
             "position": 5, "duration_ms": 600},
            {"track": "audio", "action": "add", "generation_id": music["id"],
             "duration_ms": 500, "start_ms": 300, "kind": "effect"},
            {"track": "visuals", "action": "add", "generation_id": overlay["id"],
             "start_ms": 100, "duration_ms": 550, "layer": 3},
            *[operation(before, "items", i, note=f"第{i}镜") for i in range(8, 25)],
        ]
        change = TimelineUpdate(**args, edits=edits, summary="修改剪辑")
        with queries(db) as first:
            proposal = authoring.propose(db, ctx, scope, change)
        assert len(proposal["changes"]) == 24
        assert len(proposal["media"]) == 3
        scope.input_context["approval_key"] = str(uuid.uuid4())
        with queries(db) as second:
            authoring.approve(db, ctx, scope, change, proposal)
        print("96 shots 24 edits preview / save SELECTs", len(first), len(second))
        assert len(first) <= 22 and len(second) <= 25
        saved = document(db, ids, args)
        assert len(saved["items"]) == 96 and saved["subtitles"] == []
        assert saved["items"][4]["id"] == proposal["changes"][4]["id"]
        assert saved["audio"][0]["kind"] == "effect" and saved["visuals"][0]["track"] == 3


def test_only_existing_authorized_items_and_valid_edits(studio):
    _, sessions, ids = studio
    args, (_, _, music) = line(studio)
    wid = uuid.UUID(str(work(studio)))
    with sessions() as db:
        ctx = context(db, ids)
        before = document(db, ids, args)
        change = operation(before, "audio", gain_db=-3)

        def proposed(*edits):
            return TimelineUpdate(**args, summary="改一处", edits=list(edits))

        for edit in [
            {**change, "action": "add"},
            {**change, "action": "remove"},
            {**change, "id": None},
            operation(before, "audio"),
            operation(before, "visuals", layer=4),
            {"track": "subtitles", "action": "add", "text": "不完整"},
            {"track": "audio", "action": "add", "duration_ms": 200},
            operation(before, "items", generation_id=music["id"], shot_id=str(uuid.uuid4())),
        ]:
            with pytest.raises(ValidationError):
                proposed(edit)
        for edits in [
            [change, change],
            [operation(before, "audio", duration_ms=5000)],
            [operation(before, "items", generation_id=music["id"])],
            [operation(before, "items", position=3)],
            [operation(before, "items", in_point_ms=100)],
            [operation(before, "subtitles", text="归港")],
            [operation(before, "subtitles", end_ms=1001)],
            [operation(before, "visuals", x=0.99)],
            [{**change, "id": str(uuid.uuid4())}],
        ]:
            with pytest.raises((Conflict, CapabilityUnsupported)):
                proposed(*edits).preview(db, ctx, ToolContext(), lock=False)
        for restricted in (
            ToolContext(work_id=wid), ToolContext(input_context={"narrowed_scope": True})
        ):
            with pytest.raises(Forbidden):
                proposed(change).preview(db, ctx, restricted, lock=False)
        assert document(db, ids, args) == before


def test_shot_fallback_is_shown_and_cannot_switch_after_preview(studio, monkeypatch):
    from app.models.shot import Shot
    from app.models.timeline import TimelineItem

    _, sessions, ids = studio
    args, (pic, other, _) = line(studio)
    shot_id = uuid.UUID(ids["shot"])
    with sessions.begin() as db:
        before = document(db, ids, args)
        first = db.get(TimelineItem, uuid.UUID(before["items"][0]["id"]))
        first.shot_id, first.generation_id = shot_id, None
        db.get(Shot, shot_id).selected_generation_id = uuid.UUID(pic["id"])
    author = Author(studio, monkeypatch)
    review = author.propose(
        TOOL, **args, edits=[operation(before, "subtitles", text="入港")]
    )
    with sessions.begin() as db:
        proposal = review_in_chat(db, author)
        assert proposal["media"] == [{
            "generation_id": pic["id"], "blob_hash": pic["expected_blob_hash"],
            "media_type": "image",
        }]
        assert proposal["auto_pinned"] == [{
            "id": before["items"][0]["id"], "position": 1, "generation_id": pic["id"],
        }]
        db.get(Shot, shot_id).selected_generation_id = uuid.UUID(other["id"])
    with pytest.raises(Conflict), sessions.begin() as db:
        command(db, ids, author.run_id, "approve_tool", **review)
    with sessions() as db:
        actual = document(db, ids, args)
        assert actual["items"][0]["generation_id"] is None
        assert actual["subtitles"] == before["subtitles"]
