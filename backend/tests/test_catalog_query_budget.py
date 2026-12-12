"""Probe the exact catalogue read path shared by the workbench and the loop."""

# ruff: noqa: F811
import json
import uuid

from sqlalchemy import event

from app.models.generation import CreativeModel, ModelChannel, ProviderConfig
from app.modules.generation import service
from app.modules.harness.model_tools import Models, list_models
from app.modules.tools.contracts import ToolContext
from tests.test_harness_context import context
from tests.test_media_workflow import studio  # noqa: F401


def seed_catalog(db, project_id, size):
    for i in range(size):
        channel = ModelChannel(id=uuid.uuid4(), project_id=project_id, name=f"Channel {i}")
        profile = ProviderConfig(
            id=uuid.uuid4(),
            project_id=project_id,
            provider_name=f"channel_{i}",
            config={
                "protocol": "mock",
                "modality": "image",
                "channel_id": str(channel.id),
                "model": f"image-{i}",
                "max_reference_images": 0,
            },
        )
        route = {"profile_id": str(profile.id), "weight": 100, "priority": 1, "enabled": True}
        logical = CreativeModel(
            project_id=project_id,
            modality="image",
            name=f"Model {i}",
            definition={"routes": [route]},
        )
        db.add_all([channel, profile, logical])
    db.flush()


def test_batch_cost_and_public_capabilities(studio):
    client, sessions, ids = studio
    with sessions() as db:
        seed_catalog(db, uuid.UUID(ids["project"]), 40)
        db.commit()
    with sessions() as db:
        ctx = context(db, ids)
        queries = []
        project_id, user_id = ctx.project.id, ctx.user.id
        event.listen(db.connection(), "before_cursor_execute", lambda *a: queries.append(a[2]))
        providers = service.list_providers(db, project_id, user_id)
        catalog_cost = len(queries)
        queries.clear()
        tools = list_models(db, ctx, ToolContext(), Models(modality="image"))
        tool_cost = len(queries)
        print("SQL calls", catalog_cost, tool_cost)
        assert catalog_cost <= 7 and tool_cost <= 11
        assert len(providers) >= 80
        assert tools["total"] >= 40
        assert "Channel 0" not in json.dumps(tools)
    base = f"/api/v1/projects/{ids['project']}/providers"
    rows = client.get(base).json()
    model = next(m for m in rows if m["display_name"] == "Model 0")
    actual = client.get(base + "/" + model["provider_name"] + "/capabilities")
    assert actual.status_code == 200
    assert model["catalog_capabilities"] == actual.json()
    assert next(m for m in rows if m["provider_name"] == "channel_0")["config"][
        "hidden_from_catalog"
    ]


def test_atomic_profile_batch_and_logical_adoption_have_constant_read_cost(studio):
    from app.modules.generation import channels, model_catalog
    from tests.test_model_channels import setup

    client, sessions, ids = studio
    root, cid = setup(client, ids["project"])
    data = [
        channels.ModelIn(
            name=f"Text {i}",
            model=f"text-{i}",
            modality="text",
            protocol="cloud_llm",
            request_id=uuid.uuid4(),
            is_default=(i == 4 or i == 90),
        )
        for i in range(100)
    ]
    with sessions() as db:
        ctx = context(db, ids)
        queries = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: queries.append(a[2]))
        _, rows = channels.save_models(db, ctx, uuid.UUID(cid), data)
        assert len(rows) == 100
        assert [r.config["model"] for r in rows if r.config.get("is_default")] == ["text-90"]
        print("100 profiles", len(queries))
        assert len(queries) <= 7
        queries.clear()
        assert model_catalog.import_profiles(db, ctx) == {"imported": 100}
        print("100 routes", len(queries))
        assert len(queries) <= 8
        queries.clear()
        assert model_catalog.import_profiles(db, ctx) == {"imported": 0}
        assert len(queries) <= 4
        db.commit()
    path = root + "/model-channels/" + cid + "/models/batch"
    item = data[4].model_dump(mode="json")
    assert client.post(path, json={"models": [{**item, "model": "wrong"}]}).status_code == 409
    assert len(client.get(root + "/creative-models").json()) == 100


def test_text_routing_previews_intersect_tied_primaries_and_ignore_dangling_channels(studio):
    from app.modules.generation import model_catalog
    from tests.test_model_channels import add, setup

    client, sessions, ids = studio
    root, channel = setup(client, ids["project"])
    profiles = [
        add(
            client,
            root,
            channel,
            name=f"Text {n}",
            model=f"text-{n}",
            modality="text",
            protocol="cloud_llm",
            input_capabilities={"modalities": ["text", "image"], "max_images": n},
        )
        for n in (4, 2, 1)
    ]
    with sessions() as db:
        ctx = context(db, ids)
        model_catalog.save(
            db,
            ctx,
            model_catalog.CreativeModelIn(
                name="Ties",
                modality="text",
                routes=[
                    model_catalog.RouteIn(profile_id=p["id"], priority=2 if i < 2 else 1)
                    for i, p in enumerate(profiles)
                ],
            ),
        )
        db.add(
            ProviderConfig(
                project_id=ctx.project.id,
                provider_name="stale",
                config={"channel_id": "missing", "protocol": "mock", "modality": "image"},
            )
        )
        db.commit()
    with sessions() as db:
        result = list_models(db, context(db, ids), ToolContext(), Models())
        assert [m["name"] for m in result["models"]] == ["Ties"]
        assert result["models"][0]["input_capabilities"]["max_images"] == 2
        assert all(key not in json.dumps(result) for key in ("endpoint", "test-secret", "stale"))
