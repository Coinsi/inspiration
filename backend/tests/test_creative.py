"""Cross-account, publication and immutable selection regressions."""

# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import func, inspect, select, text

from alembic import command
from app.core.errors import NotFound
from app.models.creative import Collection, Edition, Resource
from app.models.harness import ProductionRun, ProductionTask
from app.models.prompt import Prompt
from app.modules.skill.schemas import SkillUse
from app.modules.skill.service import selected_versions
from tests.test_agent_authoring import Author
from tests.test_announcements import ok
from tests.test_library_migrations import library_migration_schema  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_platform_admin import setup, token

API = "/api/v1/creative"
ADMIN = "/api/v1/admin/creative"


def test_new_catalogue_migration_and_rollback(library_migration_schema):
    conn, config, schema = library_migration_schema
    command.upgrade(config, "0107_creative")
    assert conn.scalar(text("SELECT count(*) FROM creative_resource WHERE official")) == 8
    assert conn.scalar(text("SELECT count(*) FROM creative_edition WHERE approved")) == 8
    command.downgrade(config, "0106_announcements")
    assert not inspect(conn).has_table("creative_resource", schema=schema)
    assert inspect(conn).has_table("platform_announcement", schema=schema)
    command.upgrade(config, "0107_creative")


def document(kind="skill", body="蓝色的渡船", **fields):
    return {"kind": kind, "body": body, "title": "渡口", "description": "布置场景", **fields}


def create(client, actor, draft):
    data = {"request_key": str(uuid.uuid4()), "draft": draft}
    result = ok(client.post(API, json=data, headers=token(actor)))
    assert result == ok(client.post(API, json=data, headers=token(actor)))
    return result["id"]


def act(client, actor, ident, action, revision=1, *, mode="manage"):
    args = {"revision": revision, "action": action}
    if mode == "review":
        current = ok(client.get(f"{ADMIN}/{ident}?revision={revision}", headers=token(actor)))
        args.update(
            request_key=str(uuid.uuid4()),
            expected_at=current[
                "submitted_at" if action in {"approve", "reject"} else "published_at"
            ],
        )
        response = ok(client.post(f"{ADMIN}/{ident}", json=args, headers=token(actor)))
        assert ok(client.post(f"{ADMIN}/{ident}", json=args, headers=token(actor))) == response
        return response
    if mode == "manage":
        args["request_key"] = str(uuid.uuid4())
    return ok(client.post(f"{API}/{ident}/{mode}", json=args, headers=token(actor)))


def test_review_isolation_edition_pins_and_short_pages(studio):
    client, sessions, ids, admin, author = setup(studio)
    ident = create(client, author, document())
    detail = f"{API}/{ident}"
    reader = ids["user"]
    page = lambda: ok(client.get(API, headers=token(reader)))["items"]  # noqa: E731
    selection = [SkillUse(id=ident, revision=1)]
    assert not page()
    with sessions() as db:
        with pytest.raises(NotFound):
            selected_versions(db, ids["project"], selection, actor_id=reader)
    assert client.get(f"{ADMIN}/{ident}?revision=1", headers=token(admin)).status_code == 404
    act(client, author, ident, "submit")
    assert not page()
    assert client.get(ADMIN, headers=token(author)).status_code == 403
    assert ok(client.get(ADMIN, headers=token(admin)))["items"][0]["title"] == "渡口"
    assert client.get(detail + "?revision=1", headers=token(admin)).status_code == 404
    assert (
        ok(client.get(f"{ADMIN}/{ident}?revision=1", headers=token(admin)))["body"] == "蓝色的渡船"
    )
    ok(
        client.put(
            detail, json={"revision": 1, "draft": document(body="私人改动")}, headers=token(author)
        )
    )
    assert client.get(f"{ADMIN}/{ident}?revision=2", headers=token(admin)).status_code == 404
    act(client, admin, ident, "approve", mode="review")
    (entry,) = page()
    assert entry["revision"] == 1 and "body" not in entry and "latest" not in entry
    assert client.get(detail + "?revision=2", headers=token(reader)).status_code == 404
    for operation in ("save", "favorite", "favorite", "enable", "use", "use", "helpful"):
        act(client, reader, ident, operation, mode="collection")
    act(client, author, ident, "submit", 2)
    act(client, admin, ident, "approve", 2, mode="review")
    (latest,) = page()
    assert (
        latest["revision"] == 2
        and latest["favorites"] == latest["helpful"] == latest["used_by"] == 1
    )
    assert (
        ok(client.get(API + "?shelf=library&q=场景", headers=token(reader)))["items"][0]["revision"]
        == 1
    )
    with sessions() as db:
        frozen = selected_versions(db, ids["project"], selection, actor_id=reader)
        assert frozen[0]["instructions"] == "蓝色的渡船"
        assert db.scalar(select(func.count()).select_from(Resource)) == 1
        assert db.scalar(select(func.count()).select_from(Edition)) == 2
        assert db.scalar(select(func.count()).select_from(Collection)) == 1
    act(client, author, ident, "unlist", 2)
    assert not page()
    assert client.get(detail + "?revision=1", headers=token(reader)).status_code == 404
    with sessions() as db:
        with pytest.raises(NotFound):
            selected_versions(db, ids["project"], selection, actor_id=reader)


