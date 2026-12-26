"""Active shot references and reversible asset removal through the project API."""

import uuid

from sqlalchemy import select

from app.models.identity import Membership
from app.modules.generation.media_engine import mock_image
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def test_asset_reference_drilldown_and_trash_impact(studio):  # noqa: F811
    client, _, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    assets = root + "/assets"
    person = post_ok(client, assets, {"name": "旅人", "type": "character"})
    setting = post_ok(client, assets, {"name": "山口", "type": "location"})
    locked = post_ok(client, assets, {"name": "已锁定", "type": "prop"})
    post_ok(client, assets + f"/{locked['id']}/lock")
    shot = client.get(root + f"/shots/{ids['shot']}").json()
    scene_shots = root + f"/scenes/{shot['scene_id']}/shots"
    other = post_ok(client, scene_shots, {"title": "旅人回望", "description": ""})
    removed = post_ok(client, scene_shots, {"title": "已移除", "description": ""})
    floating = {"asset_id": person["id"], "role": "character"}
    pinned = {
        "asset_id": setting["id"],
        "role": "location",
        "ref_mode": "pinned",
        "pinned_version_id": setting["current_version_id"],
    }
    for row, refs in [
        (shot, [floating, {**floating, "role": "costume"}, pinned]),
        (other, [pinned]),
        (removed, [floating]),
    ]:
        result = client.put(root + f"/shots/{row['id']}/asset-refs", json={"refs": refs})
        assert result.is_success, result.text
    assert client.delete(root + f"/shots/{removed['id']}").is_success

    listing = {a["id"]: a["shot_count"] for a in client.get(assets).json()}
    assert listing == {person["id"]: 1, setting["id"]: 2, locked["id"]: 0}
    assert client.get(assets + "/" + person["id"]).json()["shot_count"] == 1
    scene_cast = client.get(assets, params={"scene_id": shot["scene_id"], "usage_scope": True}).json()
    scoped = {row["id"]: row["usage_scope"] for row in scene_cast}
    assert scoped == {
        person["id"]: {"scene_count": 1, "shot_count": 1, "looks": [
            {"kind": "shared", "name": None, "reference_hash": None, "direction": None, "shot_count": 1},
        ]},
        setting["id"]: {"scene_count": 1, "shot_count": 2, "looks": [
            {"kind": "pinned", "name": "v1", "reference_hash": None, "direction": None, "shot_count": 2},
        ]},
    }
    assert client.get(assets, params={"scene_id": uuid.uuid4(), "usage_scope": True}).json() == []
    usages = client.get(assets + f"/{setting['id']}/usages").json()
    assert [row["shot_title"] for row in usages] == [shot["title"], "旅人回望"]
    assert all(
        row["scene_title"] == "Test scene" and row["scene_id"] == shot["scene_id"] for row in usages
    )
    assert all(row["ref_mode"] == "pinned" and row["pinned_version_no"] == 1 for row in usages)
    # Imported shots can reference assets even without a screenplay cast entry.
    old_scene, = client.get(assets + f"/{setting['id']}/appearances").json()
    assert old_scene["members"] == [] and old_scene["script_title"] == "Test script"
    assert [s["id"] for s in old_scene["shots"]] == [shot["id"], other["id"]]
    assert all(s["pinned_versions"] == [1] for s in old_scene["shots"])
    person_scene, = client.get(assets + f"/{person['id']}/appearances").json()
    assert [s["id"] for s in person_scene["shots"]] == [shot["id"]]
    assert client.get(assets + f"/{locked['id']}/appearances").json() == []
    selected = {"ids": [person["id"], setting["id"], locked["id"], str(uuid.uuid4())]}
    preview = post_ok(client, assets + "/batch-delete/preview", selected)
    assert set(preview["eligible_ids"]) == {person["id"], setting["id"]}
    assert (preview["shot_count"], preview["floating_shots"], preview["pinned_shots"]) == (2, 1, 2)

    assert client.delete(assets + "/" + locked["id"]).status_code == 423
    assert client.post(root + f"/library/materials/asset/{locked['id']}/trash").status_code == 423
    assert post_ok(client, assets + "/batch-delete", selected) == {"deleted": 2, "skipped": 2}
    assert post_ok(client, assets + "/batch-delete", selected) == {"deleted": 0, "skipped": 4}
    assert client.get(assets + f"/{person['id']}/appearances").status_code == 404
    assert not client.get(f"/api/v1/projects/{ids['other']}/assets/{person['id']}/appearances").is_success
    trash = root + "/library/materials?deleted=true&source=asset"
    deleted = client.get(trash)
    assert deleted.is_success, deleted.text
    assert {row["id"] for row in deleted.json()["items"]} == {person["id"], setting["id"]}
    assert client.get(root + f"/shots/{shot['id']}/compose-prompt").status_code == 404
    assert client.get(root + f"/shots/{other['id']}/compose-prompt").is_success
    post_ok(client, root + f"/library/materials/asset/{person['id']}/restore")
    assert [row["id"] for row in client.get(trash).json()["items"]] == [setting["id"]]
    assert client.get(assets + "/" + person["id"]).json()["shot_count"] == 1
    assert client.get(root + f"/shots/{shot['id']}/compose-prompt").is_success


