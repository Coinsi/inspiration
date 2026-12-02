"""Scene-scoped storyboard operations on isolated PostgreSQL schemas."""

# ruff: noqa: F811
import runpy
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import event, func, select, text

from app.models.generation import GenerationJob
from app.models.identity import AuditLog, Membership
from app.models.library import LibraryMedia, MediaVersion
from app.models.narrative import Scene, Script
from app.models.review import Review
from app.models.shot import Shot
from app.modules.shot.service import storyboard_shots
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def test_review_tracks_selected_version_without_manual_transitions(studio):
    client, _, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    shot_id = ids["shot"]
    path = f"{root}/shots/{shot_id}"

    def selected_frame():
        post_ok(
            client, path + "/generate", {"provider": "mock", "variation_key": str(uuid.uuid4())}
        )
        versions = client.get(
            root + "/generations", params={"target_id": shot_id, "target_type": "shot"}
        ).json()
        generation_id = next(version["id"] for version in versions if not version["is_selected"])
        client.post(root + f"/generations/{generation_id}/select").raise_for_status()
        return generation_id

    def request_review(frame_id):
        return post_ok(
            client,
            root + "/reviews",
            {
                "target_id": shot_id,
                "expected_selected_generation_id": frame_id,
            },
        )

    def decide(review, approve):
        post_ok(client, root + f"/reviews/{review['id']}/decide", {"approve": approve})

    def status():
        return client.get(path).json()["production_status"]

    # Preproduction content can be reviewed before an image exists.
    description = request_review(None)
    assert status() == "pending_review"
    decide(description, False)
    assert status() == "revising"
    first = selected_frame()
    with ThreadPoolExecutor(max_workers=2) as pool:
        reviews = list(pool.map(request_review, [first, first]))
    assert reviews[0] == reviews[1] and reviews[0]["generation_id"] == first
    assert status() == "pending_review"

    second = selected_frame()
    assert second != first and status() == "concept"
    client.post(root + f"/generations/{first}/select").raise_for_status()
    assert status() == "pending_review"
    client.post(root + f"/generations/{second}/select").raise_for_status()
    assert status() == "concept"
    assert (
        client.post(
            root + "/reviews",
            json={
                "target_id": shot_id,
                "expected_selected_generation_id": first,
            },
        ).status_code
        == 409
    )
    current = request_review(second)
    decide(reviews[0], True)
    assert status() == "pending_review"
    decide(current, True)
    assert status() == "approved"
    # Re-selecting this exact output keeps its approval.
    client.post(root + f"/generations/{second}/select").raise_for_status()
    assert status() == "approved"


def test_review_migration_only_applies_known_current_outcomes(studio):
    _, sessions, ids = studio
    upgrade = runpy.run_path(
        str(Path(__file__).parents[1] / "alembic/versions/0074_current_frame_reviews.py")
    )["upgrade"]
    current, previous = uuid.uuid4(), uuid.uuid4()
    cases = [
        ("to_design", [current], "approved", "approved"),
        ("concept", [current], "rejected", "revising"),
        ("generating", [current], "pending", "pending_review"),
        ("to_design", [previous], "approved", "to_design"),
        ("to_design", [current, None], "approved", "to_design"),
        ("in_cut", [current], "approved", "in_cut"),
    ]
    with sessions.begin() as db:
        schema = db.connection().get_execution_options()["schema_translate_map"][None]
        assert schema.startswith("test_media_")
        db.execute(text(f'SET LOCAL search_path TO "{schema}"'))
        original = db.get(Shot, uuid.UUID(ids["shot"]))
        shots = []
        for n, (initial_state, frames, decision, _) in enumerate(cases):
            shot = Shot(
                scene_id=original.scene_id,
                project_id=original.project_id,
                code=f"T-{n}",
                ordinal=n + 2,
                production_status=initial_state,
                selected_generation_id=current,
            )
            db.add(shot)
            db.flush()
            shots.append(shot)
            for index, frame in enumerate(frames, start=1):
                db.add(
                    Review(
                        project_id=shot.project_id,
                        target_type="shot",
                        target_id=shot.id,
                        generation_id=frame,
                        status=decision,
                        round_no=index,
                    )
                )
        db.flush()
        # Legacy concurrent submits could produce two decisions for the same round.
        ambiguous = Shot(
            scene_id=original.scene_id,
            project_id=original.project_id,
            code="T-dup",
            ordinal=50,
            production_status="to_design",
            selected_generation_id=current,
        )
        db.add(ambiguous)
        db.flush()
        for decision in ("approved", "rejected"):
            db.add(
                Review(
                    project_id=ambiguous.project_id,
                    target_type="shot",
                    target_id=ambiguous.id,
                    generation_id=current,
                    round_no=1,
                    status=decision,
                )
            )
        db.flush()
        with Operations.context(MigrationContext.configure(db.connection())):
            upgrade()
            upgrade()
        db.expire_all()
        assert [shot.production_status for shot in shots] == [case[3] for case in cases]
        assert ambiguous.production_status == "to_design"


