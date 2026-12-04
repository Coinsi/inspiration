"""Exercise the editor, scene roster, production and review across an actual script revision."""
# ruff: noqa: F811

import uuid
from datetime import UTC, datetime

from sqlalchemy import func, select, text

from alembic import command
from app.adapters.contracts import EntityDraft, ShotSubject, StoryboardShotSuggestion
from app.adapters.decomposition.mock import MockDecomposer
from app.models.asset import Asset
from app.models.generation import GenerationJob
from app.models.narrative import Chapter, Novel, Scene, SceneElement, Script
from app.models.shot import Shot, ShotAssetRef
from app.modules.narrative import service
from tests.test_library_migrations import (  # noqa: F401
    library_migration_schema,
    seed_legacy_library,
)
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def block(key, kind, text):
    return {"id": key, "block_type": kind, "text": text}


def test_storyboard_planned_time_tracks_live_shots_and_chapter_scope(studio):
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    with sessions() as db:
        shot = db.get(Shot, uuid.UUID(ids["shot"]))
        scene = db.get(Scene, shot.scene_id)
        script = db.get(Script, scene.script_id)
        novel = Novel(project_id=scene.project_id, code="N1", title="雪夜")
        db.add(novel)
        db.flush()
        chapter, second = [Chapter(novel_id=novel.id, ordinal=n) for n in (1, 2)]
        db.add_all([chapter, second])
        db.flush()
        script.source_chapter_id = chapter.id
        # Scene-level provenance wins when a script covers more than one chapter.
        db.add(Scene(project_id=scene.project_id, script_id=script.id, ordinal=2,
                     code="S2", adapted_from_chapter_id=second.id))
        for i, duration in enumerate(("5.5", "pending", 0, "NaN", -2), start=2):
            db.add(Shot(project_id=scene.project_id, scene_id=scene.id, ordinal=i,
                        code=f"SH-T{i}", storyboard={"duration_sec": duration}))
        db.commit()
        chapter_id, scene_id = str(chapter.id), str(scene.id)

    def timing():
        response = client.get(root + "/scenes", params={"chapter_id": chapter_id})
        assert response.is_success, response.text
        [row] = response.json()
        assert row["id"] == scene_id and row["chapter_id"] == chapter_id
        return row["shot_count"], row["timed_shot_count"], row["planned_seconds"]

    assert timing() == (6, 1, 5.5)
    new_shot = post_ok(client, f"{root}/scenes/{scene_id}/shots", {})
    assert timing() == (7, 1, 5.5)
    assert client.patch(f"{root}/shots/{new_shot['id']}",
                        json={"storyboard": {"duration_sec": 1.25}}).is_success
    assert timing() == (7, 2, 6.75)
    selection = {"shot_ids": [new_shot["id"]]}
    post_ok(client, f"{root}/scenes/{scene_id}/shots/remove", selection)
    assert timing() == (6, 1, 5.5)
    post_ok(client, f"{root}/scenes/{scene_id}/shots/restore", selection)
    assert timing() == (7, 2, 6.75)