def test_read_only_member_can_inspect_but_cannot_trash(studio):  # noqa: F811
    client, sessions, ids = studio
    assets = f"/api/v1/projects/{ids['project']}/assets"
    asset = post_ok(client, assets, {"name": "旅人", "type": "character"})
    with sessions() as db:
        member = db.scalar(
            select(Membership).where(Membership.project_id == uuid.UUID(ids["project"]))
        )
        member.role = "viewer"
        db.commit()
    path = assets + "/" + asset["id"]
    assert client.get(path + "/usages").is_success
    assert (
        client.post(assets + "/batch-delete/preview", json={"ids": [asset["id"]]}).status_code
        == 403
    )
    assert client.post(assets + "/batch-delete", json={"ids": [asset["id"]]}).status_code == 403
    assert client.delete(path).status_code == 403
    assert client.get(path).is_success

def test_directory_cover_is_independent_of_the_production_reference(studio):  # noqa: F811
    client, _, ids = studio
    assets = f"/api/v1/projects/{ids['project']}/assets"
    actor = post_ok(client, assets, {"type": "character", "name": "秦禹"})
    path = f"{assets}/{actor['id']}"
    other = post_ok(client, assets, {"type": "character", "name": "小庄"})

    def upload(asset_path, index):
        response = client.post(asset_path + "/reference-images", files={
            "file": ("portrait.png", mock_image(index), "image/png"),
        })
        assert response.is_success, response.text
        return response.json()

    default = upload(path, 0)
    alternate = upload(path, 1)
    foreign = upload(f"{assets}/{other['id']}", 2)
    previous = client.get(path).json()
    assert previous["portrait_blob_hash"] is None
    def set_cover(image, source="reference"):
        return client.put(path + "/portrait", json={"source": source, "id": image["id"]})

    assert set_cover(foreign).status_code == 404
    for _ in range(2):
        assert set_cover(alternate).status_code == 204
    for saved in (client.get(path).json(), next(a for a in client.get(assets).json() if a["id"] == actor["id"])):
        assert saved["portrait_blob_hash"] == alternate["blob_hash"]
        assert saved["representative_blob_hash"] == default["blob_hash"]
        assert saved["current_version_id"] == previous["current_version_id"]

    result = client.post(f"/api/v1/projects/{ids['project']}/media/asset/{actor['id']}/upload",
                         files={"file": ("look.png", mock_image(3), "image/png")})
    assert result.is_success, result.text
    generation = result.json()
    assert set_cover(generation, "generation").status_code == 204
    assert client.get(path).json()["portrait_blob_hash"] == generation["output_blob_hash"]
    assert not generation["is_selected"]
    assert client.delete(path + "/portrait").status_code == 204
    restored = client.get(path).json()
    assert restored["portrait_blob_hash"] is None
    assert restored["representative_blob_hash"] == default["blob_hash"]
    assert restored["current_version_id"] == previous["current_version_id"]
    post_ok(client, path + "/lock")
    assert set_cover(default).status_code == 423
