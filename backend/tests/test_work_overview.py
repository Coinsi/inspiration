"""Real work summaries must never adopt, attach or pin anything."""

# ruff: noqa: F811
import uuid
from datetime import UTC, datetime

from sqlalchemy import event, select

from app.models.creation import Creation
from app.models.generation import Generation
from app.models.narrative import Script
from app.models.shot import Shot
from app.models.timeline import TimelineItem
from app.models.work import CreativeWork
from app.modules.conversation.work_overview import overview
from tests.test_engineering_timeline import prepared
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def test_overview_resolves_selected_takes_and_working_edits_without_mutation(studio):
    client, sessions, ids, engineering, tid, _ = prepared(studio)
    work_path = engineering.removesuffix("/engineering")
    wid = work_path.split("/")[-1]
    url = f"/api/v1/projects/{ids['project']}/works/overview"
    preview = work_path + f"/timelines/{tid}/preview"
    assert client.get(preview).status_code == 404
    with sessions.begin() as db:
        work = db.get(CreativeWork, uuid.UUID(wid))
        work.script_id = db.scalar(select(Script.id).where(Script.project_id == work.project_id))
        shot = db.get(Shot, uuid.UUID(ids["shot"]))
        take = db.scalar(select(Generation).where(Generation.target_id == shot.id))
        shot.selected_generation_id = take.id
        chosen = str(take.id)
        db.scalar(select(TimelineItem)).generation_id = None
        db.add(Shot(project_id=shot.project_id, scene_id=shot.scene_id, code="S-2", ordinal=2))
        creation = Creation(
            project_id=work.project_id, created_by=ids["user"], work_id=work.id,
            request_key=uuid.uuid4(), title="另一段", request={},
        )
        db.add(creation)
        db.flush()
        db.add(Generation(
            project_id=work.project_id, job_id=take.job_id, provider="mock",
            target_type="creation", target_id=creation.id, output_type="video",
            output_blob_hash=take.output_blob_hash,
        ))
    post_ok(client, work_path + "/timelines", {"timeline_id": tid})
    assert client.get(url + f"?work_id={uuid.uuid4()}").status_code == 404
    for mode in ("", f"?work_id={wid}"):
        result = client.get(url + mode)
        assert result.status_code == 200, result.text
        info = result.json()["items"][0]
        assert (info["scenes"], info["shots"], info["selected"]) == (1, 2, 1)
        assert (info["images"], info["videos"], info["cover"]) == (1, 1, "a" * 64)
        assert info["timelines"][0]["clip_count"] == 1
        assert not info["engineering_revision"]
        if mode:
            assert info["frames"][0]["poster"] == "a" * 64 and info["first_scene_id"]
            assert info["media"][0]["selected"] and len(info["media"]) == 2
        else:
            assert info["frames"] == info["media"] == []
    assert client.get(preview).json()["items"][0]["generation_id"] == chosen
    with sessions.begin() as db:
        assert db.scalar(select(TimelineItem)).generation_id is None
        db.get(Shot, uuid.UUID(ids["shot"])).deleted_at = datetime.now(UTC)
    info = client.get(url + f"?work_id={wid}").json()["items"][0]
    assert info["shots"] == 1 and info["images"] == info["selected"] == 0
    assert client.get(engineering).json()["revision"] == 0


def test_media_preview_and_full_gallery_share_scope_and_stable_order(studio):
    client, sessions, ids, engineering, *_ = prepared(studio)
    work_path = engineering.removesuffix("/engineering")
    wid = work_path.split("/")[-1]
    with sessions.begin() as db:
        work = db.get(CreativeWork, uuid.UUID(wid))
        work.script_id = db.scalar(select(Script.id).where(Script.project_id == work.project_id))
        shot = db.get(Shot, uuid.UUID(ids["shot"]))
        take = db.scalar(select(Generation).where(Generation.target_id == shot.id))
        shot.selected_generation_id = take.id
        chosen = str(take.id)
        db.add_all(Generation(
            project_id=work.project_id, job_id=take.job_id, provider="mock",
            target_type="shot", target_id=shot.id, output_type="image",
            output_blob_hash=take.output_blob_hash,
        ) for _ in range(26))
        private = CreativeWork(project_id=ids["other"], created_by=ids["user"], title="private")
        db.add(private)
        db.flush()
        other = str(private.id)
    preview = client.get(f"/api/v1/projects/{ids['project']}/works/overview?work_id={wid}").json()
    work = preview["items"][0]
    assert work["images"] == 27 and len(work["media"]) == 8
    url = work_path + "/media"
    assert client.get(url.replace(wid, other)).status_code == 404
    first = client.get(url).json()
    tail = client.get(url + "?offset=24").json()
    assert first["has_more"] and len(first["items"]) == 24
    assert not tail["has_more"] and len(tail["items"]) == 3
    ordered = [row["id"] for row in first["items"] + tail["items"]]
    assert ordered[0] == chosen and ordered[:8] == [row["id"] for row in work["media"]]
    assert len(set(ordered)) == 27


def test_work_index_is_paged_and_uses_fixed_queries(studio):
    _, sessions, ids, *_ = prepared(studio)
    project = uuid.UUID(ids["project"])
    with sessions.begin() as db:
        for i in range(30):
            db.add(CreativeWork(
                project_id=project, created_by=ids["user"], title=str(i),
            ))
        db.add(CreativeWork(project_id=ids["other"], created_by=ids["user"], title="private"))
    sql = []
    with sessions() as db:
        event.listen(db.connection(), "before_cursor_execute", lambda *args: sql.append(args[2]))
        result = overview(db, project)
        assert len(sql) <= 4
        assert len(result["items"]) == 24 and result["has_more"]
        tail = overview(db, project, offset=24)
        assert not tail["has_more"]
        rows = [*result["items"], *tail["items"]]
        assert len({w["id"] for w in rows}) == 31 and all(w["title"] != "private" for w in rows)
