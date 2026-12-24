"""Account and administrator model controls, using isolated PostgreSQL and mock adapters."""

# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import inspect, select

from alembic import command
from app.adapters.generation.mock import MockProvider
from app.core.errors import Forbidden
from app.core.security import create_access_token
from app.models.generation import CreativeModel
from app.models.identity import Membership, User
from app.modules.generation import channels, jobs, model_routing, service
from tests.test_creative_models import generate, group
from tests.test_library_migrations import library_migration_schema  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_model_channels import add, setup
from tests.test_platform_models import ROOT, admin, shared

MANAGE = "/creative-models/management"
PREFS = "/api/v1/me/model-preferences"


def project(ids):
    return f"/api/v1/projects/{ids['project']}"


def item(client, base, model):
    response = client.get(base + MANAGE)
    assert response.status_code == 200, response.text
    return next(row for row in response.json()["items"] if row["id"] == model["id"])


def change(client, base, model, action, status=200, **options):
    response = client.post(
        base + MANAGE,
        json={
            **{k: model[k] for k in ("source", "id", "revision")},
            "action": action,
            **options,
        },
    )
    assert response.status_code == status, response.text
    return response.json()


def visible(client, base):
    return [
        p
        for p in client.get(base + "/providers").json()
        if p["enabled"] and not p["config"].get("hidden_from_catalog")
    ]


def test_legacy_models_can_be_managed_before_and_after_channel_import(studio):
    client, _, ids = studio
    base = project(ids)
    types = {"gpt_image": "image", "openai_video": "video", "cloud_llm": "text"}
    for name, mode in types.items():
        response = client.put(
            base + "/providers",
            json={
                "provider_name": name,
                "kind": "llm" if mode == "text" else "generation",
                "endpoint": "https://old.example/v1",
                "token": "legacy-token",
                "config": {"model": "old-" + mode},
            },
        )
        assert response.status_code == 200, response.text

    previous = client.get(base + MANAGE).json()["items"][0]
    edited = client.put(
        base + "/providers",
        json={
            "provider_name": previous["provider"],
            "kind": "llm" if previous["modality"] == "text" else "generation",
            "endpoint": "https://old.example/v1",
            "config": {"model": "renamed", "revision": previous["revision"]},
        },
    )
    assert edited.status_code == 200, edited.text
    change(client, base, previous, "disable", 409)

    revision = 0
    for migrated in (False, True):
        models = client.get(base + MANAGE)
        assert "legacy-token" not in models.text and "old.example" not in models.text
        assert {r["provider"]: r["modality"] for r in models.json()["items"]} == types
        for row in models.json()["items"]:
            assert bool(row["channel_id"]) == migrated
            change(client, base, row, "disable")
            prefs = client.get(PREFS, params={"project_id": ids["project"]}).json()["items"]
            assert row["provider"] not in {p["provider_name"] for p in prefs}
            change(client, base, item(client, base, row), "enable")
            change(client, base, item(client, base, row), "default")
            body = {
                "project_id": ids["project"],
                "provider": row["provider"],
                "action": "default",
                "revision": revision,
            }
            result = client.post(PREFS, json=body)
            assert result.status_code == 200, result.text
            revision = result.json()["revision"]
        assert all(r["is_default"] for r in client.get(base + MANAGE).json()["items"])
        prefs = client.get(PREFS, params={"project_id": ids["project"]}).json()["items"]
        assert {p["provider_name"]: p["config"].get("modality", "text") for p in prefs} == types
        assert {p["display_name"] for p in prefs} == {m["name"] for m in models.json()["items"]}
        assert all(p["config"].get("personal_default") for p in prefs)
        assert all(p["config"].get("personal_default") for p in visible(client, base))
        if not migrated:
            before_import = item(client, base, models.json()["items"][0])
            assert client.post(base + "/model-channels/import-legacy").json()["imported"] == 3
            change(client, base, before_import, "disable", 409)