def test_removal_and_recovery_preserve_production_and_references(studio):
    client, sessions, ids = studio
    project = uuid.UUID(ids["project"])
    root = f"/api/v1/projects/{project}"
    shot_id = ids["shot"]
    path = root + f"/shots/{shot_id}"
    scene_id = client.get(path).json()["scene_id"]
    shots = root + f"/scenes/{scene_id}/shots"
    other = post_ok(client, shots, {"title": "余下的镜头"})
    asset = post_ok(client, root + "/assets", {"name": "旅人", "type": "character"})
    ref = client.put(path + "/asset-refs", json={"refs": [{"asset_id": asset["id"]}]}).json()[0]
    assert post_ok(client, path + "/generate", {"provider": "mock"})["status"] == "succeeded"
    generation = client.get(
        root + "/generations", params={"target_id": shot_id, "target_type": "shot"}
    ).json()[0]
    assert client.post(root + f"/generations/{generation['id']}/select").is_success
    review = post_ok(
        client, root + "/reviews", {"target_id": shot_id, "generation_id": generation["id"]}
    )
    with sessions.begin() as db:
        media = LibraryMedia(project_id=project, name="原片段")
        db.add(media)
        db.flush()
        version = MediaVersion(
            media_id=media.id,
            ordinal=1,
            filename="scene.mp4",
            fingerprint="a" * 64,
            size_bytes=10,
            uploaded_bytes=10,
            status="ready",
            duration_ms=2500,
        )
        db.add(version)
        db.flush()
        version_id = str(version.id)
        original_jobs = db.scalar(select(func.count()).select_from(GenerationJob))
    usage = post_ok(
        client,
        root + "/library/usages",
        {
            "shot_id": shot_id,
            "version_id": version_id,
            "start_ms": 100,
            "end_ms": 1600,
            "purpose": "visual_reference",
        },
    )
    selection = {"shot_ids": [shot_id, other["id"], shot_id]}
    assert post_ok(client, shots + "/remove", selection) == {"changed": 2}
    assert post_ok(client, shots + "/remove", selection) == {"changed": 0}
    assert client.delete(path).status_code == 204
    assert client.get(path).status_code == 404
    assert client.get(shots).json() == [] and client.get(root + "/shots").json() == []
    assert client.get(root + "/shots/board").json()["total"] == 0
    assert client.get(root + "/scenes").json()[0]["shot_count"] == 0
    assert {x["id"] for x in client.get(shots + "/removed").json()} == {shot_id, other["id"]}
    with ThreadPoolExecutor(max_workers=2) as pool:
        restored = list(
            pool.map(lambda _: post_ok(client, shots + "/restore", selection)["changed"], range(2))
        )
    assert sorted(restored) == [0, 2]
    restored_rows = client.get(shots).json()
    assert [x["id"] for x in restored_rows] == [shot_id, other["id"]]
    assert restored_rows[0]["cast"] == [{"asset_id": asset["id"], "name": "旅人", "removed": False}]
    assert restored_rows[0]["references"] == [
        {"name": "旅人", "kind": "character", "source": "asset", "removed": False},
        {"name": "原片段", "kind": "video", "source": "media", "removed": False},
    ]
    assert restored_rows[0]["selected_media"] == {
        "type": generation["output_type"], "blob_hash": generation["output_blob_hash"],
    }
    assert restored_rows[1]["cast"] == [] and restored_rows[1]["selected_media"] is None
    assert client.get(shots + "/removed").json() == []
    assert client.get(root + "/scenes").json()[0]["shot_count"] == 2
    assert client.get(path).json()["selected_generation_id"] == generation["id"]
    assert client.get(path + "/asset-refs").json()[0] == ref
    assert client.get(root + "/library/usages", params={"shot_id": shot_id}).json()[0] == usage
    assert (
        client.get(root + "/reviews", params={"target_id": shot_id, "target_type": "shot"}).json()[
            0
        ]
        == review
    )
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == original_jobs
        for action in ("shot.delete", "shot.restore"):
            assert (
                db.scalar(
                    select(func.count()).select_from(AuditLog).where(AuditLog.action == action)
                )
                == 2
            )


