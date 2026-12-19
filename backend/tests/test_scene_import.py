"""Editable film studies are free, atomic copies, not remote generation tasks."""

import io
import json
import uuid

from PIL import Image
from sqlalchemy import select

from app.models.generation import Generation, GenerationJob
from app.models.identity import Membership
from app.models.narrative import Script
from app.models.shot import Shot
from app.storage import cas
from tests.test_media_workflow import studio  # noqa: F401


def sample():
    data = {
        "request_key": str(uuid.uuid4()),
        "title": "Last Ferry",
        "ratio": "16:9",
        "shots": [
            {
                "title": "Deck",
                "direction": "The boat moves.",
                "seconds": 3,
                "move": "pan",
                "size": "long",
            },
            {
                "title": "Tape",
                "direction": "It slides.",
                "seconds": 4.5,
                "move": "static",
                "size": "close_up",
            },
        ],
    }
    pictures = []
    for i, color in enumerate(["navy", "crimson"]):
        buf = io.BytesIO()
        Image.new("RGB", (32, 18), color).save(buf, "PNG")
        pictures.append(("frames", (f"{i}.png", buf.getvalue(), "image/png")))
    return data, pictures


def test_copy_study_preserves_frames_and_retries(studio):  # noqa: F811
    client, sessions, ids = studio
    path = f"/api/v1/projects/{ids['project']}/storyboard/studies"
    data, files = sample()
    response = client.post(path, data={"manifest": json.dumps(data)}, files=files)
    assert response.status_code == 200, response.text
    result = response.json()
    with sessions.begin() as db:
        script = db.get(Script, uuid.UUID(result["script_id"]))
        assert [b["text"] for b in script.content_blocks] == [
            "Last Ferry",
            "The boat moves.",
            "It slides.",
        ]
        shots = db.scalars(
            select(Shot)
            .where(Shot.scene_id == uuid.UUID(result["scene_id"]))
            .order_by(Shot.ordinal)
        ).all()
        assert [s.storyboard["duration_sec"] for s in shots] == [3, 4.5]
        for shot in shots:
            frame = db.get(Generation, shot.selected_generation_id)
            assert frame.is_selected and frame.output_blob_hash and frame.target_id == shot.id
            job = db.get(GenerationJob, frame.job_id)
            assert job.provider == "local" and job.actual_cost == 0
        shots[0].description = "New draft"
        first = shots[0].id
    assert client.post(path, data={"manifest": json.dumps(data)}, files=files).json() == result
    with sessions() as db:
        assert db.get(Shot, first).description == "New draft"
        assert len(db.scalars(select(Script).where(Script.title == data["title"])).all()) == 1


def test_copy_study_rejects_partial_and_unauthorized(studio, monkeypatch):  # noqa: F811
    def unexpected_write(*args, **kwargs):
        raise AssertionError("An invalid upload must never publish a blob")

    monkeypatch.setattr(cas, "put_bytes", unexpected_write)
    client, sessions, ids = studio
    path = f"/api/v1/projects/{ids['project']}/storyboard/studies"
    data, files = sample()
    payload = {"manifest": json.dumps(data)}
    assert 400 <= client.post(path, data=payload, files=files[:1]).status_code < 500
    broken = [files[0], ("frames", ("broken.png", b"invalid image", "image/png"))]
    assert 400 <= client.post(path, data=payload, files=broken).status_code < 500
    with sessions.begin() as db:
        assert db.scalar(select(Script).where(Script.title == data["title"])) is None
        assert db.scalar(select(GenerationJob)) is None
        member = db.scalar(select(Membership).where(Membership.user_id == ids["user"]))
        member.role = "writer"
    assert client.post(path, data=payload, files=files).status_code == 403