def test_script_counts_only_its_live_roster_and_shot_references_including_legacy(studio):
    client, sessions, ids = studio
    with sessions() as db:
        project = uuid.UUID(ids["project"])
        legacy_shot = db.get(Shot, uuid.UUID(ids["shot"]))
        legacy = db.get(Scene, legacy_shot.scene_id)
        script = db.get(Script, legacy.script_id)
        unrelated = Script(project_id=project, code="SCR-2", title="另一本剧本")
        db.add(unrelated)
        db.flush()
        now = datetime.now(UTC)

        def scene(title, ordinal, **changes):
            values = dict(project_id=project, script_id=script.id, code=f"SC-{ordinal}",
                          ordinal=ordinal, title=title)
            row = Scene(**{**values, **changes})
            db.add(row)
            db.flush()
            return row

        current = scene("桥上", 2, script_position=2, script_anchor="heading/bridge")
        removed = scene("从正文移除", 3, script_anchor="heading/removed")
        gone = scene("已删除", 4, deleted_at=now)
        elsewhere = scene("其他剧本", 5, script_id=unrelated.id)

        def asset(name, kind, **changes):
            values = {"project_id": project, "code": name, "type": kind, "name": name}
            row = Asset(**{**values, **changes})
            db.add(row)
            db.flush()
            return row

        hero = asset("阿岚", "character")
        harbor = asset("码头", "location")
        linked_prop = asset("灯笼", "prop")
        excluded = asset("旧物", "prop")
        deleted = asset("已删", "prop", deleted_at=now)
        foreign = asset("其他项目", "character", project_id=ids["other"])

        def member(s, a, *, active=True):
            db.add(SceneElement(scene_id=s.id, asset_id=a.id, kind=a.type,
                                name=a.name, name_key=a.name, active=active))

        for s in (current, legacy):
            member(s, hero)
        member(current, harbor)
        member(current, excluded, active=False)
        for a in (deleted, foreign):
            member(current, a)
        for s in (removed, gone, elsewhere):
            member(s, excluded)

        def ref(shot, a, role="reference"):
            db.add(ShotAssetRef(shot_id=shot.id, asset_id=a.id, role=role))

        ref(legacy_shot, linked_prop)
        ref(legacy_shot, hero)
        ref(legacy_shot, hero, "character")
        ref(legacy_shot, deleted)
        ref(legacy_shot, foreign)
        for i, s in enumerate((removed, gone, elsewhere, current)):
            sh = Shot(project_id=project, scene_id=s.id, code=f"EX-{i}", ordinal=1,
                      deleted_at=now if s == current else None)
            db.add(sh)
            db.flush()
            ref(sh, excluded)
        db.commit()
        path = f"/api/v1/projects/{project}/scripts/{script.id}"
        hero_id, prop_id = str(hero.id), str(linked_prop.id)
        legacy_id, current_id = str(legacy.id), str(current.id)
    assert client.get(path + "/stats").json() == {
        "scenes": 2, "shots": 1, "assets": {"character": 1, "location": 1, "prop": 1},
    }
    detail = client.get(path + "/production-details")
    assert detail.is_success, detail.text
    result = detail.json()
    assert {row["id"]: row["shots"] for row in result["scenes"]} == {legacy_id: 1, current_id: 0}
    items = {row["id"]: row for row in result["assets"]}
    assert {row["name"] for row in items.values()} == {"阿岚", "码头", "灯笼"}
    assert set(items[hero_id]["scene_ids"]) == {legacy_id, current_id}
    assert items[prop_id]["scene_ids"] == [legacy_id]


def test_speaker_and_dialogue_share_the_line_as_evidence(studio):
    client, _, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    script = post_ok(client, root + "/scripts", {"title": "换班"})
    path = f"{root}/scripts/{script['id']}"
    blocks = [
        block("h", "scene_heading", "INT. 值班室 - 夜"),
        block("a", "action", "阿岚放下账本。"),
        block("c", "character", "阿岚"),
        block("d", "dialogue", "该换班了。"),
        block("c2", "character", "小齐"),
        block("d2", "dialogue", "该换班了。"),
    ]
    assert client.put(path + "/blocks", json={"blocks": blocks}).is_success
    scenes = post_ok(client, path + "/decompose?strategy=mock")["scenes"]
    post_ok(client, path + "/apply-scenes", {"scenes": scenes})
    shots = client.get(f"{root}/scenes/{scenes[0]['scene_id']}/shots").json()
    assert len(shots) == 3
    blocks[1]["text"] = "阿岚拿起账本。"
    assert client.put(path + "/blocks", json={"blocks": blocks}).is_success
    assert [r["shot_id"] for r in client.get(path + "/affected-shots").json()] == [shots[0]["id"]]
    blocks[2]["text"] = "阿月"
    assert client.put(path + "/blocks", json={"blocks": blocks}).is_success
    review = {r["shot_id"]: r["changes"] for r in client.get(path + "/affected-shots").json()}
    assert set(review) == {shots[0]["id"], shots[1]["id"]}
    assert review[shots[1]["id"]][0]["after"] == "阿月：该换班了。"