def test_manage_toggles_and_defaults_without_route_or_connection_writes(studio):
    client, sessions, ids = studio
    cid = shared(client, sessions, ids)
    first = add(client, ROOT, cid, protocol="mock")
    second = add(client, ROOT, cid, model="image-two", protocol="mock")
    initial = item(client, ROOT, first)
    assert initial["available"] and "shared.example" not in str(initial)
    change(client, ROOT, initial, "default")
    change(client, ROOT, initial, "disable", 409)
    assert item(client, ROOT, first)["is_default"]
    change(client, ROOT, item(client, ROOT, second), "default")
    assert not item(client, ROOT, first)["is_default"]
    assert item(client, ROOT, second)["is_default"]
    assert not client.get(ROOT + "/creative-models").json()
    change(client, ROOT, item(client, ROOT, second), "disable")
    off = item(client, ROOT, second)
    assert not off["is_default"] and not off["enabled"]
    change(client, ROOT, off, "default", 422)
    assert second["provider_name"] not in str(client.get(PREFS).json())
    change(client, ROOT, off, "enable")
    assert item(client, ROOT, second)["available"]
    change(client, project(ids), initial, "enable", 404)
    admin(sessions, ids, False)
    assert client.get(ROOT + MANAGE).status_code == 403
    change(client, ROOT, initial, "enable", 403)


def test_routed_model_never_exposes_a_disabled_or_private_transport(studio):
    client, sessions, ids = studio
    cid = shared(client, sessions, ids)
    profile = add(client, ROOT, cid, protocol="mock")
    logical = group(client, ROOT, [profile], is_default=True)
    path = project(ids)
    assert len(client.get(ROOT + MANAGE).json()["items"]) == 1
    routed = item(client, ROOT, logical)
    assert routed["routes"][0]["id"] == profile["id"]
    change(client, ROOT, routed, "disable")
    assert not visible(client, path)
    assert (
        client.get(path + "/providers/" + profile["provider_name"] + "/capabilities").status_code
        == 403
    )
    change(client, ROOT, item(client, ROOT, logical), "enable")
    change(client, ROOT, item(client, ROOT, logical), "audience", audience={"mode": "internal"})
    assert visible(client, path)[0]["id"] == logical["id"]
    admin(sessions, ids, False)
    assert not client.get(path + "/providers").json()
    assert not client.get(PREFS).json()["items"]
    for row in (logical, profile):
        name = row["provider_name"]
        assert client.get(path + f"/providers/{name}/capabilities").status_code == 403
        with sessions() as db, pytest.raises(Forbidden):
            model_routing.quote_providers(db, uuid.UUID(ids["project"]), ids["user"], [name])
    admin(sessions, ids)
    change(
        client,
        ROOT,
        item(client, ROOT, logical),
        "audience",
        audience={"mode": "selected", "users": [str(ids["user"])]},
    )
    admin(sessions, ids, False)
    public = client.get(path + "/providers")
    assert logical["provider_name"] in public.text and str(ids["user"]) not in public.text
    assert not client.get(ROOT + MANAGE).is_success


