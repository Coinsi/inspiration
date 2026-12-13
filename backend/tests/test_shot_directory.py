"""Project-scoped directory projections used by the workbench and editors."""

# ruff: noqa: F811
import uuid
from datetime import UTC, datetime

from sqlalchemy import select

from app.models.generation import Generation
from app.models.narrative import Chapter, Novel, Scene, Script
from app.models.shot import Shot
from app.modules.narrative import service as narrative
from app.modules.shot import choices, service
from tests.test_conversation_batching import sql
from tests.test_conversation_media_progress import persisted_job, saved_output
from tests.test_media_workflow import studio  # noqa: F401


def test_96_previews_match_the_selected_shots_in_one_query(studio):
    client, sessions, ids = studio
    pid = uuid.UUID(ids["project"])
    with sessions.begin() as db:
        original = db.scalar(select(Shot))
        scene = db.get(Scene, original.scene_id)
        records = [original] + [
            Shot(project_id=pid, scene_id=scene.id, code=f"Q{i}", ordinal=i)
            for i in range(2, 97)
        ]
        db.add_all(records[1:])
        db.flush()
        job = persisted_job(db, ids, status="succeeded")
        baseline = saved_output(db, ids, job)
        outputs = [baseline] + [
            Generation(
                project_id=pid, job_id=job.id, target_type="shot", target_id=s.id, provider="mock",
                output_type="video" if index % 2 else "image",
                output_blob_hash=baseline.output_blob_hash,
                params={"secret": "x" * 16000}, prompt_snapshot="private",
            )
            for index, s in enumerate(records[1:], 1)
        ]
        db.add_all(outputs[1:])
        db.flush()
        for shot, generation in zip(records, outputs, strict=True):
            shot.selected_generation_id = generation.id
        records[-1].selected_generation_id = None
        records[-2].selected_generation_id = baseline.id
        outputs[-3].target_type = "asset"
        outputs[-4].project_id = ids["other"]
        db.flush()
        with sql(db) as statements:
            shots = {row.id: row for row in service.list_all_shots(db, pid)}
            scenes = narrative.list_all_scenes(db, pid)
        assert len(statements) == 2
        assert "prompt_snapshot" not in statements[0] and "generation.params" not in statements[0]
        assert len(scenes) == 1 and len(shots) == 96
        assert scenes[0].script_title == "Test script"
        assert {row.script_id for row in shots.values()} == {scenes[0].script_id}
        for shot, output in zip(records[:-4], outputs[:-4], strict=True):
            preview = shots[shot.id].selected_preview
            assert preview.generation_id == output.id
            assert preview.type == output.output_type
            assert preview.blob_hash == baseline.output_blob_hash
        for shot in records[-4:-1]:
            preview = shots[shot.id].selected_preview
            assert preview.generation_id == shot.selected_generation_id
            assert preview.blob_hash is None and preview.type is None
        assert shots[records[-1].id].selected_preview is None

        original.description = "望远镜" * 300 + "船灯 100%"
        scene.summary = "回忆" * 900
        db.flush()
        with sql(db) as queries:
            sources = choices.sources(db, pid)
            page = choices.page(db, pid)
        assert len(queries) == 2 and len(sources) == 1
        assert sources[0]["id"] == scene.script_id
        for field in ("storyboard", "prompt_snapshot", "parameters", "script_blocks", "summary"):
            assert "." + field not in queries[1]
        assert len(page["items"]) == 30 and page["total"] == 96
        seen = [item["id"] for item in page["items"]]
        while page["next_after"]:
            page = choices.page(db, pid, after=page["next_after"])
            seen.extend(row["id"] for row in page["items"])
        assert len(seen) == len(set(seen)) == 96
        (brief,) = choices.page(db, pid, q="船灯 100%")["items"]
        assert brief["id"] == original.id and len(brief["description"]) == 240
        (detail,) = choices.page(db, pid, shot_id=original.id)["items"]
        assert detail["description"] == original.description
        assert detail["scene_summary"] == scene.summary
        assert detail["selected_preview"]["blob_hash"] == baseline.output_blob_hash
        assert choices.page(db, pid, unlinked=True)["items"] == []
        assert choices.page(db, pid, q="TEST SCRIPT")["total"] == 96
        assert choices.page(db, ids["other"], shot_id=original.id)["items"] == []
        assert choices.sources(db, ids["other"]) == []
    result = client.get(f"/api/v1/projects/{pid}/shots")
    assert result.status_code == 200 and "private" not in result.text
    choices_url = f"/api/v1/projects/{pid}/shots/choices"
    reply = client.get(choices_url)
    assert reply.status_code == 200 and len(reply.json()["items"]) == 30
    assert client.get(choices_url, params={"q": "X" * 121}).status_code == 422
    assert client.get(choices_url, params={"script_id": str(uuid.uuid4())}).json()["total"] == 0
    assert client.get(f"/api/v1/projects/{pid}/shots/sources").json()[0]["title"] == "Test script"
    available = [(row["selected_preview"] or {}).get("blob_hash") for row in result.json()]
    assert sum(bool(item) for item in available) == 92


def test_foreign_chapters_and_deleted_scripts_are_not_offered_as_current_sources(studio):
    _, sessions, ids = studio
    pid = uuid.UUID(ids["project"])
    with sessions.begin() as db:
        shot = db.scalar(select(Shot))
        scene = db.get(Scene, shot.scene_id)
        script = db.get(Script, scene.script_id)
        other = Novel(project_id=ids["other"], code="N10", title="hidden")
        db.add(other)
        db.flush()
        chapter = Chapter(novel_id=other.id, ordinal=1, title="private")
        db.add(chapter)
        db.flush()
        script.source_chapter_id = chapter.id
        scene.script_anchor = "removed"
        db.flush()
        for read in [narrative.list_all_scenes, service.list_all_shots]:
            (row,) = read(db, pid)
            assert row.chapter_title is row.novel_title is None
            assert read(db, pid, chapter_id=chapter.id) == []
        assert service.list_all_shots(db, pid)[0].script_id is None
        scene.script_anchor = None
        script.deleted_at = datetime.now(UTC)
        db.flush()
        assert narrative.list_all_scenes(db, pid)[0].script_title is None
        assert service.list_all_shots(db, pid)[0].script_title is None
        assert choices.sources(db, pid) == []
        assert choices.page(db, pid, unlinked=True)["total"] == 1
        assert choices.page(db, pid, script_id=script.id)["total"] == 0
