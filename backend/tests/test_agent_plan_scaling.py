"""Bound query counts for mixed, fully authorized multi-shot chat plans."""

# ruff: noqa: F811
import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import func, select, update

from app.core.errors import CapabilityUnsupported, NotFound, QuotaExceeded
from app.models.generation import CreativeModel, GenerationJob
from app.models.narrative import Scene
from app.models.shot import Shot
from app.modules.harness import plan_contracts, schemas, service
from tests.test_creative_models import group
from tests.test_harness_context import context
from tests.test_harness_plan_contracts import run, source
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_model_channels import add, setup
from tests.test_production_scaling import queries


def test_shot_grants_and_preflight_read_ids_only_once(studio):
    _, sessions, ids = studio
    with sessions() as db:
        scene = db.scalar(select(Scene))
        shots = [
            Shot(
                project_id=scene.project_id,
                scene_id=scene.id,
                ordinal=i,
                code=f"SH-{i}",
                title=str(i),
                description="detail" * 1000,
            )
            for i in range(2, 64)
        ]
        db.add_all(shots)
        db.flush()
        scope = [
            {"target_type": "script", "target_id": str(scene.script_id)},
            {"target_type": "scene", "target_id": str(scene.id)},
            *[{"target_type": "shot", "target_id": str(s.id)} for s in shots],
        ]
        db.commit()
    with sessions() as db:
        ctx = context(db, ids)
        request = schemas.Create(
            request_key=uuid.uuid4(), goal="整理所有镜头", scope=scope, engine="mock"
        )
        with queries(db) as creation:
            rid = service.create(db, ctx, request)["id"]
        print("64 targets at creation", len(creation))
        current = service.get_run(db, ctx, rid)
        plan = schemas.Plan(
            summary="核对每个条目",
            tasks=[
                schemas.TaskSpec(
                    key=f"node{i}",
                    goal="修改标题",
                    kind="tool",
                    expected_output="candidate",
                    tool="object.propose_edit",
                    arguments={
                        **target,
                        "summary": "标题",
                        "ops": [{"op": "set_title", "text": "海港"}]
                        if i == 0
                        else [{"op": "set_field", "field": "title", "value": "海港"}],
                    },
                )
                for i, target in enumerate(scope)
            ],
        )
        with queries(db) as review:
            frozen = plan_contracts.validate_plan(db, ctx, current, plan)
        print("64 scoped actions", len(review))
        assert len(frozen) == len(scope)
        for statements in (creation, review):
            assert len(statements) <= 14
            # SQLAlchemy's schema translation qualifies each table name differently.
            scoped = [s for s in statements if "shot.id" in s and "shot.project_id" in s]
            assert len(scoped) == 1, statements
            assert "content_blocks" not in scoped[0] and "storyboard" not in scoped[0]
        db.execute(update(Shot).values(deleted_at=datetime.now(UTC)))
        with pytest.raises(NotFound):
            plan_contracts.validate_plan(db, ctx, current, plan)
        with pytest.raises(NotFound):
            service.create(db, ctx, request.model_copy(update={"request_key": uuid.uuid4()}))
        # A project transfer invalidates a matching ID even if it is still in the session.
        db.execute(update(Shot).values(deleted_at=None, project_id=ids["other"]))
        with pytest.raises(NotFound):
            plan_contracts.validate_plan(db, ctx, current, plan)


