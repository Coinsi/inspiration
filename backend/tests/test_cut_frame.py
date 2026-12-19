"""Regression samples for outgoing frames, including an irregular last interval."""

import io
import uuid

import pytest
from PIL import Image
from sqlalchemy import select

from app.models.identity import Membership
from app.modules.generation import media_engine, video_tools
from tests.test_media_workflow import changing_video, post_ok, studio  # noqa: F401


def read_cut(data, end):
    frame, kind, details = video_tools.process(
        data, {"operation": "cut_frame", "start_ms": 200, "end_ms": end}
    )[0]
    assert kind == "image"
    n, d = details["time_base"]
    assert details["source_pts"] * n * 1000 < d * end
    return Image.open(io.BytesIO(frame)).getpixel((50, 50)), details["source_time_ms"]


def test_before_cut_means_strictly_before(changing_video):  # noqa: F811
    red, timing = read_cut(changing_video, 1000)
    assert timing == 960 and red[0] > 240
    blue, timing = read_cut(changing_video, 1001)
    assert timing == 1000 and blue[2] > 240


def test_variable_rate_uses_original_timestamps(changing_video, tmp_path):  # noqa: F811
    src = tmp_path / "source.mp4"
    src.write_bytes(changing_video)
    path = tmp_path / "vfr.mp4"
    media_engine.run(
        [
            "-i",
            str(src),
            "-vf",
            r"select=not(between(n\,19\,24))",
            "-an",
            "-fps_mode",
            "vfr",
            "-c:v",
            "libx264",
            "-threads",
            "2",
            str(path),
        ]
    )
    red, timing = read_cut(path.read_bytes(), 1000)
    assert timing == 720 and red[0] > 240
    blue, timing = read_cut(path.read_bytes(), 1001)
    assert timing == 1000 and blue[2] > 240
    with pytest.raises(ValueError):
        video_tools.process(
            path.read_bytes(), {"operation": "cut_frame", "start_ms": 810, "end_ms": 1000}
        )


def test_cut_frame_uses_saved_selection_and_never_adopts(studio, changing_video):  # noqa: F811
    client, sessions, ids = studio
    base = f"/api/v1/projects/{ids['project']}"
    shot = ids["shot"]
    scene = client.get(f"{base}/shots/{shot}").json()["scene_id"]
    after = post_ok(client, f"{base}/scenes/{scene}/shots", {"title": "Reverse angle"})
    response = client.post(
        f"{base}/media/shot/{shot}/upload",
        files={"file": ("source.mp4", changing_video, "video/mp4")},
    )
    assert response.status_code == 200, response.text
    source = response.json()["id"]
    timeline = post_ok(client, base + "/timelines", {"name": "Incoming"})
    route = f"{base}/timelines/{timeline['id']}"
    original = {"shot_id": shot, "generation_id": source, "in_point_ms": 125, "duration_ms": 875}
    items = [
        original,
        {"shot_id": after["id"], "duration_ms": 1000},
        {**original, "duration_ms": 1250},
    ]
    response = client.put(route + "/items", json={"items": items})
    assert response.status_code == 200, response.text
    doc = client.get(route + "/document").json()
    a, b, c = doc["items"]
    request = {
        "revision": doc["revision"],
        "item_id": a["id"],
        "target_item_id": b["id"],
        "source_generation_id": source,
    }
    api = route + "/cut-frame"
    for patch in [
        {"revision": doc["revision"] + 1},
        {"source_generation_id": str(uuid.uuid4())},
        {"target_item_id": c["id"]},
        {"item_id": str(uuid.uuid4())},
    ]:
        assert client.post(api, json={**request, **patch}).status_code == 409
    assert client.post(api, json={**request, "end_ms": 1600}).status_code == 422
    job = post_ok(client, api, request)
    assert job["status"] == "succeeded" and job["actual_cost"] == 0, job
    results = client.get(f"{base}/generations?target_type=shot&target_id={after['id']}").json()
    assert len(results) == 1 and not results[0]["is_selected"]
    refs = results[0]["input_refs"]
    assert refs["source_generation_id"] == source
    assert refs["actual_media"]["source_time_ms"] == 960
    assert refs["options"] == {
        "operation": "cut_frame",
        "timeline_id": timeline["id"],
        "timeline_revision": doc["revision"],
        "item_id": a["id"],
        "target_item_id": b["id"],
        "start_ms": 125,
        "end_ms": 1000,
    }
    assert client.get(route + "/document").json() == doc
    assert client.get(f"{base}/shots/{after['id']}").json()["selected_generation_id"] is None
    with sessions.begin() as db:
        db.scalar(select(Membership).where(Membership.user_id == ids["user"])).role = "artist"
    assert client.post(api, json=request).status_code == 403
