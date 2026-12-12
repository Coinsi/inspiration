"""The same scoped, paged file API feeds the project rail and the agent."""

# ruff: noqa: F811
import uuid
from typing import get_args

import pytest
from sqlalchemy import event, select

from app.core.errors import Conflict, NotFound
from app.models.narrative import Chapter, Novel, Scene, Script
from app.modules.harness import project_tools as tools
from app.modules.tools.contracts import ToolContext
from tests.test_harness_context import context
from tests.test_media_workflow import studio  # noqa: F401


def test_read_models_have_bounded_queries_and_match_file_api(studio):
    client, sessions, ids = studio
    assert set(get_args(tools.Kind)) == tools.RESOURCES.keys()
    root = f"/api/v1/projects/{ids['project']}/production/resources"
    with sessions() as db:
        ctx = context(db, ids)
        db.add_all(
            Script(project_id=ctx.project.id, code=f"P-{i:04d}", title=f"场记 {i}")
            for i in range(56)
        )
        db.flush()
        queries = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: queries.append(a[2]))
        overview = tools.overview(db, ctx, ToolContext())
        assert len(queries) == 1
        assert overview["scripts"]["total"] == 57 and len(overview["scripts"]["items"]) == 50
        assert overview["assets"] == {"total": 0, "items": []}
        for kind in get_args(tools.Kind):
            queries.clear()
            tools.browse(db, ctx, None, tools.Browse(kind=kind))
            assert len(queries) == 1
            with pytest.raises(NotFound):
                tools.read(db, ctx, None, tools.Read(kind=kind, id=uuid.uuid4()))
        db.commit()
    data = client.get(root, params={"kind": "script", "limit": 10, "search": "场记"})
    assert data.status_code == 200, data.text
    first = data.json()
    assert first["next_after"] and len(first["items"]) == 10
    next_params = {"kind": "script", "limit": 10, "search": "场记", "after": first["next_after"]}
    second = client.get(root, params=next_params).json()
    assert len({i["id"] for i in first["items"] + second["items"]}) == 20
    shot = client.get(root + f"/shot/{ids['shot']}").json()["item"]
    assert shot["name"] == "Test shot" and "storyboard" in shot["content"]
    assert client.get(root, params={"kind": "script", "search": "%"}).json()["items"] == []
    assert client.get(root, params={"kind": "provider"}).status_code == 422
    assert client.get(root + f"/shot/{uuid.uuid4()}").status_code == 404


def test_pages_pin_text_and_hide_removed_and_cross_project_parents(studio):
    _, sessions, ids = studio
    with sessions() as db:
        ctx = context(db, ids)
        parent = Novel(
            project_id=ctx.project.id, code="N-1", title="雨夜", source_format="original"
        )
        db.add(parent)
        db.flush()
        chapters = [
            Chapter(novel_id=parent.id, ordinal=i, title=f"{i}", content="片段" * 12_000)
            for i in [3, 2, 1]
        ]
        db.add_all(chapters)
        db.flush()
        args = tools.Browse(kind="chapter", parent_id=parent.id, limit=2)
        first = tools.browse(db, ctx, None, args)
        assert [r["ordinal"] for r in first["items"]] == [1, 2]
        assert all("content" not in r for r in first["items"])
        args.after = first["next_after"]
        assert tools.browse(db, ctx, None, args)["items"][0]["ordinal"] == 3
        read = tools.Read(kind="chapter", id=chapters[0].id)
        page = tools.read(db, ctx, None, read)["item"]
        assert len(page["content"]) == page["next_offset"] == 6_000
        read.expected_updated_at = page["updated_at"]
        read.offset = page["next_offset"]
        assert tools.read(db, ctx, None, read)["item"]["next_offset"] == 12_000
        db.commit()
        chapters[0].content = "新版"
        db.commit()
        with pytest.raises(Conflict):
            tools.read(db, ctx, None, read)
        parent.project_id = ids["other"]
        db.flush()
        with pytest.raises(NotFound):
            tools.read(db, ctx, None, read)
        assert not tools.browse(db, ctx, None, args)["items"]
        script = db.scalar(select(Script).where(Script.project_id == ctx.project.id))
        script.deleted_at = parent.updated_at
        db.flush()
        assert not tools.browse(db, ctx, None, tools.Browse(kind="shot"))["items"]
        with pytest.raises(NotFound):
            tools.read(db, ctx, None, tools.Read(kind="scene", id=db.scalar(select(Scene.id))))


def test_files_are_batched_pinned_and_bound_to_the_original_message(studio, monkeypatch):
    from app.core.config import settings
    from app.models.harness import ProductionRun
    from app.modules.harness import kernel, runtime, service
    from tests.test_media_workflow import post_ok

    monkeypatch.setattr(settings, "production_harness_enabled", True)
    client, sessions, ids = studio
    project = f"/api/v1/projects/{ids['project']}"
    refs = []
    for kind in ("scene", "script", "shot"):
        page = client.get(project + "/production/resources", params={"kind": kind}).json()
        item = page["items"][0]
        refs.append({"kind": kind, "id": item["id"], "expected_updated_at": item["updated_at"]})
    files = [tools.FileReference.model_validate(ref) for ref in refs]
    with sessions() as db:
        ctx = context(db, ids)
        queries = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: queries.append(a[2]))
        preview = tools.bind_files(db, ctx, files)
        assert len(queries) == 1 and preview[2]["name"] == "Test shot"
        with pytest.raises(Conflict):
            tools.bind_files(db, ctx, files + files)
        with pytest.raises(NotFound):
            tools.bind_files(db, ctx, [files[0].model_copy(update={"id": uuid.uuid4()})])
    base = project + "/conversations"
    chat = post_ok(client, base, {})
    url = base + f"/{chat['id']}/messages"
    data = dict(
        content="对比两版", project_files=refs, mode="test", request_key=str(uuid.uuid4())
    )
    user, reply = post_ok(client, url, data)["messages"]
    assert user["context"]["project_files"] == preview
    assert "production" not in user["context"]
    assert reply["context"]["production"]["activity"]["count"] == 0
    assert len(post_ok(client, url, data)["messages"]) == 2
    assert client.post(url, json={**data, "project_files": refs[:1]}).status_code == 409
    captured = []

    def decide(config, packet, media):
        captured.append(packet)
        return {"kind": "finish", "message": "收到"}

    monkeypatch.setitem(kernel._KERNELS, "mock", decide)
    with sessions() as db:
        run = db.get(ProductionRun, uuid.UUID(reply["task_id"]))
        assert run.context["project_files"] == preview
        ticket = service.claim(db, run.id)
        db.commit()
    runtime.execute(ticket, sessions)
    assert captured[0]["project_files"] == preview
    with sessions() as db:
        scene = db.get(Scene, files[0].id)
        scene.title = "新版本"
        db.commit()
        ctx = context(db, ids)
        selected = ToolContext(input_context={"project_files": preview})
        with pytest.raises(Conflict):
            tools.read(db, ctx, selected, tools.Read(kind="scene", id=scene.id))
    assert client.post(url, json={**data, "request_key": str(uuid.uuid4())}).status_code == 409
