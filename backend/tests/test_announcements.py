"""Real transactions for platform announcements; no email, SMS, or provider access."""

# ruff: noqa: F811
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta

from sqlalchemy import func, inspect, select

from alembic import command
from app.models.announcements import Announcement, AnnouncementRead
from app.models.identity import AuditLog
from app.modules import announcements
from tests.test_admin_console_workflows import operator
from tests.test_library_migrations import library_migration_schema  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_platform_admin import ROOT, setup, token

USER = "/api/v1/announcements"
ADMIN = ROOT + "/announcements"


def message(**updates):
    return dict(
        {
            "title": "工作台操作调整",
            "body": "PRIVATE BODY\n下一行",
            "category": "update",
            "action": "publish",
            "revision": 0,
            "request_key": str(uuid.uuid4()),
        },
        **updates,
    )


def ok(r):
    assert r.status_code == 200, (r.status_code, r.text[:220])
    return r.json()


def test_migrate_announcements_and_back(library_migration_schema):
    conn, config, schema = library_migration_schema
    command.upgrade(config, "0106_announcements")
    meta = inspect(conn)
    assert meta.has_table("platform_announcement_read", schema=schema)
    assert "ix_announcement_feed" in {
        i["name"] for i in meta.get_indexes("platform_announcement", schema=schema)
    }
    command.downgrade(config, "0105_admin_indexes")
    assert not inspect(conn).has_table("platform_announcement", schema=schema)
    assert inspect(conn).has_table("admin_case", schema=schema)
    command.upgrade(config, "0106_announcements")


def test_inbox_private_draft_and_scoped_publishers(studio):
    client, sessions, _, admin, normal = setup(studio)
    draft = ok(client.post(ADMIN, json=message(action="save"), headers=token(admin)))
    for value in ("user", "support", "finance", "editor"):
        auth = token(normal) if value == "user" else operator(sessions, normal, value)
        assert client.get(ADMIN, headers=auth).status_code == 403
        assert client.post(ADMIN, json=message(), headers=auth).status_code == 403
        assert (
            client.post(
                ADMIN + "/" + draft["id"] + "/withdraw",
                headers=auth,
                json={"reason": "blocked", "revision": 1, "request_key": str(uuid.uuid4())},
            ).status_code
            == 403
        )
        feed = client.get(USER, headers=auth)
        assert "no-store" in feed.headers["cache-control"]
        assert not ok(feed)["items"]
        assert ok(client.get(USER + "/unread", headers=auth)) == {"unread": 0}
        denied = client.post(USER + "/" + draft["id"] + "/open", headers=auth)
        assert denied.status_code == 404 and "PRIVATE" not in denied.text
        ok(client.post(USER + "/read", json={"ids": [draft["id"]]}, headers=auth))
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(AnnouncementRead)) == 0
    assert client.get(USER, headers={"Authorization": "Bearer invalid"}).status_code == 401
    assert ok(client.get(ADMIN + "?state=draft&search=工作台"))["items"][0]["revision"] == 1


def test_visibility_window_and_immutable_posts(studio, monkeypatch):
    client, sessions, _, _, normal = setup(studio)
    start = datetime(2026, 12, 19, tzinfo=UTC)
    clock = [start - timedelta(hours=1)]
    monkeypatch.setattr(announcements, "now", lambda: clock[0])
    result = ok(
        client.post(
            ADMIN,
            json=message(
                starts_at="2026-12-19T08:00:00+08:00", ends_at="2026-12-19T09:00:00+08:00"
            ),
        )
    )
    assert ok(client.get(ADMIN + "?state=scheduled"))["items"][0]["state"] == "scheduled"
    assert ok(client.get(USER + "/unread"))["unread"] == 0
    assert client.post(ADMIN, json=message(**result)).status_code == 409
    assert client.post(ADMIN, json=message(title="  ")).status_code == 422
    assert client.post(ADMIN, json=message(body="bad\x00data")).status_code == 422
    assert client.post(ADMIN, json=message(body="x" * 4001)).status_code == 422
    assert client.post(ADMIN, json=message(starts_at="2026-12-19T10:00:00")).status_code == 422
    assert client.post(ADMIN, json=message(ends_at=clock[0].isoformat())).status_code == 409
    clock[0] = start
    assert client.post(ADMIN, json=message(starts_at=start.isoformat())).status_code == 409
    assert ok(client.get(ADMIN + "?state=active"))["items"][0]["readers"] == 0
    assert ok(client.get(USER + "/unread"))["unread"] == 1
    assert not ok(client.get(USER))["items"][0]["read"]
    endpoint = USER + "/" + result["id"] + "/open"
    assert ok(client.post(endpoint))["body"] == "PRIVATE BODY\n下一行"
    assert ok(client.get(USER + "/unread"))["unread"] == 0
    assert ok(client.get(USER + "/unread", headers=token(normal)))["unread"] == 1
    clock[0] = start + timedelta(hours=1)
    assert client.post(endpoint).status_code == 404
    assert ok(client.get(USER + "/unread", headers=token(normal)))["unread"] == 0
    assert not ok(client.get(USER))["items"]
    assert ok(client.get(ADMIN + "?state=expired"))["items"][0]["readers"] == 1
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(Announcement)) == 1


