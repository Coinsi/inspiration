"""Verify atomic, project-scoped storyboard handoff and placeholder use."""

import json
import uuid

from sqlalchemy import select

from app.models.identity import Membership
from app.models.timeline import Timeline
from tests.test_media_workflow import post_ok, studio  # noqa: F401
from tests.test_scene_import import sample


def setup_scene(client, ids):
    root = f"/api/v1/projects/{ids['project']}"
    story, pictures = sample()
    response = client.post(
        root + "/storyboard/studies", data={"manifest": json.dumps(story)}, files=pictures
    )
    assert response.status_code == 200, response.text
    scene = response.json()["scene_id"]
    extra = post_ok(client, root + f"/scenes/{scene}/shots", {"title": "Missing still"})
    shots = [s for s in client.get(root + "/shots").json() if s["scene_id"] == scene]
    shots.sort(key=lambda s: s["ordinal"])
    assert shots[-1]["id"] == extra["id"]
    return root, {
        "request_key": str(uuid.uuid4()),
        "name": "Storyboard assembly",
        "revision": 0,
        "scene_id": scene,
        "shots": [
            {
                "shot_id": s["id"],
                "generation_id": s["selected_generation_id"],
                "duration_ms": n,
                "planned_ms": n,
            }
            for s, n in zip(shots, [3000, 4500, 3000], strict=True)
        ],
    }


def test_selection_preserves_missing_stills_and_retries(studio):  # noqa: F811
    client, sessions, ids = studio
    root, request = setup_scene(client, ids)
    path = root + "/timelines/storyboard"
    result = post_ok(client, path, request)
    assert result["revision"] == 1
    assert post_ok(client, path, request) == result
    url = f"{root}/timelines/{result['id']}/document"
    first = client.get(url).json()
    assert [c["generation_id"] for c in first["items"]] == [
        shot["generation_id"] for shot in request["shots"]
    ]
    assert [c["duration_ms"] for c in first["items"]] == [3000, 4500, 3000]
    assert first["items"][2]["generation_id"] is None
    first["subtitles"] = [{"start_ms": 0, "end_ms": 600, "text": "Caption"}]
    response = client.put(url, json=first)
    assert response.status_code == 200, response.text
    previous = client.get(url).json()
    append = dict(
        request,
        request_key=str(uuid.uuid4()),
        revision=previous["revision"],
        timeline_id=result["id"],
        shots=[request["shots"][1]],
    )
    assert client.post(path, json={**append, "revision": 0}).status_code == 409
    added = post_ok(client, path, append)
    assert post_ok(client, path, append) == added
    current = client.get(url).json()
    assert current["revision"] == previous["revision"] + 1
    assert current["subtitles"] == previous["subtitles"]
    assert current["items"][:-1] == previous["items"]
    assert current["items"][3]["generation_id"] == first["items"][1]["generation_id"]
    assert current["items"][3]["id"] != first["items"][1]["id"]
    with sessions() as db:
        assert len(db.scalars(select(Timeline).where(Timeline.name == request["name"])).all()) == 1


def test_stale_or_reordered_assembly_leaves_no_empty_timeline(studio):  # noqa: F811
    client, sessions, ids = studio
    root, request = setup_scene(client, ids)
    path = root + "/timelines/storyboard"
    a, b, c = request["shots"]
    for shots in [
        [b, a],
        [a, a],
        [{**a, "generation_id": b["generation_id"]}],
        [{**b, "duration_ms": 4000}],
        [{**c, "planned_ms": 3100}],
    ]:
        assert client.post(path, json={**request, "shots": shots}).status_code == 409
    with sessions.begin() as db:
        assert db.scalar(select(Timeline).where(Timeline.name == request["name"])) is None
        db.scalar(select(Membership).where(Membership.user_id == ids["user"])).role = "artist"
    assert client.post(path, json=request).status_code == 403