def test_migrates_in_place_and_restores_blocks_on_downgrade(library_migration_schema):
    import json

    conn, config, schema = library_migration_schema
    ids = seed_legacy_library(conn, schema)
    command.upgrade(config, "0070_shot_continuity")
    scene_id = conn.scalar(text("SELECT scene_id FROM shot WHERE id=:shot"), {"shot": ids["shot"]})
    script_id = conn.scalar(text("SELECT script_id FROM scene WHERE id=:id"), {"id": scene_id})
    blocks = [
        block("head", "scene_heading", "INT. 住处 - 夜"),
        block("p", "character", "秦禹"),
        block("act", "action", "推开木门。"),
        block("head2", "scene_heading", "INT. 住处 - 夜"),
    ]
    conn.execute(
        text("UPDATE scene SET title=:title, body=:body WHERE id=:id"),
        {"id": scene_id, "title": blocks[0]["text"], "body": "秦禹:\n推开木门。"},
    )
    conn.execute(
        text("UPDATE script SET content_blocks=CAST(:doc AS jsonb) WHERE id=:id"),
        {"id": script_id, "doc": json.dumps(blocks)},
    )
    command.upgrade(config, "0071_screenplay_scenes")
    rows = conn.execute(
        text("SELECT id, script_blocks FROM scene WHERE script_id=:id ORDER BY script_position"),
        {"id": script_id},
    ).all()
    assert len(rows) == 2 and rows[0].id == scene_id
    assert [b for row in rows for b in row.script_blocks] == blocks
    assert set(
        conn.scalars(text("SELECT name FROM scene_element WHERE scene_id=:id"), {"id": scene_id})
    ) == {"秦禹", "住处"}
    assert (
        conn.scalar(text("SELECT scene_id FROM shot WHERE id=:shot"), {"shot": ids["shot"]})
        == scene_id
    )
    command.downgrade(config, "0070_shot_continuity")
    assert (
        conn.scalar(text("SELECT content_blocks FROM script WHERE id=:id"), {"id": script_id})
        == blocks
    )
    assert (
        conn.scalar(text("SELECT body FROM scene WHERE id=:id"), {"id": scene_id})
        == "秦禹:\n推开木门。"
    )


