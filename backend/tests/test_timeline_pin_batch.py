"""Switching a take must preserve every existing edit without N+1 history reads."""

# ruff: noqa: F811
import uuid
from datetime import UTC, datetime

from sqlalchemy import event, func, select

from app.models.generation import Generation
from app.models.timeline import AudioTrack, Timeline, TimelineItem, TimelineRevision
from app.modules.generation import adoption
from app.modules.timeline import editing
from tests.test_harness_context import context
from tests.test_media_workflow import post_ok, studio  # noqa: F401
from tests.test_work_adoption import output


def test_batch_pin_keeps_active_and_archived_timelines_and_only_one_selection(studio):
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    shot = uuid.UUID(ids["shot"])
    first = output(client, root)
    payload = {"target_type": "shot", "target_id": str(shot), "expected_generation_id": None}
    selected = post_ok(client, root + f"/generations/{first['id']}/adopt", payload)
    old_id = uuid.UUID(selected["id"])
    second = output(client, root)
    with sessions() as db:
        source = db.get(Generation, uuid.UUID(second["id"]))
        # Force the selection code to handle a long variant history.
        db.add_all([
            Generation(
                project_id=source.project_id, job_id=source.job_id, provider="local",
                target_type="shot", target_id=shot, output_type="image",
                output_blob_hash=source.output_blob_hash,
            )
            for _ in range(128)
        ])
        timelines = [
            Timeline(
                project_id=source.project_id, name=f"剪辑 {n}", revision=n,
                deleted_at=datetime.now(UTC) if n % 8 == 0 else None,
                subtitles=[{"start_ms": 200, "end_ms": 900, "text": f"第 {n} 版"}],
            )
            for n in range(64)
        ]
        db.add_all(timelines)
        db.flush()
        rows = [(t.id, t.revision, bool(t.deleted_at)) for t in timelines]
        for tid, _, _ in rows:
            db.add_all([
                TimelineItem(
                    timeline_id=tid, ordinal=i, duration_ms=1200, shot_id=shot,
                    generation_id=source.id if i == 3 else None,
                ) for i in range(4)
            ])
            for n in [2, 1]:
                db.add(AudioTrack(
                    timeline_id=tid,
                    config={
                        "name": f"音轨 {n}", "_ordinal": n, "duration_ms": 1000,
                        "generation_id": str(uuid.uuid4()),
                    },
                ))
        db.commit()

    with sessions() as db:
        ctx = context(db, ids)
        statements = []

        def capture(_conn, _cursor, sql, *_):
            statements.append(sql)

        conn = db.connection()
        event.listen(conn, "before_cursor_execute", capture)
        result = adoption.adopt(
            db, ctx, uuid.UUID(second["id"]),
            adoption.Adopt(target_type="shot", target_id=shot, expected_generation_id=old_id),
        )
        event.remove(conn, "before_cursor_execute", capture)
        print("Switching 64 timelines / 256 clips / 128 variants:", len(statements), "queries")
        assert len(statements) <= 40
        assert result.is_selected
        new_id = result.id
        db.commit()

    with sessions() as db:
        assert db.scalars(
            select(Generation.id).where(Generation.target_id == shot, Generation.is_selected)
        ).all() == [new_id]
        assert db.scalar(select(func.count()).select_from(TimelineItem).where(
            TimelineItem.shot_id == shot, TimelineItem.generation_id == old_id,
        )) == 192
        versions = {v.timeline_id: v for v in db.scalars(select(TimelineRevision))}
        assert len(versions) == 56
        for tid, before, archived in rows:
            t = db.get(Timeline, tid)
            assert t.revision == before + 1
            if archived:
                assert tid not in versions
                continue
            version = versions[tid]
            assert version.revision == t.revision
            assert version.snapshot == editing.document(db, t.project_id, tid)
            assert [a["name"] for a in version.snapshot["audio"]] == ["音轨 1", "音轨 2"]
            assert version.snapshot["items"][-1]["generation_id"] == second["id"]
            assert version.snapshot["subtitles"][0]["text"] == f"第 {before} 版"