def test_account_choice_across_projects_and_guard_against_stale_or_hidden_models(studio):
    client, sessions, ids = studio
    cid = shared(client, sessions, ids)
    profile = add(client, ROOT, cid, protocol="mock")
    other = add(client, ROOT, cid, protocol="mock", model="image-two")
    change(client, ROOT, item(client, ROOT, profile), "default")
    admin(sessions, ids, False)
    path = project(ids)
    root, local = setup(client, ids["project"])
    own = add(client, root, local, protocol="mock")
    assert client.get(PREFS, params={"project_id": ids["other"]}).status_code == 403
    assert len(client.get(PREFS).json()["items"]) == 2
    assert len(client.get(PREFS, params={"project_id": ids["project"]}).json()["items"]) == 3
    body = {"provider": other["provider_name"], "action": "default", "revision": 0}
    assert client.post(PREFS, json={**body, "provider": own["provider_name"]}).status_code == 403
    assert client.post(PREFS, json=body).status_code == 200
    assert client.post(PREFS, json=body).status_code == 409
    assert [x["id"] for x in visible(client, path) if x["config"]["is_default"]] == [other["id"]]
    assert client.post(PREFS, json={**body, "revision": 1, "action": "disable"}).is_success
    assert other["provider_name"] not in str(client.get(path + "/providers").json())
    assert [x["id"] for x in visible(client, path) if x["config"]["is_default"]] == [profile["id"]]
    assert (
        client.get(path + "/providers/" + other["provider_name"] + "/capabilities").status_code
        == 403
    )
    assert other["provider_name"] in client.get(PREFS).text
    with sessions.begin() as db:
        user = User(username="new-test-user", display_name="Other", email="model2@example.invalid")
        db.add(user)
        db.flush()
        db.add(Membership(user_id=user.id, project_id=ids["project"], role="viewer"))
        token = create_access_token(str(user.id))
    before = client.headers["Authorization"]
    client.headers["Authorization"] = f"Bearer {token}"
    assert other["provider_name"] in str(visible(client, path))
    assert client.post(PREFS, json=body).is_success
    assert client.get(path + MANAGE).status_code == 403
    client.headers["Authorization"] = before
    assert client.post(PREFS, json={**body, "revision": 2, "action": "enable"}).is_success
    assert len(visible(client, path)) == 3


def test_text_preference_and_permission_are_enforced_on_implicit_and_explicit_use(studio):
    client, sessions, ids = studio
    cid = shared(client, sessions, ids)
    opts = {"modality": "text", "protocol": "cloud_llm"}
    hidden = add(
        client,
        ROOT,
        cid,
        model="restricted",
        is_default=True,
        audience={"mode": "internal"},
        **opts,
    )
    first = add(client, ROOT, cid, model="first", **opts)
    second = add(client, ROOT, cid, model="second", **opts)
    admin(sessions, ids, False)
    assert hidden["provider_name"] not in client.get(PREFS).text
    with sessions() as db:
        assert (
            channels.llm_config(db, ids["project"], ids["user"]).provider_name
            == first["provider_name"]
        )
        with pytest.raises(Forbidden):
            channels.selected_llm(db, ids["project"], hidden["provider_name"], ids["user"])
    body = {"provider": second["provider_name"], "action": "default", "revision": 0}
    assert client.post(PREFS, json=body).is_success
    with sessions() as db:
        assert (
            channels.llm_config(db, ids["project"], ids["user"]).provider_name
            == second["provider_name"]
        )
        assert not db.scalar(select(CreativeModel))
    assert client.post(PREFS, json={**body, "revision": 1, "action": "disable"}).is_success
    with sessions() as db, pytest.raises(Forbidden):
        channels.selected_llm(db, ids["project"], second["provider_name"], ids["user"])


def test_new_model_preferences_are_optional_and_migration_is_reversible(library_migration_schema):
    conn, config, schema = library_migration_schema
    command.upgrade(config, "0115_connected_apps")
    fields = {
        "user": "model_preferences",
        "provider_config": "audience",
        "creative_model": "audience",
    }
    command.upgrade(config, "0116_model_preferences")
    for table, field in fields.items():
        columns = {c["name"]: c for c in inspect(conn).get_columns(table, schema=schema)}
        assert columns[field]["nullable"]
    command.downgrade(config, "0115_connected_apps")
    for table, field in fields.items():
        assert field not in {c["name"] for c in inspect(conn).get_columns(table, schema=schema)}


