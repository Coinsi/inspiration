"""Exercise full pages in a cold ORM session, including query-count regressions."""

# ruff: noqa: F811
from contextlib import contextmanager
from types import SimpleNamespace
from uuid import UUID, uuid4

from sqlalchemy import event, func, select

from app.adapters.contracts import ShotSubject, StoryboardShotSuggestion
from app.models.asset import Asset, AssetReferenceImage
from app.models.consistency import VisualIdentity
from app.models.generation import Generation, GenerationJob
from app.models.identity import AuditLog
from app.models.library import LibraryMedia, MediaUsage, MediaVersion
from app.models.media_processing import MediaProcessingRun
from app.models.narrative import Chapter, Novel, Scene, SceneElement, Script
from app.models.prompt import PromptFragment
from app.models.shot import Shot, ShotAssetRef, ShotScriptSource
from app.models.storage import Blob
from app.models.versioning import Version
from app.modules.asset import service as assets_service
from app.modules.library import generated, materials, service
from app.modules.shot import breakdown, inputs, schemas
from app.modules.shot import service as shots
from tests.test_media_workflow import studio  # noqa: F401


@contextmanager
def reads(db):
    statements = []
    connection = db.connection()

    def record(conn, cursor, stmt, params, context, many):
        if stmt.lstrip().startswith(("SELECT", "WITH")):
            statements.append(stmt)

    event.listen(connection, "before_cursor_execute", record)
    try:
        yield statements
    finally:
        event.remove(connection, "before_cursor_execute", record)


def test_full_generated_page_and_usage_list_are_batched(studio):
    _, sessions, ids = studio
    pid, sid = UUID(ids["project"]), UUID(ids["shot"])
    with sessions() as db:
        root = db.get(Shot, sid)
        job = GenerationJob(
            project_id=pid,
            target_id=sid,
            status="succeeded",
            provider="mock",
            input_snapshot={"model_profile": {"display_name": "default"}},
        )
        blob = Blob(hash="a" * 64, storage_uri="test", size_bytes=1, mime="image/png")
        media = LibraryMedia(project_id=pid, name="video")
        db.add_all([job, blob, media])
        db.flush()
        generations = [
            Generation(
                id=UUID(int=n + 1),
                project_id=pid,
                job_id=job.id,
                target_id=sid,
                provider="mock",
                output_blob_hash=blob.hash,
            )
            for n in range(25)
        ]
        generations[-1].input_refs = {
            "adoption_source_id": str(generations[0].id),
            "routing": {"model_name": "chosen"},
        }
        root.selected_generation_id = generations[-1].id
        versions = [
            MediaVersion(
                media_id=media.id,
                ordinal=n,
                size_bytes=1,
                filename=str(n),
                fingerprint=str(n),
                status="ready",
            )
            for n in range(1, 25)
        ]
        db.add_all(generations + versions)
        db.flush()
        db.add_all(
            [MediaUsage(shot_id=sid, version_id=v.id, purpose="reference") for v in versions]
        )
        db.commit()

    with sessions() as db:
        with reads(db) as sql:
            page = generated.catalog(db, pid)
        assert len(sql) <= 3
        assert page["total"] == 25
        assert [r["id"].int for r in page["items"]] == list(range(1, 25))
        assert all(r["reference_available"] and r["model_name"] == "default" for r in page["items"])
        last = generated.catalog(db, pid, offset=24)["items"]
        assert len(last) == 1 and last[0]["model_name"] == "chosen"

        # The selected variant is outside the first page, but its original must be marked.
        with reads(db) as sql:
            grid = materials.catalog(db, pid, source="generated")
        assert len(sql) == 2
        assert "->> 'adoption_source_id'" in sql[-1]
        assert [r["id"].int for r in grid["items"] if r["adopted"]] == [1]
        assert materials.catalog(db, pid, source="generated", offset=24)["items"][0]["adopted"]

        with reads(db) as sql:
            uses = service.usages(db, pid, shot_id=sid)
        assert len(sql) == 1
        assert "chunk_hashes" not in sql[0] and "storyboard" not in sql[0]
        assert sorted(r["ordinal"] for r in uses) == list(range(1, 25))
        assert all(r["shot_title"] == "Test shot" and r["name"] == "video" for r in uses)
        media_id = uses[0]["media_id"]
        with reads(db) as sql:
            [upload] = service.catalog(db, pid)["items"]
        assert len(sql) == 3
        assert upload["usage_count"] == 24 and len(upload["versions"]) == 24
        assert all("chunk_hashes" not in stmt for stmt in sql)
        with reads(db) as sql:
            impact = service.impact(db, pid, media_id)
        assert len(sql) == 3
        assert impact["references"] == uses and not impact["can_trash"]


