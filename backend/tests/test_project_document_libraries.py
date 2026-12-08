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
    assert (match["node_count"], match["edge_count"], match["excerpt"]) == (3, 2, "日落海边的电影镜头")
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
