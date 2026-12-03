"""Prompt evidence must be traceable to a permitted, relevant production source."""

import json
import re
import uuid
from types import SimpleNamespace

import pytest

from app.core.errors import NotFound, ProviderError
from app.models.asset import Asset
from app.models.narrative import Chapter, Novel, Scene, SceneElement, Script
from app.models.shot import Shot, ShotAssetRef, ShotScriptSource
from app.modules.generation import prompt_context, prompt_reading
from app.modules.generation.schemas import OptimizePromptIn
from tests.test_media_workflow import studio  # noqa: F401


def test_tool_reads_remain_exact_scoped_and_separate(studio):  # noqa: F811
    _, sessions, ids = studio
    ctx = SimpleNamespace(project=SimpleNamespace(id=uuid.UUID(ids["project"])))
    chapter_text = "\n".join(
        [
            "旧钟楼无人停留。" * 90,
            "东门码头的水面把月光映成浅银色，湿石上积着一层盐霜。",
            "旧钟楼无人停留。" * 90,
            "林青在另一个时节登基，庆典上的金冠镶满宝石。",
            "东门窗下的桅灯只照亮一点帆布，粗麻绳上覆着水珠。",
            "旧钟楼无人停留。" * 90,
        ]
    )
    with sessions() as db:
        shot = db.get(Shot, uuid.UUID(ids["shot"]))
        scene = db.get(Scene, shot.scene_id)
        script = db.get(Script, scene.script_id)
        novel = Novel(project_id=ctx.project.id, code="NV-1", title="渡口")
        db.add(novel)
        db.flush()
        chapter = Chapter(novel_id=novel.id, ordinal=1, title="夜泊", content=chapter_text)
        db.add(chapter)
        db.flush()
        script.source_chapter_id = chapter.id
        scene.title = "东门码头"
        scene.body = "东门码头上，当前剧本修改为白昼，尚未确认。"
        shot.title = "桅灯"
        confirmed = "东门码头。看向桅灯与水面。"
        db.add(
            ShotScriptSource(
                shot_id=shot.id,
                scene_id=scene.id,
                block_id="1",
                accepted_text=confirmed,
                current_text="白昼",
            )
        )
        db.flush()
        data = OptimizePromptIn(target_type="shot", target_id=shot.id, media_type="video")
        context = prompt_context.for_target(db, ctx.project.id, data)
        calls = []

        def plan(system, user):
            calls.append(json.loads(user))
            return json.dumps(
                {
                    "reads": [
                        {"tool": "read_novel", "query": "水面"},
                        {"tool": "read_novel", "query": "桅灯"},
                        {"tool": "read_novel", "query": "庆典 金冠"},
                        {"tool": "read_other_project", "query": "密钥"},
                    ]
                }
            )

        result, sources = prompt_reading.prepare(db, ctx, data, context, plan_call=plan)
        assert len(calls) == 1 and calls[0]["tools"] == ["read_novel"]
        assert result["source_passages"] == sources
        assert not any(x in str(result) for x in ("金冠", "白昼", "旧钟楼"))
        assert sources[0]["excerpt"] == confirmed and "已确认" in sources[0]["locator"]
        novel_sources = [s for s in sources if s["kind"] == "novel"]
        assert len(novel_sources) == 2
        for item in novel_sources:
            assert item["title"] == "渡口 / 夜泊"
            start, end = map(int, re.search(r"第 (\d+)–(\d+) 字", item["locator"]).groups())
            assert item["excerpt"] == chapter_text[start - 1 : end]

        # Updating an optional lookup must not break drafting if the planner fails.
        def unavailable(*args):
            raise ProviderError("timeout")

        degraded, fallback = prompt_reading.prepare(db, ctx, data, context, plan_call=unavailable)
        assert fallback == sources
        assert "已有线索" in degraded["source_notes"][0]
        scene_data = OptimizePromptIn(target_type="scene", target_id=scene.id)
        assert prompt_context.for_target(db, ctx.project.id, scene_data)["title"] == "东门码头"
        with pytest.raises(NotFound):
            prompt_context.for_target(db, ids["other"], scene_data)
        conflicting = scene_data.model_copy(update={"chapter_id": uuid.uuid4()})
        with pytest.raises(NotFound):
            prompt_context.for_target(db, ctx.project.id, conflicting)