def test_storyboard_cast_uses_only_confirmed_shot_links(studio):
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    shot = root + f"/shots/{ids['shot']}"
    scene_id = client.get(shot).json()["scene_id"]
    scene_shots = root + f"/scenes/{scene_id}/shots"
    unresolved = [{"name": "陌生人", "type": "character"}]
    client.patch(shot, json={"storyboard": {"unresolved_subjects": unresolved}}).raise_for_status()
    first, second, prop = [
        post_ok(client, root + "/assets", {"name": name, "type": kind})
        for name, kind in [("老周", "character"), ("秦禹", "character"), ("伞", "prop")]
    ]
    client.put(shot + "/asset-refs", json={"refs": [
        {"asset_id": second["id"]}, {"asset_id": prop["id"]}, {"asset_id": first["id"]},
    ]}).raise_for_status()
    post_ok(client, scene_shots, {"title": "空镜"})
    with sessions() as db:
        statements = []

        @event.listens_for(db.connection(), "before_cursor_execute")
        def count_queries(conn, cursor, statement, params, context, executemany):
            statements.append(statement)

        result = storyboard_shots(db, uuid.UUID(ids["project"]), uuid.UUID(scene_id))
        assert [[member.name for member in row.cast] for row in result] == [["秦禹", "老周"], []]
        assert [r.kind for r in result[0].references] == ["character", "prop", "character"]
        assert len(statements) <= 3
    client.delete(root + f"/assets/{second['id']}").raise_for_status()
    assert client.get(scene_shots).json()[0]["cast"] == [
        {"asset_id": second["id"], "name": "秦禹", "removed": True},
        {"asset_id": first["id"], "name": "老周", "removed": False},
    ]


def test_all_or_nothing_scope_permissions_and_legacy_delete(studio):
    client, sessions, ids = studio
    project = uuid.UUID(ids["project"])
    root = f"/api/v1/projects/{project}"
    shot_id = ids["shot"]
    path = root + f"/shots/{shot_id}"
    scene_id = client.get(path).json()["scene_id"]
    shots = root + f"/scenes/{scene_id}/shots"
    with sessions.begin() as db:
        existing = db.get(Scene, uuid.UUID(scene_id))
        same = Scene(
            project_id=project, code="SC-2", title="别场", ordinal=2, script_id=existing.script_id
        )
        foreign_script = Script(project_id=ids["other"], code="SCR-1", title="另一个剧本")
        db.add(foreign_script)
        db.flush()
        foreign = Scene(
            project_id=ids["other"],
            script_id=foreign_script.id,
            code="SC-1",
            title="其他项目",
            ordinal=1,
        )
        db.add_all([same, foreign])
        db.flush()
        others = [
            Shot(project_id=sc.project_id, scene_id=sc.id, code="SH-1", ordinal=1)
            for sc in (same, foreign)
        ]
        db.add_all(others)
        db.flush()
        bad_ids = [str(s.id) for s in others] + [str(uuid.uuid4())]
        foreign_scene_id = str(foreign.id)
    for bad in bad_ids:
        assert client.post(shots + "/remove", json={"shot_ids": [shot_id, bad]}).status_code == 404
        assert client.get(path).is_success
    assert client.get(root + f"/scenes/{foreign_scene_id}/shots/removed").status_code == 404
    assert client.delete(path).status_code == 204
    for bad in bad_ids:
        assert client.post(shots + "/restore", json={"shot_ids": [shot_id, bad]}).status_code == 404
        assert client.get(path).status_code == 404
    with sessions.begin() as db:
        db.scalar(select(Membership).where(Membership.project_id == project)).role = "viewer"
    assert client.get(shots + "/removed").is_success
    for action in ("remove", "restore", "reorder"):
        assert client.post(shots + "/" + action, json={"shot_ids": [shot_id]}).status_code == 403
    assert client.delete(path).status_code == 403
    assert client.get(path).status_code == 404


