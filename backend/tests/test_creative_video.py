"""Real transcoding, protected ranges and revision rollback for official previews."""

# ruff: noqa: F811
import json
import uuid

from sqlalchemy import func, select

from app.models.creative import Edition
from app.modules.generation.video_tools import probe_file
from tests.test_admin_console_workflows import operator
from tests.test_announcements import ok
from tests.test_creative import ADMIN, API, document
from tests.test_media_workflow import changing_video, studio  # noqa: F401
from tests.test_official_creative import OFFICIAL
from tests.test_platform_admin import setup, token


def upload(client, headers, command, data):
    return client.post(
        OFFICIAL + "/video-draft",
        headers=headers,
        files={
            "metadata": ("draft.json", json.dumps(command).encode(), "application/json"),
            "file": ("demo.mp4", data, "video/mp4"),
        },
    )


def test_media_preview_roles_stream_and_revisions(studio, changing_video, tmp_path):
    client, sessions, _, admin, reader = setup(studio)
    user, editor = token(reader), operator(sessions, admin, "editor")
    create = {"command": {"request_key": str(uuid.uuid4()), "draft": document()}}
    assert upload(client, user, create, changing_video).status_code == 403
    assert upload(client, editor, create, b"bad").status_code == 422
    assert upload(client, editor, create, b"0000ftypnot-a-movie").status_code == 422
    ident = ok(upload(client, editor, create, changing_video))["id"]
    assert ok(upload(client, editor, create, changing_video))["id"] == ident
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(Edition)) == 1
    info = ok(client.get(f"{ADMIN}/{ident}?revision=1", headers=editor))
    assert info["cover_image"].startswith("data:image/jpeg;base64,")
    assert info["has_video"] and "video_hash" not in info and "preview_hash" not in info
    base = f"{API}/{ident}/video/1"
    assert client.get(base + "/preview", headers=user).status_code == 404
    assert client.post(base + "/play", headers=user).status_code == 404
    assert client.post(base + "/play?moderator=true", headers=user).status_code == 403
    assert client.get(base + "/play", headers=user).status_code == 401
    small = client.get(base + "/preview?moderator=true", headers=editor)
    assert small.status_code == 200 and small.headers["content-type"] == "video/mp4"
    path = tmp_path / "preview.mp4"
    path.write_bytes(small.content)
    preview = probe_file(path)
    assert preview["has_video"] and not preview["has_audio"]
    assert preview["width"] == 320 and preview["height"] == 180
    assert len(small.content) < 480 * 1024
    unchanged = {"revision": 1, "draft": document(video_revision=1, cover_image=info["cover_image"])}
    assert ok(client.put(f"{OFFICIAL}/{ident}", json=unchanged, headers=editor))["revision"] == 1
    publish = f"{OFFICIAL}/{ident}/publish"
    cmd = {"revision": 1, "request_key": str(uuid.uuid4()), "expected_at": None}
    ok(client.post(publish, json=cmd, headers=editor))
    assert client.get(base + "/preview", headers=user).content == small.content
    ticket = client.post(base + "/play", headers=user)
    assert ticket.status_code == 200 and "HttpOnly" in ticket.headers["set-cookie"]
    assert user["Authorization"].split()[1] not in ticket.headers["set-cookie"]
    video = client.get(base + "/play")
    assert video.status_code == 200 and video.headers["accept-ranges"] == "bytes"
    path.write_bytes(video.content)
    assert probe_file(path)["has_audio"]
    partial = client.get(base + "/play", headers={"Range": "bytes=2-31"})
    assert partial.status_code == 206 and partial.content == video.content[2:32]
    assert client.get(f"{API}/{ident}/video/2/play").status_code == 401
    change = {"revision": 1, "draft": document(body="第二版", video_revision=1)}
    assert ok(client.put(f"{OFFICIAL}/{ident}", json=change, headers=editor))["revision"] == 2
    assert ok(client.get(f"{ADMIN}/{ident}?revision=2", headers=editor))["has_video"]
    assert client.get(f"{API}/{ident}/video/2/preview", headers=user).status_code == 404
    assert (
        client.post(
            API, json={"request_key": str(uuid.uuid4()), "draft": change["draft"]}, headers=user
        ).status_code
        == 403
    )
    bad = {"revision": 2, "draft": document(video_revision=455)}
    assert client.put(f"{OFFICIAL}/{ident}", json=bad, headers=editor).status_code == 409
    remove = {"revision": 2, "draft": document(body="无视频")}
    assert ok(client.put(f"{OFFICIAL}/{ident}", json=remove, headers=editor))["revision"] == 3
    assert not ok(client.get(f"{ADMIN}/{ident}?revision=3", headers=editor))["has_video"]
    assert ok(client.get(f"{API}/{ident}?revision=1", headers=user))["has_video"]
    client.post("/api/v1/auth/logout", headers=user)
    assert client.get(base + "/play").status_code == 401