def test_ambiguous_selection_never_reads_an_arbitrary_scene_or_chapter():
    production = {"name": "林青", "source": {"multiple_scenes": True, "chapter": "夜泊"}}
    enriched, sources = prompt_reading.prepare(
        None, None, None, production, plan_call=lambda *_: pytest.fail("unexpected model call")
    )
    assert enriched == production and sources == []


def test_confirmed_look_preserves_tail_constraints_and_avoids_repeating_the_cast(studio):  # noqa: F811
    _, sessions, ids = studio
    with sessions() as db:
        shot = db.get(Shot, uuid.UUID(ids["shot"]))
        direction = "保留防寒外套的布料与磨损质感。" * 160 + "收尾仍戴旧围巾。"
        face = "保留年轻面部轮廓。" * 80 + "右眉末端保持缺口。"
        actor = Asset(
            project_id=shot.project_id,
            code="AC-1",
            type="character",
            name="秦禹",
            meta={"visual_traits": {"face": face}},
        )
        db.add(actor)
        db.flush()
        member = SceneElement(
            scene_id=shot.scene_id,
            asset_id=actor.id,
            kind="character",
            name=actor.name,
            name_key=actor.name,
            direction=direction,
        )
        db.add(member)
        db.flush()
        db.add(
            ShotAssetRef(
                shot_id=shot.id,
                asset_id=actor.id,
                usage={"scene_element_id": str(member.id)},
            )
        )
        shot.storyboard = {"motion_prompt": "沿水面徐徐后撤"}
        db.flush()
        asset_request = OptimizePromptIn(
            target_type="asset", target_id=actor.id, scene_id=shot.scene_id
        )
        asset = prompt_context.for_target(db, shot.project_id, asset_request)
        assert asset["visible_traits"]["face"] == face
        assert asset["source"]["appearances"][0]["direction"] == direction
        request = OptimizePromptIn(target_type="shot", target_id=shot.id, media_type="video")
        context = prompt_context.for_target(db, shot.project_id, request)
        assert context["generation_prompt"] == "沿水面徐徐后撤"
        assert direction in context["references"][0]["visible_details"]
        assert face in context["references"][0]["visible_details"]
        assert json.dumps(context, ensure_ascii=False).count(direction) == 1
        db.add(
            SceneElement(
                scene_id=shot.scene_id,
                kind="prop",
                name="风灯",
                name_key="风灯",
                evidence="风灯在晃动。",
                prompt="引路的微弱暖光。",
            )
        )
        db.flush()
        scene_request = OptimizePromptIn(target_type="scene", target_id=shot.scene_id)
        scene = prompt_context.for_target(db, shot.project_id, scene_request)
        looks = {item["name"]: item for item in scene["appearances"]}
        assert (
            looks["秦禹"]["direction"] == direction and looks["秦禹"]["basis"] == "已保存的本场造型"
        )
        assert looks["风灯"]["direction"] == "引路的微弱暖光。"
        assert looks["风灯"]["evidence"] == "风灯在晃动。"


def test_optional_plan_is_bounded_to_supported_tools():
    raw = {"reads": [None, {"tool": ["file"], "query": "秘密"}, {"tool": "read_novel", "query": 4}]}
    assert prompt_reading._planned_queries(json.dumps(raw)) == {"screenplay": [], "novel": []}
    raw["reads"] = [{"tool": "read_screenplay", "query": str(i)} for i in range(10)]
    assert prompt_reading._planned_queries(json.dumps(raw))["screenplay"] == ["0", "1", "2"]
