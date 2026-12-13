"""Exercise set-based allocation and the existing per-scene continuity and casting rules."""

# ruff: noqa: F811
from datetime import UTC, datetime

from sqlalchemy import func, select

from app.models.asset import Asset
from app.models.narrative import SceneElement
from app.models.shot import Shot, ShotAssetRef, ShotScriptSource
from app.modules.narrative import schemas, service
from app.modules.narrative.tool_tasks import fingerprint
from app.modules.shot import breakdown
from tests.test_harness_context import context
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_screenplay_performance import measured, script_blocks


def test_fill_multiple_scenes_preserves_local_aliases_and_continuity_while_retrying(studio):
    _, sessions, ids = studio
    with sessions.begin() as db:
        ctx = context(db, ids)
        script = service.create_script(db, ctx, "船厂")
        actor = Asset(project_id=ctx.project.id, type="character", name="林遥", code="ROLE1")
        db.add(actor)
        db.flush()
        service.update_script_blocks(db, ctx, script.id, script_blocks())
        scenes = list(script.screenplay)
        people = {m.scene_id: str(m.id) for m in db.scalars(
            select(SceneElement).where(SceneElement.asset_id == actor.id)
        )}
        assert len(people) == len(scenes) == 20
        db.add(Shot(
            scene_id=scenes[0].id, project_id=ctx.project.id, ordinal=7,
            code=scenes[0].code + "-SH019", deleted_at=datetime.now(UTC),
        ))
        db.add(Shot(
            scene_id=scenes[-1].id, project_id=ctx.project.id, ordinal=1,
            code="KEEP", title="原镜头",
        ))
        db.flush()
        plans = []
        for i, scene in enumerate(scenes):
            alias = {"type": "character", "name": "访客"}
            plans.append({
                "scene_id": scene.id, "source_revision": fingerprint(scene.script_blocks),
                "title": scene.title, "body": scene.body,
                "shots": [
                    {"description": "第一镜", "source_quotes": [f"雨落下{i}"],
                     "subjects": [{**alias, "scene_element_id": people[scene.id]}]},
                    {"description": "第二镜", "subjects": [alias], "duration_sec": 2,
                     "continuity_quotes": [f"雨落下{i - 1}"] if i else []},
                ],
            })
        data = schemas.ApplyScenesIn(scenes=plans)
        with measured(db) as sql:
            applied = service.apply_scenes(db, ctx, script.id, data)
        assert [s.shots_added for s in applied] == [2] * 19 + [0]
        assert applied[-1].shots_kept == 1 and all(not s.scene_created for s in applied)
        takes = list(db.scalars(
            select(Shot).where(Shot.scene_id.in_(people), Shot.deleted_at.is_(None))
        ))
        assert len(takes) == 39
        keys = {s.id: s.scene_id for s in takes}
        refs = list(db.scalars(select(ShotAssetRef).where(ShotAssetRef.shot_id.in_(keys))))
        assert len(refs) == 38
        assert all(r.usage["scene_element_id"] == people[keys[r.shot_id]] for r in refs)
        links = db.scalars(
            select(ShotScriptSource).where(ShotScriptSource.shot_id.in_(keys))
        )
        assert sum(s.scene_id != keys[s.shot_id] for s in links) == 18
        start = sorted((s.ordinal, s.code) for s in takes if s.scene_id == scenes[0].id)
        assert start == [(8, scenes[0].code + "-SH020"), (9, scenes[0].code + "-SH021")]
        with measured(db) as repeat:
            replayed = service.apply_scenes(db, ctx, script.id, data)
        assert all(not s.shots_added and not s.scene_created for s in replayed)
        assert sum(s.shots_kept for s in replayed) == 39
        print("Fill/keep SQL", sql, repeat, flush=True)
        assert sql["SELECT"] <= 15 and sql.total() <= 24
        assert repeat["SELECT"] <= 8


def test_many_new_scene_drafts_use_one_code_range_and_keep_failed_slots(studio):
    _, sessions, ids = studio
    with sessions.begin() as db:
        ctx = context(db, ids)
        script = service.create_script(db, ctx, "新剧本")
        plans = [{
            "title": f"第{i}场", "body": f"入港{i}",
            "shots": [{"description": f"动作{i}", "duration_sec": 2.5}],
        } for i in range(20)]
        plans[4]["breakdown_status"] = "failed"
        pending = schemas.ApplyScenesIn(scenes=plans)
        pending.expected_plan = service.preview_scenes(db, ctx, script.id, pending).revision
        with measured(db) as sql:
            saved = service.apply_scenes(db, ctx, script.id, pending)
        assert len(saved) == 19 and all(s.scene_created and s.shots_added == 1 for s in saved)
        assert [s.ordinal for s in saved] == [i for i in range(1, 21) if i != 5]
        assert [s.code for s in saved] == [f"SC-{i:04d}" for i in range(1, 20)]
        plans[4].pop("breakdown_status")
        recovered = service.apply_scenes(db, ctx, script.id, schemas.ApplyScenesIn(scenes=plans))
        assert len(recovered) == 20
        assert [s.ordinal for s in recovered if s.scene_created] == [5]
        assert recovered[4].code == "SC-0020"
        assert sum(s.shots_kept for s in recovered) == 19
        positions = [s.id for s in recovered]
        assert db.scalar(select(func.count(Shot.id)).where(Shot.scene_id.in_(positions))) == 20
        print("Create scenes and shots SQL", sql, flush=True)
        assert sql["SELECT"] <= 12 and sql.total() <= 21


def test_sequence_projection_preserves_exact_prefix_and_numeric_suffix_rules(studio):
    _, sessions, ids = studio
    with sessions.begin() as db:
        ctx = context(db, ids)
        script = service.create_script(db, ctx, "编号")
        service.update_script_blocks(db, ctx, script.id, script_blocks()[:4])
        scene, = script.screenplay
        scene.code = "港.[%]"
        db.flush()
        assert breakdown.next_scene_shot_numbers(db, scene) == (1, 1)
        codes = [
            "外-SH999", "港X%-SH075", "港.[%]-SH0017", "港.[%]-SHxxx", "港.[%]-SH",
            "港.[%]-SH８６", "港.[%]-SH123.0", "港.[%]-SH-98", "港.[%]-SH23a",
        ]
        db.add_all([
            Shot(project_id=ctx.project.id, scene_id=scene.id, ordinal=i, code=code)
            for i, code in enumerate(codes, start=1)
        ])
        db.flush()
        expected = breakdown.next_shot_numbers(enumerate(codes, 1), scene.code)
        assert breakdown.next_scene_shot_numbers(db, scene) == expected == (10, 18)