def test_mixed_pinned_and_floating_assets_and_project_diff(studio):
    client, sessions, ids = studio
    pid, sid = UUID(ids["project"]), UUID(ids["shot"])
    ctx = SimpleNamespace(project=SimpleNamespace(id=pid))
    with sessions() as db:
        fragment = PromptFragment(project_id=pid, code="P", name="look", text="green eyes")
        blob = Blob(hash="a" * 64, storage_uri="test", size_bytes=1, mime="image/png")
        assets = [
            Asset(project_id=pid, name=f"role {n}", code=str(n), type="character")
            for n in range(24)
        ]
        assets[-1].name = "role 100%"
        db.add_all([fragment, blob, *assets])
        db.flush()
        refs = []
        for n, asset in enumerate(assets):
            if n % 2:
                version = Version(
                    id=uuid4(),
                    project_id=pid,
                    entity_type="asset",
                    entity_id=asset.id,
                    version_no=1,
                    content={"name": f"saved {n}"},
                )
                db.add(version)
                refs.append(
                    schemas.AssetRefIn(
                        asset_id=asset.id, ref_mode="pinned", pinned_version_id=version.id
                    )
                )
            else:
                db.add(VisualIdentity(asset_id=asset.id, prompt_fragment_id=fragment.id))
                db.add(AssetReferenceImage(asset_id=asset.id, blob_hash=blob.hash))
                refs.append(schemas.AssetRefIn(asset_id=asset.id))
        foreign = uuid4()
        db.add(
            Version(
                id=foreign,
                project_id=ids["other"],
                entity_type="asset",
                entity_id=uuid4(),
                version_no=1,
                content={"name": "elsewhere"},
            )
        )
        db.commit()

    with sessions() as db:
        assert [a.name for a in assets_service.list_assets(db, pid, q="%")] == ["role 100%"]
        with reads(db) as sql:
            saved = shots.set_asset_refs(db, ctx, sid, refs)
        assert len(sql) <= 4
        assert [r.asset_id for r in saved] == [r.asset_id for r in refs]
        with reads(db) as sql:
            counts = assets_service.asset_counts(db, [r.asset_id for r in refs])
        assert len(sql) == 1
        for n, ref in enumerate(refs):
            assert counts[ref.asset_id] == (1 - n % 2, 0, 1)
        db.expunge_all()
        shot = db.get(Shot, sid)
        with reads(db) as sql:
            items = inputs.resolved(db, shot, preview=True)
        assert len(sql) <= 4
        assert len(items) == len(refs)
        for n, item in enumerate(items):
            if n % 2:
                assert item["name"] == f"saved {n}" and not item["hashes"]
            else:
                assert "green eyes" in item["parts"] and item["hashes"] == ["a" * 64]

    path = f"/api/v1/projects/{pid}/versions/diff"
    local = refs[1].pinned_version_id
    assert client.get(path, params={"from": local, "to": local}).json()["changed"] == {}
    for source, target in [(local, foreign), (foreign, local)]:
        assert client.get(path, params={"from": source, "to": target}).status_code == 404


def test_draft_batch_preserves_aliases_sources_and_bounded_reads(studio):
    _, sessions, ids = studio
    pid, sid = UUID(ids["project"]), UUID(ids["shot"])
    ctx = SimpleNamespace(project=SimpleNamespace(id=pid), user=SimpleNamespace(id=ids["user"]))
    with sessions() as db:
        scene = db.get(Scene, db.get(Shot, sid).scene_id)
        scene.script_position = 1
        scene.script_blocks = [{"id": "a", "block_type": "action", "text": "The guest arrives."}]
        asset = Asset(project_id=pid, name="Alice", code="A", type="character")
        db.add(asset)
        db.flush()
        member = SceneElement(
            scene_id=scene.id, kind="character", asset_id=asset.id, name="Alice", name_key="Alice"
        )
        db.add(member)
        db.flush()
        drafts = [
            StoryboardShotSuggestion(
                source_quotes=["The guest arrives."],
                subjects=[
                    ShotSubject(
                        type="character",
                        name="Visitor",
                        scene_element_id=str(member.id) if n == 0 else None,
                    )
                ],
            )
            for n in range(24)
        ]
        with reads(db) as sql:
            breakdown.create_drafts(db, ctx, scene, drafts)
        assert len(sql) <= 10
        assert db.scalar(select(func.count()).select_from(ShotAssetRef)) == len(drafts)
        assert db.scalar(select(func.count()).select_from(ShotScriptSource)) == len(drafts)
        assert set(db.scalars(select(ShotScriptSource.block_id))) == {"a"}
        for shot in db.scalars(select(Shot).where(Shot.id != sid)):
            shot.storyboard = {"unresolved_subjects": [{"type": "character", "name": "Visitor"}]}
        db.flush()
        with reads(db) as sql:
            assert shots.reconcile_references(db, ctx, scene.id) == len(drafts)
        assert len(sql) <= 10
        with reads(db) as sql:
            assert shots.reconcile_references(db, ctx, scene.id) == 0
        assert len(sql) == 2
        assert db.scalar(select(func.count()).select_from(ShotAssetRef)) == len(drafts)