def test_same_location_changes_only_the_shots_using_the_action(studio, monkeypatch):
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    actor = post_ok(client, root + "/assets", {"name": "秦禹", "type": "character"})
    prop = post_ok(client, root + "/assets", {"name": "米袋", "type": "prop"})
    script_id = post_ok(client, root + "/scripts", {"title": "改稿"})["id"]
    path = root + "/scripts/" + script_id
    blocks = [
        block("h1", "scene_heading", "INT. 住处 - 夜"),
        block("n", "character", "秦禹"),
        block("a", "action", "秦禹放下米袋。"),
        block("b", "action", "窗上结了霜。"),
        block("h2", "scene_heading", "INT. 住处 - 夜"),
        block("c", "action", "桌上放着米袋。"),
    ]
    saved = client.put(path + "/blocks", json={"blocks": blocks}).json()
    scenes = client.get(path + "/scenes").json()
    assert len(scenes) == 2 and scenes[0]["id"] != scenes[1]["id"]
    first, second = (s["id"] for s in scenes)
    before_shots = client.get(root + "/assets", params={"scene_id": first}).json()
    assert [a["id"] for a in before_shots] == [actor["id"]]
    appearances = client.get(root + f"/assets/{actor['id']}/appearances").json()
    assert [(s["scene_id"], s["shots"]) for s in appearances] == [(first, [])]
    assert appearances[0]["members"][0]["name"] == "秦禹"
    with sessions() as db:
        assert not db.get(Script, uuid.UUID(script_id)).legacy_blocks
        assert db.get(Scene, uuid.UUID(first)).body.startswith("秦禹:")

    class Strategy(MockDecomposer):
        def extract_entities(self, text):
            quote = "秦禹放下米袋。" if "放下" in text else "桌上放着米袋。"
            return [EntityDraft(name="米袋", type="prop", summary="粗麻袋口扎紧。", evidence=quote)]

        def suggest_storyboard_shots(self, text):
            quotes = ["秦禹放下米袋。", "窗上结了霜。"] if "结了霜" in text else ["桌上放着米袋。"]
            return [
                StoryboardShotSuggestion(
                    title=q,
                    description=q,
                    source_quotes=[q],
                    continuity_quotes=["秦禹放下米袋。"] if q.startswith("桌") else [],
                    subjects=[ShotSubject(type="prop", name="米袋", evidence="")]
                    if "米袋" in q
                    else [],
                    still_prompt="手调前的定格画面",
                    motion_prompt="缓慢拉远",
                )
                for q in quotes
            ]

    monkeypatch.setattr(service, "_strategy", lambda *_: Strategy())
    extracted = post_ok(client, root + "/extract-entities", {"script_id": script_id})
    scoped_bag = next(item for item in extracted if item["name"] == "米袋")
    assert scoped_bag["scene_id"] == first and scoped_bag["element_id"]
    picked = {"entities": [scoped_bag], "script_id": script_id}
    assert [a["id"] for a in post_ok(client, root + "/apply-entities", picked)] == [prop["id"]]
    assert [a["id"] for a in post_ok(client, root + "/apply-entities", picked)] == [prop["id"]]
    proposal = post_ok(client, path + "/decompose")
    post_ok(client, path + "/apply-scenes", {"scenes": proposal["scenes"]})

    def by_scene(sid):
        return client.get(root + f"/scenes/{sid}/shots").json()

    carrying, window = by_scene(first)
    later = by_scene(second)[0]
    roster = client.get(root + f"/scenes/{first}/elements").json()
    bag = next(e for e in roster if e["asset_id"] == prop["id"])
    label = "陈旧青蓝色粗麻，不带花纹"
    stale = client.patch(root + f"/scenes/{first}/elements/{bag['id']}",
                         json={"expected_asset_id": actor["id"], "direction": "过期编辑"})
    assert stale.status_code == 409
    changed = client.patch(
        root + f"/scenes/{first}/elements/{bag['id']}", json={"expected_asset_id": prop["id"], "direction": label}
    )
    assert changed.is_success, changed.text
    appearances = client.get(root + f"/assets/{prop['id']}/appearances").json()
    assert [s["scene_id"] for s in appearances] == [first, second]
    assert [s["members"][0]["direction_excerpt"] for s in appearances] == [label, ""]
    assert [s["shots"][0]["id"] for s in appearances] == [carrying["id"], later["id"]]
    shot_path = root + f"/shots/{carrying['id']}"
    ref_path = shot_path + "/asset-refs"
    ref = client.get(ref_path).json()
    assert [item["asset_id"] for item in ref] == [prop["id"]]
    # Round-tripping an existing reference and matching an alias must preserve its scene and chosen look.
    linked = {"asset_id": prop["id"], "role": "prop", "usage": {**ref[0]["usage"], "look": "夜戏造型"}}
    assert client.put(ref_path, json={"refs": [linked]}).is_success
    subject = {"name": "粗麻口袋", "type": "prop", "look": "提议造型", "evidence": "秦禹放下米袋。"}
    assert client.patch(shot_path, json={"storyboard": {"unresolved_subjects": [subject]}}).is_success
    confirmed = client.put(ref_path, json={"refs": [{**linked, "resolves_subject": subject["name"]}]})
    assert confirmed.is_success, confirmed.text
    assert confirmed.json()[0]["id"] == ref[0]["id"]
    assert confirmed.json()[0]["usage"]["look"] == "夜戏造型"
    assert not client.get(shot_path).json()["storyboard"]["unresolved_subjects"]
    with sessions() as db:
        assert db.get(ShotAssetRef, uuid.UUID(ref[0]["id"])).usage["scene_element_id"] == bag["id"]
    assert not client.get(root + f"/shots/{window['id']}/asset-refs").json()
    post_ok(client, root + f"/shots/{carrying['id']}/generate", {"provider": "mock"})
    media_path = root + f"/generations?target_type=shot&target_id={carrying['id']}"
    generation = client.get(media_path).json()[0]
    assert label in generation["prompt_snapshot"] and not generation["earlier_script"]
    assert client.post(root + f"/generations/{generation['id']}/select").is_success
    assert client.patch(
        root + f"/shots/{carrying['id']}", json={"prompt_override": "手调的构图"}
    ).is_success
    blocks[2] = block("a", "action", "秦禹提着米袋出门。")
    revised = client.put(
        path + "/blocks", json={"blocks": blocks, "expected_revision": saved["content_revision"]}
    )
    assert revised.is_success, revised.text
    assert [s["id"] for s in client.get(path + "/scenes").json()] == [first, second]
    assert (
        client.post(path + "/apply-scenes", json={"scenes": proposal["scenes"]}).status_code == 409
    )
    review = {s["shot_id"]: s for s in client.get(path + "/affected-shots").json()}
    assert set(review) == {carrying["id"], later["id"]}
    assert review[later["id"]]["changes"][0]["after"] == blocks[2]["text"]
    assert client.get(media_path).json()[0]["earlier_script"]
    assert client.get(root + f"/shots/{carrying['id']}").json()["prompt_override"] == "手调的构图"
    assert by_scene(first)[0]["selected_generation_id"] == generation["id"]
    decision = path + f"/affected-shots/{carrying['id']}/confirm"
    assert client.post(decision, json={"revision": "0" * 64}).status_code == 409
    review_path = decision.removesuffix("/confirm")
    payload = {"revision": review[carrying["id"]]["revision"]}
    preview = post_ok(client, review_path + "/preview?strategy=mock", payload)
    assert preview["still_prompt"] == blocks[2]["text"]
    assert client.patch(root + f"/shots/{carrying['id']}", json={"title": "我的标题"}).is_success
    assert client.post(review_path + "/adopt", json=preview).status_code == 409
    preview = post_ok(client, review_path + "/preview?strategy=mock", payload)
    preview["still_prompt"] += " 窗边构图。"
    assert client.post(review_path + "/adopt", json=preview).is_success
    reviewed = client.get(root + f"/shots/{carrying['id']}").json()
    assert reviewed["storyboard"]["still_prompt"] == preview["still_prompt"]
    assert reviewed["prompt_override"] == "手调的构图"
    assert client.post(decision, json=payload).is_success
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == 1
    # Reinserting the original heading restores its identity and production.
    assert client.put(path + "/blocks", json={"blocks": blocks[4:]}).is_success
    assert [s["id"] for s in client.get(path + "/scenes").json()] == [second]
    assert by_scene(first)[0]["selected_generation_id"] == generation["id"]
    assert client.put(path + "/blocks", json={"blocks": blocks[4:] + blocks[:4]}).is_success
    assert [s["id"] for s in client.get(path + "/scenes").json()] == [second, first]
    reordered = {s["shot_id"]: s for s in client.get(path + "/affected-shots").json()}
    assert reordered[later["id"]]["changes"][0]["after"] is None