def test_advanced_and_simple_default_controls_use_the_same_scope(studio):
    client, sessions, ids = studio
    root, cid = setup(client, ids["project"])
    text = {"modality": "text", "protocol": "cloud_llm"}
    raw = add(client, root, cid, model="text-a", is_default=True, **text)
    other = add(client, root, cid, model="text-b", **text)
    model = group(client, root, [other], modality="text", is_default=True)
    assert not item(client, root, raw)["is_default"]
    assert item(client, root, model)["is_default"]
    new = add(client, root, cid, model="text-c", is_default=True, **text)
    assert not item(client, root, model)["is_default"]
    assert item(client, root, new)["is_default"]
    change(client, root, item(client, root, model), "default")
    assert [p["id"] for p in visible(client, root) if p["config"]["is_default"]] == [model["id"]]
    with sessions() as db:
        assert channels.llm_config(db, ids["project"], ids["user"]).id == uuid.UUID(other["id"])


@pytest.mark.parametrize("routed", [True, False])
def test_access_revoked_after_queuing_denies_new_submissions_but_keeps_receipt_lookup(
    studio, monkeypatch, routed
):
    client, sessions, ids = studio
    cid = shared(client, sessions, ids)
    profile = add(client, ROOT, cid, protocol="mock")
    model = group(client, ROOT, [profile]) if routed else profile
    base = project(ids)

    def defer(db, job):
        db.commit()
        return job

    monkeypatch.setattr(jobs, "dispatch", defer)
    monkeypatch.setattr(MockProvider, "submit", lambda *_: pytest.fail("Unexpected submission"))
    pending = generate(client, base, ids, model)
    assert pending["status"] == "pending"
    change(client, ROOT, item(client, ROOT, model), "audience", audience={"mode": "internal"})
    admin(sessions, ids, False)
    with sessions() as db:
        jobs.execute(db, uuid.UUID(pending["id"]))
    job = client.get(base + "/jobs/" + pending["id"]).json()
    assert job["status"] == "failed" and not job.get("external_job_id")
    with sessions() as db:
        args = (db, ids["project"], model["provider_name"], job["input_snapshot"], ids["user"])
        with pytest.raises(Forbidden):
            service._provider_instance(*args)
        assert service._provider_instance(*args, receipt_only=True)


def test_project_member_catalog_omits_disabled_profiles_and_private_transport_ids(studio):
    client, sessions, ids = studio
    cid = shared(client, sessions, ids)
    add(client, ROOT, cid, protocol="mock", enabled=False)
    second = add(client, ROOT, cid, protocol="mock", model="other")
    logical = group(client, ROOT, [second])
    with sessions.begin() as db:
        member = User(
            username="reader-models", display_name="Reader", email="reader@example.invalid"
        )
        db.add(member)
        db.flush()
        db.add(Membership(user_id=member.id, project_id=ids["project"], role="viewer"))
        token = create_access_token(str(member.id))
    client.headers["Authorization"] = f"Bearer {token}"
    root = project(ids)
    assert [p["id"] for p in client.get(root + "/providers").json()] == [logical["id"]]
    name = logical["provider_name"]
    body = {"provider": name, "action": "disable", "revision": 0}
    assert client.post(PREFS, json=body).is_success
    alt = "creative_" + str(logical["id"])
    for alias in (name, alt, second["provider_name"]):
        assert client.get(root + f"/providers/{alias}/capabilities").status_code == 403
    assert not client.get(root + "/providers").json()