def test_shared_link_does_not_make_a_private_draft_public(studio):
    client, _, _, receiver, author = setup(studio)
    ident = create(client, author, document("fragment"))
    link = act(client, author, ident, "share")["token"]

    def read(key):
        return client.post(API + "/shared", json={"token": key}, headers=token(receiver))

    assert ok(read(link))["body"] == "蓝色的渡船"
    assert client.get(f"{API}/{ident}?revision=1", headers=token(receiver)).status_code == 404
    ok(
        client.put(
            f"{API}/{ident}",
            json={"revision": 1, "draft": document("fragment", "新内容")},
            headers=token(author),
        )
    )
    assert ok(read(link))["body"] == "蓝色的渡船"
    new = act(client, author, ident, "share", 2)["token"]
    assert read(link).status_code == 404 and ok(read(new))["body"] == "新内容"
    act(client, author, ident, "revoke", 2)
    assert read(new).status_code == 404


@pytest.mark.parametrize("kind", ["skill", "fragment", "prompt"])
def test_project_copy_requires_explicit_upgrade_and_preserves_local_edit(studio, kind):
    client, sessions, ids, _, other = setup(studio)
    actor = ids["user"]
    ident = create(client, actor, document(kind))
    url = f"/api/v1/projects/{ids['project']}/creative/{ident}"

    def install(rev=1, **extra):
        return client.post(url, json={"revision": rev, **extra}, headers=token(actor))

    assert client.post(url, json={"revision": 1}, headers=token(other)).status_code in (403, 404)
    first = ok(install())
    assert ok(install()) == first
    ok(
        client.put(
            f"{API}/{ident}",
            json={"revision": 1, "draft": document(kind, "V2")},
            headers=token(actor),
        )
    )
    assert install(2).status_code == 409
    assert ok(client.get(url + "?revision=2", headers=token(actor))) == first
    if kind == "prompt":
        with sessions.begin() as db:
            db.get(Prompt, first["local_id"]).positive = "我自己的版本"
        assert install(2, upgrade_from=1).status_code == 409
        with sessions() as db:
            assert db.get(Prompt, first["local_id"]).positive == "我自己的版本"
    else:
        assert ok(install(2, upgrade_from=1)) == {**first, "revision": 2}


def test_extraction_is_a_visible_suggestion_without_a_write(studio, monkeypatch):
    from app.models.conversation import Conversation, ConversationMessage
    from app.modules.conversation.service import conversation_detail

    author = Author(studio, monkeypatch, content="把刚才用到的方法提炼为个人技能")
    suggestion = {"kind": "skill", "title": "场景连续性", "description": "切换机位之前检查"}
    answer = "在每次切换前记录机位、道具状态和人物动作，标出不连续处。"
    author.action(kind="finish", intent="draft", message=answer, library_draft=suggestion)
    with author.sessions() as db:
        row = db.get(ConversationMessage, author.message_id)
        assert row.content == answer
        assert row.context["production"]["library_draft"] == suggestion
        current = conversation_detail(db, db.get(Conversation, row.conversation_id))
        assert current["messages"][-1]["context"]["production"]["library_draft"] == suggestion
        assert not db.scalar(select(Resource.id))
        assert not db.scalar(select(Collection.resource_id))