def test_confirmed_location_is_reused_across_novel_scene_and_shot(studio):
    from app.modules.asset.story_sources import reconcile_scene_identities

    client, sessions, ids = studio
    base = f"/api/v1/projects/{ids['project']}"
    pid = uuid.UUID(ids["project"])
    with sessions.begin() as db:
        novel = Novel(project_id=pid, code="N1", title="街区")
        db.add(novel)
        db.flush()
        chapter = Chapter(novel_id=novel.id, ordinal=1)
        db.add(chapter)
        db.flush()
        script = Script(project_id=pid, code="SC2", title="街区改编", source_chapter_id=chapter.id)
        db.add(script)
        db.flush()
        chapter_id, script_id = str(chapter.id), str(script.id)
    path = base + "/scripts/" + script_id
    blocks = [block("street", "scene_heading", "EXT. 待规划区 · 无名街道 - 夜")]
    assert client.put(path + "/blocks", json={"blocks": blocks}).is_success
    [scene] = client.get(path + "/scenes").json()
    [member] = client.get(base + f"/scenes/{scene['id']}/elements").json()
    assert member["asset_id"] is None

    def apply(source, name):
        return client.post(
            base + "/apply-entities",
            json={
                **source,
                "entities": [{"type": "location", "name": name}],
            },
        )

    [street] = apply({"chapter_id": chapter_id}, "待规划区无名街道").json()
    asset_id = uuid.UUID(street["id"])
    [updated] = client.get(base + f"/scenes/{scene['id']}/elements").json()
    assert updated["id"] == member["id"] and updated["asset_id"] == street["id"]
    assert apply({"script_id": script_id}, "待规划区·无名街道").json()[0]["id"] == street["id"]
    # Simulate an earlier split identity in persisted data, with a director's own scene note.
    with sessions.begin() as db:
        m = db.get(SceneElement, uuid.UUID(member["id"]))
        m.asset_id, m.direction = None, "雨后的反光"
        db.flush()
        assert len(reconcile_scene_identities(db, pid)) == 1 and m.asset_id is None
        reconcile_scene_identities(db, pid, apply=True)
        assert m.asset_id == asset_id and m.direction == "雨后的反光"
        assert reconcile_scene_identities(db, pid, apply=True) == []
        sh = Shot(project_id=pid, scene_id=m.scene_id, ordinal=1, code="CHECK")
        db.add(sh)
        db.flush()
        from app.modules.asset.story_sources import AssetNames, scope_for
        from app.modules.shot.breakdown import save_draft

        save_draft(
            db,
            sh,
            StoryboardShotSuggestion(
                title="街口",
                description="街口",
                subjects=[
                    ShotSubject(
                        type="location", name="待规划区无名街道", evidence=blocks[0]["text"]
                    )
                ],
            ),
            AssetNames(db, pid, scope_for(db, uuid.UUID(script_id))),
        )
        db.flush()
        [ref] = db.scalars(select(ShotAssetRef).where(ShotAssetRef.shot_id == sh.id))
        assert ref.asset_id == asset_id and ref.usage["scene_element_id"] == str(m.id)
        # A paraphrase can carry a confirmed scene use through the actual draft contract.
        from app.modules.shot.breakdown import scene_context

        class AlreadyPrepared:
            name = "cloud_llm"

        from app.modules.narrative.tool_tasks import fingerprint

        scene_row = db.get(Scene, m.scene_id)
        scene_row.elements_revision = fingerprint(scene_row.script_blocks)
        assert f"scene_element_id={m.id}" in scene_context(db, scene_row, "街口", AlreadyPrepared())
        for ordinal, element_id in enumerate((str(m.id), str(uuid.uuid4())), start=2):
            another = Shot(
                project_id=pid, scene_id=m.scene_id, ordinal=ordinal, code=f"CHECK{ordinal}"
            )
            db.add(another)
            db.flush()
            subject = ShotSubject(
                type="location",
                name="镜头里的街区",
                evidence="",
                scene_element_id=element_id,
            )
            save_draft(
                db,
                another,
                StoryboardShotSuggestion(subjects=[subject]),
                AssetNames(db, pid, scope_for(db, uuid.UUID(script_id))),
            )
            db.flush()
            attached = db.scalar(select(ShotAssetRef).where(ShotAssetRef.shot_id == another.id))
            if element_id == str(m.id):
                assert attached.asset_id == asset_id
            else:
                assert attached is None and another.storyboard["unresolved_subjects"]
    [board] = client.get(path + "/storyboard-overview").json()
    [node] = [item for item in board["items"] if item["kind"] == "location"]
    assert node["key"] == "asset:" + street["id"] and len(node["shot_ids"]) == 2
    # Repair a legacy shot with an established same-scene alias, no quote, and a
    # visible set detail without artwork. It must work on the normal generation path.
    saved = client.get(base + f"/scenes/{scene['id']}/shots").json()[0]
    shot_path = base + "/shots/" + saved["id"]
    missing = [
        {"type": "location", "name": "镜头里的街区", "evidence": ""},
        {"type": "prop", "name": "路灯", "look": "灯罩破损"},
    ]
    assert client.patch(shot_path, json={"storyboard": {"unresolved_subjects": missing}}).is_success
    repair = base + f"/scenes/{scene['id']}/shots/reconcile-references"
    assert client.post(repair).json()["changed"] == 1
    assert client.post(repair).json()["changed"] == 0
    details = client.get(shot_path).json()["storyboard"]["unresolved_subjects"]
    assert len(details) == 1 and details[0]["render_as_text"]
    assert "路灯，灯罩破损" in client.get(shot_path + "/compose-prompt?media_type=video").json()["final_prompt"]
    [board] = client.get(path + "/storyboard-overview").json()
    [lamp] = [item for item in board["items"] if item["name"] == "路灯"]
    assert lamp["shot_ids"] == [saved["id"]]
    # Two distinct assets with equivalent spellings must go to confirmation.
    post_ok(client, base + "/assets", {"name": "待规划区・无名街道", "type": "location"})
    assert apply({"script_id": script_id}, "待规划区 无名街道").status_code == 409
    with sessions.begin() as db:
        m = db.get(SceneElement, uuid.UUID(member["id"]))
        m.asset_id = None
        db.flush()
        assert not reconcile_scene_identities(db, pid, apply=True)
