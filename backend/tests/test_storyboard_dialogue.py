"""Dialogue on reviewed shots can become ordinary, editable subtitle cues."""

import json
import uuid

import pytest

from app.modules.timeline.storyboard import ShotUse, _captions
from tests.test_media_workflow import post_ok, studio  # noqa: F401
from tests.test_scene_import import sample
from tests.test_storyboard_assembly import setup_scene


def test_dialogue_survives_a_study_without_turning_shot_directions_into_text(studio):  # noqa: F811
    client, _, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    story, pictures = sample()
    story["shots"][0]["dialogue"] = "  听。\n有风。  "
    response = client.post(
        root + "/storyboard/studies", data={"manifest": json.dumps(story)}, files=pictures
    )
    assert response.status_code == 200, response.text
    shots = sorted(
        (
            s
            for s in client.get(root + "/shots").json()
            if s["scene_id"] == response.json()["scene_id"]
        ),
        key=lambda s: s["ordinal"],
    )
    assert shots[0]["storyboard"]["dialogue"] == "听。\n有风。"
    assert not shots[1]["storyboard"].get("dialogue")
    assert shots[0]["description"] == story["shots"][0]["direction"]


def test_captions_commit_together_after_gaps_and_transitions_or_not_at_all(studio):  # noqa: F811
    client, _, ids = studio
    root, req = setup_scene(client, ids)
    path = root + "/timelines/storyboard"
    one, two, _ = req["shots"]
    change = root + "/shots/" + one["shot_id"]
    assert (
        client.patch(change, json={"storyboard": {"dialogue": "听。\n有风。"}}).status_code == 200
    )
    # First make an ordinary cut, with dialogue available but not requested.
    result = post_ok(client, path, req)
    tl = root + "/timelines/" + result["id"]
    url = tl + "/document"
    first = client.get(url).json()
    assert first["subtitles"] == []
    first["items"][0]["transition"] = {"type": "dissolve", "duration_ms": 500}
    first["items"][2]["gap_before_ms"] = 200
    first["subtitles"] = [{"text": "手写", "start_ms": 150, "end_ms": 1500}]
    saved = client.put(url, json=first)
    assert saved.status_code == 200, saved.text
    current = saved.json()
    payload = dict(
        req,
        request_key=str(uuid.uuid4()),
        revision=current["revision"],
        timeline_id=result["id"],
        include_dialogue=True,
        include_motion=True,
        shots=[
            {**one, "caption_parts": ["听。\n", "有风。"], "still_motion": {"preset": "pan"}},
            two,
        ],
    )
    for change_set in (
        {"include_dialogue": False},
        {"shots": [{**payload["shots"][0], "caption_parts": ["听。", "有雨。"]}, two]},
        {"shots": [payload["shots"][0], {**two, "caption_parts": ["It slides."]}]},
    ):
        rejected = client.post(path, json={**payload, **change_set})
        assert rejected.status_code == 409, rejected.text
        assert client.get(url).json() == current
    revised = post_ok(client, path, payload)
    assert post_ok(client, path, payload) == revised
    document = client.get(url).json()
    assert document["revision"] == current["revision"] + 1
    assert len(document["items"]) == 5
    assert document["items"][3]["still_motion"]["preset"] == "pan"
    assert document["subtitles"][0] == current["subtitles"][0]
    assert [(s["start_ms"], s["end_ms"], s["text"]) for s in document["subtitles"][1:]] == [
        (10200, 11420, "听。"),
        (11420, 13200, "有风。"),
    ]
    assert len({s["id"] for s in document["subtitles"]}) == 3
    assert client.patch(change, json={"storyboard": {"dialogue": "有雨。"}}).status_code == 200
    assert client.get(url).json() == document
    restored = post_ok(
        client,
        tl + "/history/" + str(current["revision"]) + "/restore",
        {"revision": revised["revision"]},
    )
    assert restored["subtitles"] == current["subtitles"]
    assert restored["items"] == current["items"]


def test_caption_bounds_use_the_shortened_shot_including_unicode():
    shot = ShotUse(
        shot_id=uuid.uuid4(),
        generation_id=uuid.uuid4(),
        planned_ms=5000,
        duration_ms=1675,
        caption_parts=["现在。\r\n", "Go🚆 ", "Now"],
    )
    cues = list(_captions(shot, uuid.uuid4(), 2800))
    assert [(c.start_ms, c.end_ms, c.text) for c in cues] == [
        (2800, 3358, "现在。"),
        (3358, 3916, "Go🚆"),
        (3916, 4475, "Now"),
    ]
    for bad in ([""], ["   "], ["oops\ufffd"], ["a"] * 17):
        with pytest.raises(ValueError):
            ShotUse.model_validate({**shot.model_dump(), "caption_parts": bad})
