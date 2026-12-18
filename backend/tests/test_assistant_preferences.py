"""Account defaults, project exceptions, live private references and erasure."""

# ruff: noqa: F811
import uuid

from sqlalchemy import inspect, select

from alembic import command
from app.core.security import create_access_token
from app.models.conversation import ConversationMessage
from app.models.harness import ProductionRun
from app.models.identity import Membership, User
from app.modules.harness import kernel, memory, runtime, service
from tests.test_dialogue_recall import send
from tests.test_harness_context import context
from tests.test_harness_conversation import isolated_kernel  # noqa: F401
from tests.test_library_migrations import library_migration_schema  # noqa: F401
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def test_settings_scope_replay_and_revision(studio):
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    me, here = "/api/v1/me/assistant-settings", root + "/assistant-settings"
    defaults = client.get(me).json()
    assert defaults == client.get(here).json()
    assert not defaults["effective"]["allow_web"]
    assert not defaults["effective"]["auto_memory"]
    assert defaults["effective"]["use_memory"]
    data = dict(revision=0, options=dict(profile="auto", allow_web=True, auto_memory=True))
    assert client.put(me, json={**data, "options": {"automation": "continuous"}}).status_code == 422
    assert client.put(me, json=data).json()["personal"]["revision"] == 1
    assert client.put(me, json=data).json()["personal"]["revision"] == 1
    assert client.put(me, json={**data, "options": {}}).status_code == 409
    personal = client.get(here).json()
    assert personal["effective"]["allow_web"]
    override = dict(revision=0, options=dict(use_memory=False, allow_web=False))
    custom = client.put(here, json=override).json()
    assert custom["effective"]["profile"] == "auto"
    assert not custom["effective"]["use_memory"] and not custom["effective"]["allow_web"]
    assert client.get(me).json() == personal
    assert "assistant_overrides" not in client.get(root + "/members").text
    assert "assistant_defaults" not in client.get("/api/v1/me").text

    chat = post_ok(client, root + "/conversations", {})["id"]
    path = f"{root}/conversations/{chat}/messages"
    turn = dict(request_key=str(uuid.uuid4()), content="整理现在的对白", assistant_revision=[1, 0])
    assert client.post(path, json=turn).status_code == 409
    turn["assistant_revision"] = [1, 1]
    original = post_ok(client, path, turn)["messages"]
    assert "private_turn" not in original[0]["context"]
    with sessions() as db:
        assert db.get(ConversationMessage, uuid.UUID(original[0]["id"])).context["private_turn"]
    info = original[-1]["context"]["production"]
    assert not info["allow_web"] and not info["auto_memory"] and not info["use_memory"]
    assert info["profile"] == "auto"
    inherited = client.put(here, json={"revision": 1, "options": {}}).json()
    assert inherited["effective"] == personal["effective"]
    assert post_ok(client, path, turn)["messages"][-1]["id"] == original[-1]["id"]
    with sessions() as db:
        other = User(username="new", email="new@example.org", display_name="New")
        db.add(other)
        db.flush()
        db.add(Membership(project_id=uuid.UUID(ids["project"]), user_id=other.id, role="admin"))
        db.commit()
        alternate = {"Authorization": "Bearer " + create_access_token(str(other.id))}
    assert client.get(here, headers=alternate).json() == defaults
    assert client.put(here, headers=alternate, json=override).json()["project"]["revision"] == 1
    assert client.get(here).json() == inherited


def _finish(sessions, message, preference=None):
    with sessions() as db:
        run = db.scalar(select(ProductionRun).where(
            ProductionRun.context["dialogue"]["message_id"].astext == message["id"]
        ))
        run.engine = "mock"
        db.flush()
        ticket = service.claim(db, run.id)
        db.commit()
        packet = runtime.prepare(db, ticket)["packet"]
        db.commit()
        result = dict(kind="finish", message="收到。")
        if preference:
            result["continuity"] = {"preferences": [preference]}
        runtime.apply_action(db, ticket, kernel.ACTION.validate_python(result))
        db.commit()
        return packet, db.get(ConversationMessage, uuid.UUID(message["id"])).context