def test_many_routed_quotes_keep_individual_prices_and_source_pins(studio):
    client, sessions, ids = studio
    profiles = []
    for i in range(2):
        root, cid = setup(client, ids["project"], name=f"route{i}")
        profiles.append(
            add(
                client,
                root,
                cid,
                model=f"image-{i}",
                max_reference_images=2,
                price={"mode": "per_request", "amount": 1.25},
            )
        )
    selected = group(client, root, profiles)
    with sessions() as db:
        ctx = context(db, ids)
        current = run(ids, effects=["read", "generate"], budget_points=120)
        inputs = [source(db, ids)[0] for _ in range(3)]
        wanted = [inputs[i % 3] for i in range(48)]
        plan = schemas.Plan(
            summary="批量生成",
            tasks=[
                schemas.TaskSpec(
                    key=f"scene{i}",
                    kind="tool",
                    goal="制作",
                    tool="media.generate",
                    arguments={
                        "provider": selected["provider_name"],
                        "count": 1 + i % 3,
                        "prompt": f"Shot {i}",
                        "references": [{"generation_id": str(item.id)}],
                    },
                    expected_output="artifact",
                )
                for i, item in enumerate(wanted)
            ],
        )
        with queries(db) as statements:
            frozen = plan_contracts.validate_plan(db, ctx, current, plan)
        print("48 routed estimates with references", len(statements))
        original = current.policy
        current.policy = {**original, "budget_points": 0, "effects": ["read"]}
        db.flush()
        with queries(db) as proposed:
            summary = plan_contracts.proposal_estimate(db, ctx, current, plan)
        assert len(proposed) <= 12
        assert summary["count"] == 48 and summary["minimum_budget"] == 120
        assert summary["items"][:3] == [
            {"key": "scene0", "points": "1.25"}, {"key": "scene1", "points": "2.5"},
            {"key": "scene2", "points": "3.75"},
        ]
        assert current.policy["budget_points"] == 0 and current.policy["effects"] == ["read"]
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == len(inputs)
        current.policy = original
        db.flush()
        for i, item in enumerate(wanted):
            contract = frozen[f"scene{i}"]
            assert contract["references"][0]["id"] == str(item.id)
            assert contract["references"][0]["expected_blob_hash"] == item.output_blob_hash
            assert contract["preflight"]["estimated_points"] == 1.25 * (1 + i % 3)
            assert contract["arguments"]["prompt"] == f"Shot {i}"
        assert len(statements) <= 24
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == len(inputs)
        current.policy["budget_points"] = 119
        with pytest.raises(QuotaExceeded):
            plan_contracts.validate_plan(db, ctx, current, plan)
        db.execute(update(CreativeModel).values(enabled=False))
        assert plan_contracts.proposal_estimate(db, ctx, current, plan) == {
            "status": "unavailable", "count": 48,
        }
        with pytest.raises(CapabilityUnsupported):
            plan_contracts.validate_plan(db, ctx, current, plan)


def test_plan_quotes_isolate_personal_project_and_platform_models(studio, monkeypatch):
    from app.modules.generation import model_routing, personal, workbench
    from app.modules.generation import service as generation
    from tests.test_personal_models import connect
    from tests.test_platform_models import ROOT, shared

    client, sessions, ids = studio
    account = connect(client)
    personal_name = "personal_" + uuid.UUID(account["id"]).hex + "_seedream-4.5"
    root, project_channel = setup(client, ids["project"])
    profile = add(
        client, root, project_channel, protocol="mock", price={"mode": "per_request", "amount": 2}
    )
    local = group(client, root, [profile])
    shared_profile = add(
        client,
        ROOT,
        shared(client, sessions, ids),
        protocol="mock",
        price={"mode": "per_request", "amount": 4},
    )
    platform = group(client, ROOT, [shared_profile])

    def unexpected(*_args, **_kwargs):
        pytest.fail("Reading a quote must not decrypt a channel or personal key")

    for module in (model_routing, generation, personal):
        monkeypatch.setattr(module, "decrypt", unexpected)
    names = [
        profile["provider_name"],
        local["provider_name"],
        shared_profile["provider_name"],
        platform["provider_name"],
        personal_name,
    ]
    items = [
        workbench.Create(
            prompt_override=f"Version {i}",
            provider=name,
            request_key=uuid.uuid4(),
            request_type="image",
            provider_params={"size": "2K"} if name == personal_name else {},
        )
        for i, name in enumerate(names * 10)
    ]
    with sessions() as db:
        ctx = context(db, ids)
        with queries(db) as sql:
            costs = workbench.estimate_many(db, ctx, items)
        assert [cost.points for cost in costs] == [2, 2, 4, 4, 0] * 10
        assert len(sql) <= 8 and not any("FOR UPDATE" in query for query in sql)
        with pytest.raises(NotFound):
            model_routing.quote_providers(db, ids["other"], ctx.user.id, [names[1]])
        with pytest.raises(NotFound):
            model_routing.quote_providers(db, ctx.project.id, uuid.uuid4(), [personal_name])
