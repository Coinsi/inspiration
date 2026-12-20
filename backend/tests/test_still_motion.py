"""Exercise the real preview-to-render path, including a split at 24 fps."""

import io
import json
import uuid

import imageio_ffmpeg
import pytest
from PIL import Image, ImageDraw
from pydantic import ValidationError
from sqlalchemy import inspect

from alembic import command
from app.modules.generation import media_engine
from app.modules.media.motion import StillMotion
from tests.test_library_migrations import library_migration_schema  # noqa: F401
from tests.test_media_workflow import post_ok, studio  # noqa: F401
from tests.test_scene_import import sample
from tests.test_storyboard_assembly import setup_scene


MOVE = {
    "preset": "custom",
    "start": {"scale": 1, "x": 0, "y": 0},
    "end": {"scale": 1.7, "x": -20, "y": 12},
    "curve": "linear",
}


def test_migration_new_and_existing(library_migration_schema):  # noqa: F811
    connection, config, schema = library_migration_schema
    for version, present in [
        ("0113_still_motion", True), ("0112_assistant_preferences", False), ("head", True),
    ]:
        (command.upgrade if present else command.downgrade)(config, version)
        cols = inspect(connection).get_columns("timeline_item", schema=schema)
        assert ("still_motion" in {c["name"] for c in cols}) is present
        if present:
            assert next(c for c in cols if c["name"] == "still_motion")["nullable"]


@pytest.mark.parametrize("bad", [
    {"preset": "pan,negate"}, {"preset": "custom"},
    {**MOVE, "end": {"scale": 1.1, "x": 5.1, "y": 0}},
    {**MOVE, "end": {"scale": 1.7, "x": 0, "y": float("nan")}},
    {**MOVE, "start": {"scale": 4, "x": 0, "y": 0}},
    {"preset": "pan", "window": {"begin": 0.6, "finish": 0.3, "seconds": 5}},
    {"preset": "handheld", "seconds": "on/0"},
    {"preset": "tracking", "start": MOVE["start"]},
])
def test_invalid_motion(bad):
    with pytest.raises(ValidationError):
        StillMotion.model_validate(bad)


def frames(clips, w=320, h=180):
    # A high-contrast point at the exact centre measures the actual clip
    # translation. A grey field detects any leaking edges or moving mattes.
    source = Image.new("RGB", (w, h), "#555555")
    x, y = (w - 1) // 2, (h - 1) // 2
    ImageDraw.Draw(source).rectangle((x - 4, y - 4, x + 5, y + 5), fill="white")
    buffer = io.BytesIO()
    source.save(buffer, "PNG")
    items = [
        {"blob_hash": "same", "output_type": "image", "duration_ms": 1000, **clip}
        for clip in clips
    ]
    with media_engine.render_file(items, lambda _: buffer.getvalue(), {"height": 180}) as movie:
        video = imageio_ffmpeg.read_frames(str(movie), pix_fmt="rgb24")
        info = next(video)
        assert info["fps"] == 24 and info["size"] == (320, 180)
        return [Image.frombytes("RGB", info["size"], raw).convert("L") for raw in video]


def centre(frame):
    left, top, right, bottom = frame.point(lambda x: 255 if x > 185 else 0).getbbox()
    return ((left + right) / 2, (top + bottom) / 2)


def test_motion_survives_export_and_a_split_does_not_restart_it():
    def split(begin, finish):
        return {"preset": "pan", "window": {"begin": begin, "finish": finish, "seconds": 2}}

    images = frames([
        {"still_motion": split(0, .5)}, {"still_motion": split(.5, 1)},
        {"still_motion": MOVE}, {},
    ])
    assert len(images) == 96
    for i, frame in enumerate(images):
        t = i / 48
        u = t * t * (3 - 2 * t)
        x, y = centre(frame)
        if i < 48:
            assert x == pytest.approx(320 * (.61 - .22 * u), abs=1.6)
            assert y == pytest.approx(90, abs=1.6)
        elif i < 72:
            progress = (i - 48) / 24
            assert x == pytest.approx(320 * (.50 - .20 * progress), abs=1.6)
            assert y == pytest.approx(180 * (.50 + .12 * progress), abs=1.6)
        else:
            assert x == pytest.approx(160, abs=1)
            assert y == pytest.approx(90, abs=1)
        assert frame.getextrema()[0] >= 50