def test_archived_numbering_reorder_collisions_and_breakdown(studio):
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    original = client.get(root + f"/shots/{ids['shot']}").json()
    scope = root + f"/scenes/{original['scene_id']}"
    shots = scope + "/shots"
    first = post_ok(client, shots, {"title": "留存编号"})
    later = post_ok(client, shots, {"title": "后来的镜头"})
    assert client.delete(root + f"/shots/{first['id']}").status_code == 204
    # Historical datasets can contain a reused code and position after an older reorder.
    with sessions.begin() as db:
        db.get(Shot, uuid.UUID(first["id"])).code = later["code"]
    post_ok(client, shots + "/reorder", {"shot_ids": [original["id"], later["id"]]})
    post_ok(client, shots + "/restore", {"shot_ids": [first["id"]]})
    restored = client.get(shots).json()
    assert [s["id"] for s in restored] == [original["id"], later["id"], first["id"]]
    assert restored[1]["code"] == later["code"]
    assert len({s["code"] for s in restored}) == len({s["ordinal"] for s in restored}) == 3
    post_ok(client, shots + "/remove", {"shot_ids": [s["id"] for s in restored]})
    rebuilt = post_ok(client, scope + "/breakdown?strategy=mock", {})
    assert rebuilt and all(s["ordinal"] > max(x["ordinal"] for x in restored) for s in rebuilt)
    with ThreadPoolExecutor(max_workers=2) as pool:
        new = list(pool.map(lambda i: post_ok(client, shots, {"title": str(i)}), range(2)))
    all_shots = restored + rebuilt + new
    assert len({s["code"] for s in all_shots}) == len(all_shots)
    assert len({s["ordinal"] for s in all_shots}) == len(all_shots)


def test_editing_other_references_retains_trashed_asset_and_its_original_role(studio):
    client, _, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    shot = client.get(root + f"/shots/{ids['shot']}").json()
    refs = root + f"/shots/{shot['id']}/asset-refs"
    old = post_ok(client, root + "/assets", {"name": "旧外套纽扣", "type": "prop"})
    other = post_ok(client, root + "/assets", {"name": "同行者", "type": "character"})
    selected = client.put(
        refs,
        json={
            "refs": [
                {"asset_id": old["id"], "role": "prop", "usage": {"aspects": ["appearance"]}},
                {
                    "asset_id": old["id"],
                    "role": "costume",
                    "ref_mode": "pinned",
                    "pinned_version_id": old["current_version_id"],
                },
                {"asset_id": other["id"], "role": "character"},
            ]
        },
    ).json()
    assert client.delete(root + f"/assets/{old['id']}").status_code == 204
    stored = client.get(refs).json()
    assert [(r["asset_name"], r["asset_removed"]) for r in stored] == [
        ("旧外套纽扣", True),
        ("旧外套纽扣", True),
        ("同行者", False),
    ]
    assert (
        client.put(refs, json={"refs": [{**stored[0], "usage": {"look": "修改"}}]}).status_code
        == 409
    )
    assert client.get(refs).json() == stored
    assert client.put(refs, json={"refs": stored[:2]}).json() == stored[:2]
    pinned = client.put(refs, json={"refs": [stored[1]]}).json()[0]
    assert pinned["id"] == selected[1]["id"] and pinned["ordinal"] == 0
    assert pinned["pinned_version_id"] == old["current_version_id"]
    assert client.put(refs, json={"refs": [pinned, stored[0]]}).status_code == 404
    assert client.get(refs).json() == [pinned]
