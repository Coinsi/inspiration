"""Project library summaries resolve saved content without loading editor documents."""

from app.modules.generation import media_engine
from tests.test_canvas import setup
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def test_project_document_libraries(studio):  # noqa: F811
    client, _, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    base = root + "/canvases"
    setup(client, ids)
    post_ok(client, base, {"name": "A%_ board"})
    page = client.get(base, params={"sort": "name", "summary": True, "limit": 1}).json()
    assert page[0]["name"] == "A%_ board" and page[0]["node_count"] == 0
    match = client.get(base, params={"q": "测试画布", "summary": True}).json()[0]
    assert (match["node_count"], match["edge_count"], match["excerpt"]) == (
        3,
        2,
        "日落海边的电影镜头",
    )
    assert "document" not in match

    timeline = post_ok(client, root + "/timelines", {"name": "粗剪"})
    uploaded = client.post(
        f"{root}/media/shot/{ids['shot']}/upload",
        files={"file": ("frame.png", media_engine.mock_image(), "image/png")},
    )
    assert uploaded.status_code == 200, uploaded.text
    take = uploaded.json()
    clip = {"generation_id": take["id"], "shot_id": ids["shot"], "duration_ms": 3000}
    result = client.put(f"{root}/timelines/{timeline['id']}/items", json={"items": [clip]})
    assert result.status_code == 200, result.text
    summary = client.get(root + "/timelines").json()[0]
    assert summary["id"] == timeline["id"] and summary["clip_count"] == 1
    assert summary["poster_hash"] == (take["thumbnail_hash"] or take["output_blob_hash"])
    assert "frames" not in summary

    empty = post_ok(client, root + "/timelines", {"name": "空白"})
    clips = [{**clip, "duration_ms": 3000 + i} for i in range(10)]
    result = client.put(f"{root}/timelines/{timeline['id']}/items", json={"items": clips})
    assert result.status_code == 200, result.text
    cards = client.get(root + "/timelines?frames=true").json()
    assert cards[0]["id"] == empty["id"] and cards[0]["frames"] == []
    assert cards[1]["clip_count"] == 10
    frames = cards[1]["frames"]
    assert [f["duration_ms"] for f in frames] == list(range(3000, 3008))
    assert [f["id"] for f in frames] == [item["id"] for item in result.json()[:8]]
    assert all(f["poster_hash"] == summary["poster_hash"] for f in frames)


def test_resume_only_live_items_from_current_memberships(studio):  # noqa: F811
    from datetime import UTC, datetime
    from uuid import UUID, uuid4

    from app.models.canvas import Canvas
    from app.models.identity import Project
    from app.models.narrative import Chapter, Novel, Scene, Script

    client, sessions, ids = studio
    path = "/api/v1/projects/resume-targets"
    project = ids["project"]
    with sessions.begin() as db:
        script = db.query(Script).one()
        scene = db.query(Scene).one()
        book = Novel(project_id=UUID(project), code="NV-1", title="Novel")
        hidden = Canvas(project_id=ids["other"], name="Outside project", created_by=ids["user"])
        db.add_all([book, hidden])
        db.flush()
        chapter = Chapter(novel_id=book.id, ordinal=1, title="Chapter")
        db.add(chapter)
        db.flush()
        items = [
            {
                "project_id": project,
                "kind": "chapter",
                "id": str(chapter.id),
                "novel_id": str(book.id),
            },
            {"project_id": project, "kind": "script", "id": str(script.id)},
            {"project_id": project, "kind": "scene", "id": str(scene.id)},
            {"project_id": project, "kind": "shot", "id": ids["shot"]},
            {"project_id": str(ids["other"]), "kind": "canvas", "id": str(hidden.id)},
            {"project_id": project, "kind": "canvas", "id": str(hidden.id)},
        ]

    matches = post_ok(client, path, items)
    assert {row["kind"] for row in matches} == {"chapter", "script", "scene", "shot"}
    assert all(set(row) == {"kind", "project_id", "id", "title"} for row in matches)
    assert post_ok(client, path, [dict(items[0], novel_id=str(uuid4()))]) == []
    assert client.post(path, json=items[:1] * 101).status_code == 422
    with sessions.begin() as db:
        db.query(Script).one().deleted_at = datetime.now(UTC)
        db.query(Chapter).one().title = "Revised title"
    assert post_ok(client, path, items) == [
        {"project_id": project, "kind": "chapter", "id": items[0]["id"], "title": "Revised title"}
    ]
    with sessions.begin() as db:
        db.get(Project, UUID(project)).deleted_at = datetime.now(UTC)
    assert post_ok(client, path, items) == []
