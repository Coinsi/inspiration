"""Saved project locators survive review retries and the bounded model window."""

# ruff: noqa: F811
import json
import uuid

import pytest
from sqlalchemy import func, select

from app.core.errors import NotFound
from app.models.harness import ProductionEvent, ProductionRun, ProductionTask
from app.modules.harness import checkpoint, runtime, service
from tests.test_agent_authoring import Author
from tests.test_harness_context import context
from tests.test_harness_runtime import plan, registered_fixture_kernel, seeded  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_screenplay_performance import measured


def test_approved_story_survives_overflow_and_repeated_controls(studio, monkeypatch):
    author = Author(studio, monkeypatch)
    resources = author.save(
        "story.create_script", title="潮汐", scenes=[{
            "heading": "码头", "blocks": [{"block_type": "action", "text": "浪涌。"}],
        }],
    )
    for batch in range(4):
        resources.extend(author.save(
            "story.append_shots", scene_id=resources[1]["id"],
            shots=[
                {"title": f"远景 {batch}-{n}", "description": f"第{batch}批第{n}镜。"}
                for n in range(40)
            ],
        ))
    assert len(resources) == 162
    author.action(
        kind="tool", tool="capabilities.discover", arguments={"names": ["production.read_result"]},
    )
    key = author.action(kind="tool", tool="production.read_result", arguments={"offset": 0})
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.state["saved_resources"] == resources[-64:]
        assert len(task.state["saved_pages"]) == 2
        assert db.scalar(select(func.count()).select_from(ProductionEvent).where(
            ProductionEvent.run_id == author.run_id,
            ProductionEvent.kind == "task.saved_page",
        )) == 2
        first = task.result["data"]
        assert first["total_saved"] == 162 and first["next_saved_offset"] == 12
        assert [r["id"] for r in first["saved_resources"]] == [r["id"] for r in resources[:12]]
        assert not first["validated_receipts"]
    key = author.action(kind="finish", message="已保存。")
    assert author.packets[-1]["total_saved"] == len(resources)
    assert author.packets[-1]["saved_resources"] == resources[-24:]
    with author.sessions() as db:
        task = db.get(ProductionTask, key)
        assert task.status == "succeeded" and not task.result["verified_outputs"]
        assert task.result["total_saved"] == 162
        assert task.result["saved_resources"][-1]["id"] == resources[-1]["id"]


def test_only_current_graph_edges_can_page_saves_across_two_archived_batches(studio):
    from app.modules.harness import saved_resources

    sessions, ids, rid = seeded(
        studio, plan(("source", {}), ("other", {}), ("next", {"dependencies": ["source"]})),
    )
    wanted = [{"kind": "shot", "id": str(uuid.uuid4()), "name": "画" * 210} for _ in range(180)]
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        rows = {t.key: t for t in service.tasks(db, run)}
        source, other = rows["source"], rows["other"]
        for item in (source, other):
            item.status = "succeeded"
            item.state = saved_resources.record(db, run, item.id, item.state, wanted)
            item.result = {
                **saved_resources.handoff(item.state), "message": "已保存" * 2500,
            }
        source_id, other_id = source.id, other.id
        ticket = service.claim(db, rid)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        caller = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        execution = runtime.tool_context(run, ticket, caller)
        packet = runtime.prepare(db, ticket)["packet"]
        summary = packet["dependencies"][0]["result"]
        assert summary["total_saved"] == 180 and summary["more"] == "production.read_result"
        assert summary["saved_resources"][-1]["id"] == wanted[-1]["id"]
        twice = checkpoint.compact_result(summary, max_bytes=1200)
        assert twice["total_saved"] == 180
        assert twice["saved_resources"][-1]["id"] == wanted[-1]["id"]
        assert len(json.dumps(twice, ensure_ascii=False).encode()) <= 1200
        ctx = context(db, ids)

        def page(offset, ident=source_id):
            return checkpoint.read_result(
                db, ctx, execution, checkpoint.ReadResult(task_id=ident, offset=offset)
            )

        for start in (0, 60, 112, 120, 145, 177, 180, 9999):
            with measured(db) as sql:
                data = page(start)
            assert sql["SELECT"] == (2 if start < 116 else 1)
            assert [x["id"] for x in data["saved_resources"]] == [
                x["id"] for x in wanted[start:start + 12]
            ]
            assert data["next_saved_offset"] == (start + 12 if start + 12 < 180 else None)
        with pytest.raises(NotFound):
            page(0, other_id)
        source = db.get(ProductionTask, source_id)
        other = db.get(ProductionTask, other_id)
        source.state = {**source.state, "saved_pages": other.state["saved_pages"]}
        db.flush()
        with pytest.raises(NotFound):
            page(0)
        source.status = "superseded"
        db.flush()
        with pytest.raises(NotFound):
            page(150)


def test_pre_update_tail_can_be_paged_without_inventing_prior_saves(studio):
    from app.modules.harness import saved_resources

    sessions, _, rid = seeded(studio)
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        task = service.tasks(db, run)[0]
        rows = [
            {"id": str(uuid.uuid4()), "kind": "chapter", "text": "正文绝不能进入定位页"}
            for _ in range(65)
        ]
        old = {"saved_resources": rows[:64], "checkpoint": 3}
        legacy = saved_resources.read_page(db, rid, task.id, old, 63)
        assert legacy["total_saved"] == 64 and "text" not in legacy["saved_resources"][0]
        state = saved_resources.record(db, run, task.id, old, rows[64:])
        assert state["checkpoint"] == 3 and len(state["saved_pages"]) == 1
        db.flush()
        page = saved_resources.read_page(db, rid, task.id, state, 0)
        assert page["total_saved"] == 65 and page["saved_resources"][0]["id"] == rows[0]["id"]
        assert "正文" not in json.dumps(page, ensure_ascii=False)
        assert "正文" not in json.dumps(saved_resources.handoff(state), ensure_ascii=False)


def test_handoff_drops_annotation_text_and_preserves_version():
    from app.modules.harness import saved_resources

    row = {"kind": "annotation", "id": str(uuid.uuid4()), "name": "私密批注", "revision": 4}
    handoff = saved_resources.handoff({"saved_resources": [row]})
    assert handoff["saved_resources"] == [
        {"id": row["id"], "kind": "annotation", "revision": 4},
    ]