def test_account_project_and_platform_text_precedence_matches_the_composer(studio):
    client, sessions, ids = studio
    cid = shared(client, sessions, ids)
    opts = {"modality": "text", "protocol": "cloud_llm"}
    platform = add(client, ROOT, cid, model="global-text", is_default=True, **opts)
    alternate = add(client, ROOT, cid, model="other-text", **opts)
    root, local = setup(client, ids["project"])
    project_text = add(client, root, local, model="project-text", **opts)

    def selected(expected):
        defaults = [p["id"] for p in visible(client, root) if p["config"].get("is_default")]
        assert defaults == [expected["id"]]
        with sessions() as db:
            active = channels.llm_config(db, ids["project"], ids["user"])
            assert active.provider_name == expected["provider_name"]

    selected(platform)
    change(client, root, item(client, root, project_text), "default")
    selected(project_text)
    body = {"provider": alternate["provider_name"], "revision": 0, "action": "default"}
    assert client.post(PREFS, json=body).is_success
    selected(alternate)
    body.update(provider=project_text["provider_name"], revision=1, project_id=ids["project"])
    assert client.post(PREFS, json=body).is_success
    selected(project_text)
    assert client.post(PREFS, json={**body, "action": "disable", "revision": 2}).is_success
    selected(alternate)
    with sessions() as db, pytest.raises(Forbidden):
        channels.selected_llm(db, ids["project"], project_text["provider_name"], ids["user"])
    change(client, ROOT, item(client, ROOT, alternate), "disable")
    selected(platform)


def test_activation_validates_draft_and_does_not_disclose_bailian_workspace(studio):
    client, sessions, ids = studio
    admin(sessions, ids)
    response = client.post(
        ROOT + "/model-channels",
        json={
            "name": "Alibaba Cloud",
            "endpoint": "https://dashscope.aliyuncs.com/api/v1",
            "token": "test-dummy",
        },
    )
    assert response.is_success, response.text
    cid = response.json()["id"]
    opts = {"modality": "video", "protocol": "happywan_video"}
    draft = add(client, ROOT, cid, name="happywan", model="happywan", enabled=False, **opts)
    change(client, ROOT, item(client, ROOT, draft), "enable", 422)
    assert not item(client, ROOT, draft)["enabled"]
    model = add(
        client,
        ROOT,
        cid,
        name="happywan-prime",
        model="happywan-prime",
        workspace_id="ws-qa-only",
        **opts,
    )
    change(client, ROOT, item(client, ROOT, model), "disable")
    change(client, ROOT, item(client, ROOT, model), "enable")
    result = client.get(PREFS)
    assert result.is_success and "ws-qa-only" not in result.text and "test-dummy" not in result.text
    assert len(result.json()["items"]) == 1
    config = result.json()["items"][0]["config"]
    assert config["brand"] == "bailian" and config["scope"] == "platform"


def test_platform_legacy_names_respect_routing_price_and_every_access_check(studio):
    client, sessions, ids = studio
    cid = shared(client, sessions, ids)
    simple, priced, first, second = [
        add(client, ROOT, cid, model=name, protocol="mock")
        for name in ("legacy", "priced", "first", "second")
    ]
    plain = group(client, ROOT, [simple], name="Legacy")
    group(
        client,
        ROOT,
        [priced],
        name="Unified",
        price_policy="unified",
        price={"mode": "per_request", "amount": "10"},
    )
    group(client, ROOT, [first, second], name="Failover")
    root = project(ids)
    assert {r["id"] for r in visible(client, root)}.isdisjoint(
        {p["id"] for p in (simple, priced, first, second)}
    )

    def quote(*rows):
        with sessions() as db:
            return model_routing.quote_providers(
                db, ids["project"], ids["user"], [r["provider_name"] for r in rows]
            )

    assert len(quote(simple, plain)) == 2
    for row in (priced, first, second):
        with pytest.raises(Forbidden):
            quote(row)
    assert client.post(
        PREFS,
        json={"provider": plain["provider_name"], "action": "disable", "revision": 0},
    ).is_success
    for row in (plain, simple):
        with pytest.raises(Forbidden):
            quote(row)
    assert client.post(
        PREFS,
        json={"provider": plain["provider_name"], "action": "enable", "revision": 1},
    ).is_success
    change(client, ROOT, item(client, ROOT, plain), "audience", audience={"mode": "internal"})
    admin(sessions, ids, False)
    for row in (plain, simple):
        with pytest.raises(Forbidden):
            quote(row)