def test_auto_skill_only_enabled_and_frozen(studio, monkeypatch):
    client, sessions, ids = studio
    ident = create(client, ids["user"], document())
    create(client, ids["user"], document(title="不要自动读"))
    author = Author(studio, monkeypatch)
    with sessions() as db:
        assert not db.get(ProductionRun, author.run_id).context.get("optional_skills")
    act(client, ids["user"], ident, "enable", mode="collection")
    author = Author(studio, monkeypatch)
    ok(
        client.put(
            f"{API}/{ident}",
            json={"revision": 1, "draft": document(body="新内容")},
            headers=token(ids["user"]),
        )
    )
    author.action(kind="tool", tool="capabilities.discover", arguments={"names": ["skill.load"]})
    assert [s["id"] for s in author.packets[-1]["skills"]] == [ident]
    task_id = author.action(kind="tool", tool="skill.load", arguments={"id": ident})
    with sessions() as db:
        task = db.get(ProductionTask, task_id)
        assert task.state.get("matched_skills") == [{"id": ident, "revision": 1, "name": "渡口"}], (
            task.error
        )
        assert (
            db.get(ProductionRun, author.run_id).context["optional_skills"][0]["instructions"]
            == "蓝色的渡船"
        )


def test_exposure_filters_and_self_review(studio):
    client, _, _, admin, _ = setup(studio)
    resource = create(client, admin, document(body="github_pat_" + "x" * 25))
    for op in ["submit", "share"]:
        assert (
            client.post(
                f"{API}/{resource}/manage",
                json={"revision": 1, "action": op, "request_key": str(uuid.uuid4())},
                headers=token(admin),
            ).status_code
            == 409
        )
    item = create(client, admin, document())
    act(client, admin, item, "submit")
    assert (
        client.post(
            f"{ADMIN}/{item}",
            json={
                "revision": 1,
                "action": "approve",
                "request_key": str(uuid.uuid4()),
                "expected_at": "2026-01-10T00:00:00Z",
            },
            headers=token(admin),
        ).status_code
        == 403
    )


def test_replayed_commands_cannot_republish_or_revive_links(studio):
    client, _, _, admin, owner = setup(studio)
    item = create(client, owner, document())
    path = f"{API}/{item}/manage"
    payload = {"revision": 1, "request_key": str(uuid.uuid4()), "action": "share"}
    secret = ok(client.post(path, json=payload, headers=token(owner)))
    assert ok(client.post(path, json=payload, headers=token(owner))) == secret
    act(client, owner, item, "revoke")
    assert client.post(path, json=payload, headers=token(owner)).status_code == 409
    assert (
        client.post(
            f"{API}/shared", json={"token": secret["token"]}, headers=token(admin)
        ).status_code
        == 404
    )
    act(client, owner, item, "submit")
    old = ok(client.get(f"{ADMIN}/{item}?revision=1", headers=token(admin)))
    act(client, owner, item, "withdraw")
    act(client, owner, item, "submit")
    stale = {
        "revision": 1,
        "request_key": str(uuid.uuid4()),
        "action": "approve",
        "expected_at": old["submitted_at"],
    }
    assert client.post(f"{ADMIN}/{item}", json=stale, headers=token(admin)).status_code == 409
    act(client, admin, item, "approve", mode="review")
    act(client, admin, item, "enable", mode="collection")
    act(client, owner, item, "archive")
    assert len(ok(client.get(API + "?shelf=archived", headers=token(owner)))["items"]) == 1
    act(client, owner, item, "restore")
    act(client, owner, item, "submit")
    act(client, admin, item, "approve", mode="review")
    assert not ok(client.get(API + "?shelf=enabled", headers=token(admin)))["items"]


def test_block_credentials_in_a_json_example(studio):
    client, _, ids = studio
    item = create(client, ids["user"], document(body='示例 {"api_key": "private-token-data"}'))
    assert (
        client.post(
            f"{API}/{item}/manage",
            json={"revision": 1, "action": "submit", "request_key": str(uuid.uuid4())},
            headers=token(ids["user"]),
        ).status_code
        == 409
    )
