"""A scene roster, a shot reference and a selected output have distinct meanings."""

import uuid

from app.models.narrative import Scene, SceneElement, Script
from app.models.shot import Shot
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def test_board_preserves_scope_order_and_links(studio):  # noqa: F811
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    shot_path = f"{root}/shots/{ids['shot']}"
    actor = post_ok(client, root + "/assets", {"name": "秦禹", "type": "character"})
    with sessions.begin() as db:
        shot = db.get(Shot, uuid.UUID(ids["shot"]))
        scene = db.get(Scene, shot.scene_id)
        endpoint = f"{root}/scripts/{scene.script_id}/storyboard-overview"
        db.add(
            Scene(
                project_id=shot.project_id,
                script_id=scene.script_id,
                ordinal=2,
                code="S2",
                title="空场",
            )
        )
        db.add(
            Scene(
                project_id=shot.project_id,
                script_id=scene.script_id,
                ordinal=3,
                code="S3",
                script_anchor="removed",
                title="已从剧本移除",
            )
        )
        foreign = Script(project_id=ids["other"], code="OTHER", title="其他项目")
        db.add(foreign)
        actor_id = uuid.UUID(actor["id"])
        member = SceneElement(
            scene_id=scene.id, asset_id=actor_id, name="秦禹", name_key="秦禹", kind="character"
        )
        db.add(member)
        db.flush()
        foreign_path = f"{root}/scripts/{foreign.id}/storyboard-overview"
        scene_path = f"{root}/scenes/{scene.id}/shots"
        member_id = str(member.id)
    assert client.get(foreign_path).status_code == 404
    second = post_ok(client, scene_path, {"title": "回头"})
    post_ok(client, scene_path, {"title": "空镜"})
    before = client.get(endpoint).json()
    assert [s["title"] for s in before] == ["Test scene", "空场"]
    assert before[0]["items"][0]["shot_ids"] == []
    client.put(
        shot_path + "/asset-refs",
        json={
            "refs": [
                {
                    "asset_id": actor["id"],
                    "usage": {"scene_element_id": member_id, "look": "穿油污外套"},
                }
            ]
        },
    ).raise_for_status()
    client.put(
        root + "/shots/" + second["id"] + "/asset-refs",
        json={
            "refs": [
                {
                    "asset_id": actor["id"],
                    "usage": {"look": "油污外套，头发黏结"},
                }
            ]
        },
    ).raise_for_status()
    post_ok(client, shot_path + "/generate", {"provider": "mock"})
    output = client.get(
        root + "/generations", params={"target_type": "shot", "target_id": ids["shot"]}
    ).json()[0]
    client.post(root + "/generations/" + output["id"] + "/select").raise_for_status()
    scene, empty = client.get(endpoint).json()
    character, frame = scene["items"]
    assert character["name"] == "秦禹"
    assert set(character["shot_ids"]) == {ids["shot"], second["id"]}
    assert {u["shot_id"]: u["look"] for u in character["uses"]} == {
        ids["shot"]: "穿油污外套",
        second["id"]: "油污外套，头发黏结",
    }
    assert frame["selected"] and frame["shot_ids"] == [ids["shot"]]
    assert scene["shots"][0]["selected_key"] == frame["key"]
    assert scene["shots"][1]["selected_key"] is None
    assert not empty["shots"] and not empty["items"]