def test_cross_language_recall_and_pause_are_live(studio):
    client, sessions, ids = studio
    url = f"/api/v1/projects/{ids['project']}/production/memories"
    one = "每集片尾的乐器固定为大提琴。"
    user, _ = send(client, ids, one)
    _finish(sessions, user, dict(
        quote=one, subject="片尾", attribute="乐器",
        aliases=["BGM", "soundtrack", "配乐", "password", "https://example.com"],
    ))
    note, = client.get(url).json()
    assert note["source"]["ordinal"] == user["ordinal"]
    assert note["source"]["conversation_id"]
    assert note["aliases"] == ["BGM", "soundtrack", "配乐"] and note["automatic"]
    user, _ = send(client, ids, "Choose a soundtrack.")
    packet, context_data = _finish(sessions, user)
    match, = packet["personal_memory"]
    assert match["content"] == one and "aliases" not in match
    assert context_data["memory_refs"] == {note["id"]: 1}
    two = "每集片尾的乐器改成双簧管。"
    user, _ = send(client, ids, two)
    _finish(sessions, user, dict(
        quote=two, subject="片尾", attribute="乐器", aliases=["BGM"], replaces=note["id"],
    ))
    changed, = client.get(url).json()
    assert changed["id"] == note["id"] and changed["revision"] == 2
    change = dict(action="pause", request_key=str(uuid.uuid4()), id=note["id"], expected_revision=2)
    assert post_ok(client, url, change)["revision"] == 3
    assert post_ok(client, url, change)["revision"] == 3
    assert client.get(url).json()[0]["paused"]
    with sessions() as db:
        ctx = context(db, ids)
        assert not memory._ranked(db, ctx, None, "BGM", selected=[note["id"]])
        assert not memory._ranked(db, ctx, None, "双簧管", probe=True)
        assert not memory._ranked(db, ctx, None, "wind", search=True, related=["双簧管"])
        old = db.get(ConversationMessage, uuid.UUID(user["id"])).context
        assert old["exclude_recall"] and "memory_hint" not in old
    post_ok(client, url, {**change, "action": "resume", "request_key": str(uuid.uuid4()),
                          "expected_revision": 3})
    with sessions() as db:
        ctx = context(db, ids)
        assert memory._ranked(db, ctx, None, "BGM", probe=True)
        assert memory._ranked(db, ctx, None, "wind", search=True, related=["双簧管"])
        assert not memory._ranked(db, ctx, None, "soundtrack", probe=True)


def test_assistant_preferences_migration(library_migration_schema):
    connection, config, schema = library_migration_schema
    for revision, present in [
        ("0112_assistant_preferences", True),
        ("0111_dialogue_and_previews", False),
        ("head", True),
    ]:
        if present:
            command.upgrade(config, revision)
        else:
            command.downgrade(config, revision)
        for table, name in [
            ("user", "assistant_defaults"),
            ("membership", "assistant_overrides"),
            ("agent_memory", "retrieval"),
        ]:
            columns = inspect(connection).get_columns(table, schema=schema)
            assert (name in {c["name"] for c in columns}) is present


def test_manual_terms_and_browsing_respect_revocation(studio):
    from app.modules.tools.contracts import ToolContext

    client, sessions, ids = studio
    url = f"/api/v1/projects/{ids['project']}/production/memories"

    def data(i):
        return dict(
            action="save", title=f"选择 {i}", content=f"第 {i} 首片尾曲",
            aliases=[f"Song-{i}", "end credits"], request_key=str(uuid.uuid4()),
        )

    assert client.post(url, json={**data(0), "aliases": ["password=abcdefgh"]}).status_code == 422
    notes = [post_ok(client, url, data(i)) for i in range(7)]
    post_ok(client, url, dict(
        action="pause", id=notes[0]["id"], expected_revision=1, request_key=str(uuid.uuid4())
    ))
    post_ok(client, url, dict(
        action="forget", id=notes[1]["id"], expected_revision=1, request_key=str(uuid.uuid4())
    ))
    with sessions() as db:
        ctx = context(db, ids)
        context_ = ToolContext(input_context={"use_memory": True, "conversation_id": "chat"})
        page = memory.search(db, ctx, context_, memory.Search())
        assert len(page["matches"]) == page["next_offset"] == 4
        rest = memory.search(db, ctx, context_, memory.Search(offset=page["next_offset"]))
        assert set(page["matches"] + rest["matches"]) == {item["id"] for item in notes[2:]}
        assert "next_offset" not in rest and "片尾" not in str(page)
        assert not memory._ranked(db, ctx, None, "Song-0", probe=True)
        matches = memory._ranked(db, ctx, None, "Song-3")
        assert [hit["id"] for hit in matches] == [notes[3]["id"]]
    post_ok(client, url, {**data(3), "id": notes[3]["id"], "expected_revision": 1, "aliases": []})
    with sessions() as db:
        assert not memory._ranked(db, context(db, ids), None, "Song-3", probe=True)


def test_unrelated_replacement_does_not_destroy_old_choice(studio):
    client, sessions, ids = studio
    url = f"/api/v1/projects/{ids['project']}/production/memories"
    line = "以后片尾的乐器使用吉他。"
    user, _ = send(client, ids, line)
    _finish(sessions, user, dict(quote=line, subject="片尾", attribute="乐器", aliases=["画面"]))
    note, = client.get(url).json()
    other = "画面保持冷色。"
    user, _ = send(client, ids, other)
    packet, _ = _finish(sessions, user, dict(quote=other, replaces=note["id"]))
    assert packet["personal_memory"][0]["id"] == note["id"]
    assert client.get(url).json() == [note]
