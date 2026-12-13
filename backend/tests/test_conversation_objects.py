"""An editor can select targets without downloading the entire project."""

# ruff: noqa: F811
import json
import uuid
from datetime import UTC, datetime

from app.models.asset import Asset
from app.models.narrative import Chapter, Novel, Scene, Script
from app.models.setting import Setting
from app.models.shot import Shot
from app.modules.conversation import objects
from tests.test_conversation_batching import sql
from tests.test_conversation_media_progress import persisted_job, saved_output
from tests.test_media_workflow import studio  # noqa: F401


def size(data):
    return len(json.dumps(data, ensure_ascii=False, default=str).encode())


def test_picker_is_bounded_with_one_hundred_scripts_and_large_descriptions(studio):
    client, sessions, ids = studio
    pid = uuid.UUID(ids["project"])
    with sessions.begin() as db:
        when = datetime(2026, 1, 12, tzinfo=UTC)
        scripts = [
            Script(project_id=pid, code=f"S{i}", title=f"雾港{i}%", created_at=when)
            for i in range(99)
        ]
        db.add_all(scripts)
        db.flush()
        scripts[0].legacy_blocks = [
            {"block_type": "scene_heading", "text": "港口 日"},
            {"block_type": "action", "text": "长稿" * 10000},
        ]
        scenes = [
            Scene(
                script_id=s.id, project_id=pid, title="老街", code=f"C{i}", ordinal=1,
                script_position=1, script_anchor=f"loc{i}",
                script_blocks=[
                    {"block_type": "scene_heading", "text": "潮水"},
                    {"block_type": "action", "text": "不应加载" * 2000},
                ],
            )
            for i, s in enumerate(scripts[1:])
        ]
        db.add_all(scenes)
        db.flush()
        shots = [
            Shot(
                project_id=pid, scene_id=sc.id, code=f"Q{i:03}", ordinal=1, title="渡轮",
                storyboard={"large": "secret" * 5000}, description="镜头缓缓升起。" * 2000 + "抵岸",
            )
            for i, sc in enumerate(scenes)
        ]
        db.add_all(shots)
        db.flush()
        with sql(db) as queries:
            data = objects.browse(db, pid, "script", totals=True)
        assert len(queries) == 1 and len(data["items"]) == 24
        assert data["counts"] == {"script": 100, "scene": 99, "shot": 99, "setting": 0, "asset": 0}
        first, total = data, set()
        while True:
            for row in data["items"]:
                assert row["id"] not in total
                total.add(row["id"])
                if "雾港" in row["name"]:
                    assert (row["blocks"], row["scenes"]) == (2, 1)
            if not data["next_after"]:
                break
            data = objects.browse(db, pid, "script", after=data["next_after"])
        assert len(total) == 100
        with sql(db) as queries:
            page = objects.browse(db, pid, "shot", q="抵岸")
        assert len(queries) == 1 and "storyboard" not in queries[0]
        assert len(page["items"]) == 24 and page["next_after"]
        assert max(len(r["description"]) for r in page["items"]) == 240
        mixed = [scripts[0], scenes[0], *shots[:10]]
        with sql(db) as queries:
            chips = objects.labels(db, pid, [item.id for item in mixed])
        assert len(queries) == 1
        assert {item["id"] for item in chips} == {item.id for item in mixed}
        assert size(chips) < 2048 and size(page) < 26000
        print("100-script picker bytes", size(first), size(page), size(chips))
        assert not objects.browse(db, pid, "asset", totals=True)["items"]
        assert len(objects.browse(db, pid, "script", q="0%")["items"]) == 10
        assert len(objects.browse(db, pid, "shot", source_id=scripts[1].id)["items"]) == 1
        assert len(objects.browse(db, pid, "shot", q="雾港1%")["items"]) == 1
        assert len(objects.browse(db, pid, "shot", q="Q010")["items"]) == 1

    url = f"/api/v1/projects/{pid}/conversations/objects"
    params = {"kind": "script", "totals": True}
    assert client.get(url, params=params).json()["counts"]["script"] == 100
    assert client.get(url, params={"kind": "prompt"}).status_code == 422
    assert client.get(url, params={"kind": "asset", "q": "x" * 121}).status_code == 422
    assert client.get(url + "/labels", params={"ids": [ids["shot"]] * 13}).status_code == 422
    response = client.get(url + "/labels", params={"ids": [ids["shot"]]})
    assert response.json() == [{"id": ids["shot"], "kind": "shot", "name": "Test shot"}]


def test_only_adopted_previews_are_visible_and_parent_visibility_is_rechecked(studio):
    _, sessions, ids = studio
    pid = uuid.UUID(ids["project"])
    with sessions.begin() as db:
        shot = db.get(Shot, uuid.UUID(ids["shot"]))
        scene = db.get(Scene, shot.scene_id)
        script = db.get(Script, scene.script_id)
        novel = Novel(project_id=pid, code="N10", title="暮潮")
        db.add(novel)
        db.flush()
        chapter = Chapter(novel_id=novel.id, ordinal=1, title="暗礁")
        setting = Setting(novel_id=novel.id, project_id=pid, name="灯塔", category="建筑")
        hero = Asset(project_id=pid, code="AA1", name="小舟", type="character", summary="船员")
        db.add_all([chapter, setting, hero])
        db.flush()
        scene.adapted_from_chapter_id = chapter.id
        output = saved_output(db, ids, persisted_job(db, ids, status="succeeded"))
        assert objects.browse(db, pid, "shot")["items"][0]["image"] is None
        shot.selected_generation_id = output.id
        db.flush()
        for kind in ("shot", "scene", "novel", "setting"):
            assert objects.browse(db, pid, kind, q="暮潮")["items"]
        assert objects.browse(db, pid, "asset", q="船员")["items"][0]["category"] == "character"
        page = objects.browse(db, pid, "shot", source_id=novel.id)
        assert page["items"][0]["chapter"] == "暗礁"
        assert page["items"][0]["image"] == output.output_blob_hash
        for column, value in (
            ("target_type", "asset"), ("target_id", uuid.uuid4()),
            ("project_id", ids["other"]), ("output_type", "audio"),
        ):
            old = getattr(output, column)
            setattr(output, column, value)
            db.flush()
            assert objects.browse(db, pid, "shot")["items"][0]["image"] is None
            setattr(output, column, old)
        all_ids = [entry.id for entry in (hero, shot, setting, script, scene)]
        assert len(objects.labels(db, pid, all_ids)) == 5
        novel.project_id = ids["other"]
        db.flush()
        assert objects.browse(db, pid, "shot", q="暗礁")["items"] == []
        assert objects.browse(db, pid, "setting")["items"] == []
        assert not objects.labels(db, ids["other"], all_ids)
        scene.script_anchor = "removed"
        hero.deleted_at = datetime.now(UTC)
        db.flush()
        assert objects.labels(db, pid, all_ids) == [
            {"kind": "script", "id": script.id, "name": script.title}
        ]
        assert not objects.browse(db, pid, "shot")["items"]
        assert not objects.browse(db, pid, "scene")["items"]