def test_portrait_moves_inside_matte_with_real_black_gaps():
    images = frames([{"gap_before_ms": 250, "gap_after_ms": 250, "still_motion": MOVE}], 120, 240)
    assert len(images) == 36
    assert all(frame.getextrema()[1] < 5 for frame in images[:6] + images[-6:])
    for index, frame in enumerate(images[6:-6]):
        assert frame.getpixel((100, 85)) < 8
        assert frame.getpixel((218, 85)) < 8
        assert 60 < frame.getpixel((123, 85)) < 110
        x, _ = centre(frame)
        assert x == pytest.approx(160 - index / 24 * 18, abs=2)


def test_study_custom_motion_is_validated_and_can_be_edited(studio):  # noqa: F811
    client, _, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    story, pictures = sample()
    story["shots"][0]["still_motion"] = MOVE
    response = client.post(
        root + "/storyboard/studies", data={"manifest": json.dumps(story)}, files=pictures
    )
    assert response.status_code == 200, response.text
    scene = response.json()["scene_id"]
    row = next(s for s in client.get(root + "/shots").json()
               if s["scene_id"] == scene and s["ordinal"] == 1)
    path = root + "/shots/" + row["id"]
    assert row["storyboard"]["still_motion"] == MOVE
    bad = {**MOVE, "start": {**MOVE["start"], "x": 30}}
    assert client.patch(path, json={"storyboard": {"still_motion": bad}}).status_code == 422
    revised = client.patch(path, json={"storyboard": {"duration_sec": 4}}).json()
    assert revised["storyboard"]["still_motion"] == MOVE
    expected = {"generation_id": row["selected_generation_id"], "motion": MOVE, "duration_sec": 4}
    change = {"storyboard": {"camera_move": "static", "still_motion": None}}
    for old in ({"duration_sec": 10}, {"motion": None}, {"generation_id": str(uuid.uuid4())}):
        stale = client.patch(path, json={**change, "motion_review": {**expected, **old}})
        assert stale.status_code == 409, stale.text
    fixed = client.patch(path, json={**change, "motion_review": expected}).json()
    assert "still_motion" not in fixed["storyboard"]
    assert fixed["storyboard"]["camera_move"] == "static"
    # A named direction from the older editor must also supersede a custom path.
    client.patch(path, json={"storyboard": {"still_motion": MOVE, "camera_move": "push_in"}})
    other = client.patch(path, json={"storyboard": {"camera_move": "pan"}}).json()
    assert "still_motion" not in other["storyboard"]


def test_motion_review_checks_staleness_keeps_older_clients_and_restore(studio):  # noqa: F811
    client, _, ids = studio
    root, payload = setup_scene(client, ids)
    path = root + "/timelines/storyboard"
    payload["include_motion"] = True
    payload["shots"][0]["still_motion"] = {"preset": "push_in"}
    assert client.post(path, json=payload).status_code == 409
    payload["shots"][0]["still_motion"] = {"preset": "pan"}
    result = post_ok(client, path, payload)
    tl = root + "/timelines/" + result["id"]
    url = tl + "/document"
    first = client.get(url).json()
    assert first["items"][0]["still_motion"]["preset"] == "pan"
    assert first["items"][1]["still_motion"] is None
    # Editing the original shot cannot alter an existing cut.
    path = root + "/shots/" + first["items"][0]["shot_id"]
    assert client.patch(path, json={"storyboard": {"camera_move": "static"}}).status_code == 200
    first["items"][0].pop("still_motion")
    first["items"][0]["note"] = "older client"
    updated = client.put(url, json=first).json()
    assert updated["items"][0]["still_motion"]["preset"] == "pan"
    updated["items"][0]["still_motion"] = MOVE
    updated["items"].insert(1, {**updated["items"][0], "id": str(uuid.uuid4()), "still_motion": None})
    second = client.put(url, json=updated).json()
    assert second["items"][0]["still_motion"]["end"] == MOVE["end"]
    assert second["items"][1]["still_motion"] is None
    restored = post_ok(client, tl + "/history/1/restore", {"revision": second["revision"]})
    assert len(restored["items"]) == 3
    assert restored["items"][0]["still_motion"]["preset"] == "pan"
