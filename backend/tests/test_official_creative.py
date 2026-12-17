"""Editor-only drafts, immutable releases, and the bounded package preview."""

import io
import uuid
import zipfile

from sqlalchemy import func, select

from app.models.creative import Edition, Resource
from app.models.identity import AuditLog
from tests.test_admin_console_workflows import operator
from tests.test_announcements import ok
from tests.test_creative import ADMIN, API, act, create, document
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_platform_admin import setup, token

OFFICIAL = ADMIN + "/official"


def test_official_draft_publish_update_and_rollback(studio):  # noqa: F811
    client, sessions, _, admin, reader = setup(studio)
    user, editor = token(reader), operator(sessions, admin, "editor")
    payload = {"request_key": str(uuid.uuid4()), "draft": document()}
    assert client.post(OFFICIAL, json=payload, headers=user).status_code == 403
    assert client.post(API, json={**payload, "official": True}, headers=user).status_code == 422
    ident = ok(client.post(OFFICIAL, json=payload, headers=editor))["id"]
    assert ok(client.post(OFFICIAL, json=payload, headers=editor))["id"] == ident
    personal = ok(client.post(API, json=payload, headers=editor))["id"]
    assert personal != ident
    assert client.get(f"{API}/{ident}?revision=1", headers=editor).status_code == 404
    assert not ok(client.get(API + "?shelf=official", headers=user))["items"]
    (row,) = ok(client.get(ADMIN + "?queue=official&kind=skill", headers=editor))["items"]
    assert row["official"] and not row["published"] and row["latest"] == 1
    assert not row["owned"] and not row["featured"] and "body" not in row
    draft = {"revision": 1, "draft": document(body="版本二")}
    update = f"{OFFICIAL}/{ident}"
    publish = update + "/publish"
    release = {"revision": 1, "request_key": str(uuid.uuid4()), "expected_at": None}
    assert client.put(f"{OFFICIAL}/{personal}", json=draft, headers=editor).status_code == 404
    assert client.put(f"{API}/{ident}", json=draft, headers=editor).status_code == 404
    assert client.post(publish, json=release, headers=user).status_code == 403
    assert ok(client.post(publish, json=release, headers=editor))["published"] == 1
    act(client, reader, ident, "save", mode="collection")
    assert ok(client.put(update, json=draft, headers=editor))["revision"] == 2
    assert ok(client.put(update, json=draft, headers=editor))["revision"] == 2
    assert client.get(f"{API}/{ident}?revision=2", headers=user).status_code == 404
    (live,) = ok(client.get(API + "?shelf=official", headers=user))["items"]
    assert live["revision"] == 1 and "latest" not in live
    stale = {**release, "request_key": str(uuid.uuid4()), "revision": 2}
    assert client.post(publish, json=stale, headers=editor).status_code == 409
    stale["expected_at"] = live["published_at"]
    assert ok(client.post(publish, json=stale, headers=editor))["published"] == 2
    assert ok(client.post(publish, json=release, headers=editor))["published"] == 1
    (live,) = ok(client.get(API + "?shelf=official", headers=user))["items"]
    assert live["revision"] == 2
    assert ok(client.get(API + "?shelf=library", headers=user))["items"][0]["revision"] == 1
    history = ok(client.get(update + "/history", headers=editor))
    assert [entry["revision"] for entry in history] == [2, 1]
    assert client.get(update + "/history", headers=user).status_code == 403
    assert ok(client.get(f"{OFFICIAL}/{personal}/history", headers=editor)) == []
    assert (
        ok(client.put(update, json={"revision": 2, "draft": document()}, headers=editor))[
            "revision"
        ]
        == 3
    )
    with sessions() as db:
        assert db.get(Resource, uuid.UUID(ident)).owner_id is None
        assert (
            db.scalar(
                select(func.count())
                .select_from(AuditLog)
                .where(AuditLog.action == "creative.publish_official")
            )
            == 2
        )


def test_package_preview_distribution_and_isolation(studio):  # noqa: F811
    client, sessions, _, admin, reader = setup(studio)
    editor = token(admin)
    body = b"---\nname: Harbor\ndescription: At sunset\n---\n# Scene\nRead references/light.md"

    def preview(name, payload):
        return client.post(API + "/import-preview", files={"file": (name, payload)}, headers=editor)

    assert ok(preview("SKILL.md", body))["name"] == "Harbor"
    package = io.BytesIO()
    with zipfile.ZipFile(package, "w") as archive:
        archive.writestr("harbor/SKILL.md", body)
        archive.writestr("harbor/references/light.md", "Daylight")
    skill = ok(preview("test.zip", package.getvalue()))
    assert skill["files"] == [
        {"path": "references/light.md", "content": "Daylight", "encoding": "utf-8"}
    ]
    assert preview("broken.zip", b"x").status_code in (400, 422)
    for data in (
        document(files=[{"path": "scripts/a.txt", "content": "do not run"}]),
        document(body="password=should-never-be-published"),
    ):
        response = client.post(
            OFFICIAL, json={"draft": data, "request_key": str(uuid.uuid4())}, headers=editor
        )
        assert response.status_code == 409
    with sessions() as db:
        assert not db.scalar(select(func.count()).select_from(Edition))
    author_item = create(client, reader, document())
    act(client, reader, author_item, "submit")
    assert (
        client.post(
            f"{OFFICIAL}/{author_item}/publish",
            json={"request_key": str(uuid.uuid4()), "revision": 1, "expected_at": None},
            headers=editor,
        ).status_code
        == 404
    )
    for role in ("finance", "support"):
        assert (
            client.get(
                ADMIN + "?queue=official", headers=operator(sessions, reader, role)
            ).status_code
            == 403
        )