def test_concurrent_publish_replay_withdraw_and_audit(studio):
    client, sessions, _, basic, normal = setup(studio)
    draft = ok(client.post(ADMIN, json=message(action="save")))
    data = message(**draft)
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda _: ok(client.post(ADMIN, json=data)), range(2)))
    assert results[0] == results[1] and results[0]["revision"] == 2
    assert client.post(ADMIN, headers=token(basic), json=message(**draft)).status_code == 409
    assert client.post(ADMIN, json={**data, "title": "changed"}).status_code == 409
    path = USER + "/" + draft["id"] + "/open"
    with ThreadPoolExecutor(2) as pool:
        opened = list(pool.map(lambda _: ok(client.post(path, headers=token(normal))), range(2)))
    assert opened[0] == opened[1] and set(opened[0]) == {
        "id",
        "title",
        "body",
        "category",
        "starts_at",
        "ends_at",
    }
    assert ok(client.get(ADMIN))["items"][0]["readers"] == 1
    endpoint = ADMIN + "/" + draft["id"] + "/withdraw"
    request = {"request_key": str(uuid.uuid4()), "revision": 2, "reason": "发布内容待更正"}
    assert ok(client.post(endpoint, json=request)) == ok(client.post(endpoint, json=request))
    assert client.post(path, headers=token(normal)).status_code == 404
    assert not ok(client.get(USER))["items"]
    assert ok(client.get(ADMIN + "?state=withdrawn"))["items"][0]["readers"] == 1
    assert client.post(ADMIN, json=message(id=draft["id"], revision=3)).status_code == 409
    logs = ok(client.get(ROOT + "/audit?target_id=" + draft["id"]))
    assert logs["total"] == 3 and logs["items"][0]["target_name"] == data["title"]
    assert any(r["reason"] == request["reason"] for r in logs["items"])
    with sessions() as db:
        assert "PRIVATE" not in str(db.scalars(select(AuditLog.detail)).all())


def test_cursor_preserves_unseen_items_and_marking_only_affects_listed_ids(studio, monkeypatch):
    client, sessions, ids, _, normal = setup(studio)
    at = datetime(2026, 12, 19, tzinfo=UTC)
    monkeypatch.setattr(announcements, "now", lambda: at)
    with sessions.begin() as db:
        db.add_all(
            Announcement(
                title=str(i),
                body="test",
                category="general",
                starts_at=at,
                published_at=at,
                updated_by=ids["user"],
            )
            for i in range(105)
        )
    assert ok(client.get(USER + "/unread"))["unread"] == 100
    first = ok(client.get(USER + "?limit=25"))
    assert len(first["items"]) == 25 and first["more"]
    keys = [row["id"] for row in first["items"]]
    last = keys[-1]
    ok(
        client.post(
            ADMIN + "/" + last + "/withdraw",
            json={"request_key": str(uuid.uuid4()), "revision": 1, "reason": "expired"},
        )
    )
    second = ok(client.get(USER + "?before=" + last + "&limit=25"))
    assert len(second["items"]) == 25 and not set(keys).intersection(
        r["id"] for r in second["items"]
    )
    latest = ok(client.post(ADMIN, json=message()))
    for _ in range(2):
        ok(client.post(USER + "/read", json={"ids": keys}))
    assert ok(client.get(USER + "/unread"))["unread"] == 81
    assert ok(client.get(USER + "/unread", headers=token(normal)))["unread"] == 100
    assert client.post(USER + "/read", json={"ids": keys + [latest["id"]]}).status_code == 422
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(AnnouncementRead)) == 24
        assert not db.get(AnnouncementRead, (uuid.UUID(latest["id"]), ids["user"]))