def test_shot_board_uses_scene_chapter_then_script_chapter(studio):
    client, sessions, ids = studio
    pid, sid = UUID(ids["project"]), UUID(ids["shot"])
    with sessions() as db:
        scene = db.get(Scene, db.get(Shot, sid).scene_id)
        novel = Novel(project_id=pid, code="N", title="Novel")
        db.add(novel)
        db.flush()
        first, second = [Chapter(novel_id=novel.id, ordinal=n) for n in (1, 2)]
        db.add_all([first, second])
        db.flush()
        db.get(Script, scene.script_id).source_chapter_id = first.id
        other_scene = Scene(
            project_id=pid,
            script_id=scene.script_id,
            ordinal=2,
            code="B",
            adapted_from_chapter_id=second.id,
        )
        db.add(other_scene)
        db.flush()
        db.add(Shot(project_id=pid, scene_id=other_scene.id, code="B1", ordinal=1))
        db.commit()
        path = f"/api/v1/projects/{pid}/shots"
        first_id, second_id, novel_id = first.id, second.id, novel.id
    for chapter_id, code in [(first_id, "SH-1"), (second_id, "B1")]:
        [shot] = client.get(path, params={"chapter_id": chapter_id}).json()
        assert shot["code"] == code and shot["chapter_id"] == str(chapter_id)
    assert len(client.get(path, params={"novel_id": novel_id}).json()) == 2


def test_replayed_trash_does_not_enqueue_cleanup_or_audit_twice(studio):
    client, sessions, ids = studio
    pid, sid = UUID(ids["project"]), UUID(ids["shot"])
    with sessions() as db:
        media = LibraryMedia(project_id=pid, name="test")
        asset = Asset(project_id=pid, name="test", code="A", type="character")
        blob = Blob(hash="a" * 64, storage_uri="test", size_bytes=1, mime="image/png")
        job = GenerationJob(project_id=pid, target_id=sid, status="succeeded", provider="mock")
        db.add_all([media, asset, blob, job])
        db.flush()
        generation = Generation(
            project_id=pid,
            job_id=job.id,
            target_id=sid,
            provider="mock",
            output_blob_hash=blob.hash,
        )
        version = MediaVersion(
            media_id=media.id,
            ordinal=1,
            filename="test",
            fingerprint="a",
            size_bytes=1,
            status="ready",
        )
        db.add_all([version, generation])
        db.flush()
        db.add(
            MediaProcessingRun(
                version_id=version.id,
                provider="wise",
                source_hash=blob.hash,
                status="ready",
                attempts=1,
            )
        )
        entries = {"upload": media.id, "asset": asset.id, "generated": generation.id}
        db.commit()

    for source, item_id in entries.items():
        path = f"/api/v1/projects/{pid}/library/materials/{source}/{item_id}"
        for action in ("trash", "restore"):
            first = client.post(f"{path}/{action}")
            replay = client.post(f"{path}/{action}")
            assert first.is_success and replay.is_success
            assert first.json() == replay.json()
    with sessions() as db:
        cleanup = db.scalars(
            select(MediaProcessingRun).where(MediaProcessingRun.operation == "delete")
        ).all()
        assert len(cleanup) == 1
        actions = list(
            db.scalars(select(AuditLog.action).where(AuditLog.target_id.in_(entries.values())))
        )
        assert sorted(actions) == sorted(
            [
                "asset.delete",
                "asset.restore",
                "material.trash",
                "material.restore",
                "library.trash",
                "library.restore",
            ]
        )
