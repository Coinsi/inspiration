"""The approval, working document, history and editor all see one atomic save."""
# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import select

from app.models.timeline import TimelineRevision
from app.models.work import WorkTimeline
from app.modules.timeline import editing, schemas
from tests.test_agent_timeline_exports import line
from tests.test_harness_context import context
from tests.test_harness_editing_tools import work
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_production_scaling import queries


@pytest.mark.parametrize("links", [0, 1, 4])
def test_many_clips_history_and_working_document_share_one_capture(studio, links):
    _, sessions, ids = studio
    args, _ = line(studio, repeated=96)
    tid = uuid.UUID(args["timeline_id"])
    works = [uuid.UUID(work(studio)) for _ in range(links)]
    with sessions.begin() as db:
        db.add_all([WorkTimeline(work_id=wid, timeline_id=tid) for wid in works])
    with sessions.begin() as db:
        ctx = context(db, ids)
        before = editing.document(db, ctx.project.id, tid)
        change = schemas.TimelineDocumentIn.model_validate(before)
        change.items[5].duration_ms = 630
        change.items[8].note = "回望"
        change.audio[0].gain_db = -6.5
        change.subtitles[0].text = "返航"
        change.visuals[0].opacity = 0.9
        with queries(db) as first:
            updated = editing.save_document(db, ctx, tid, change)
        with queries(db) as second:
            last = schemas.TimelineDocumentIn.model_validate(updated)
            last.items[0].gap_before_ms = 50
            after = editing.save_document(db, ctx, tid, last)
        print("96 clips", links, "links, first / next SELECTs", len(first), len(second))
        assert before["revision"] + 2 == after["revision"]
        assert after["items"][0]["gap_before_ms"] == 50
        assert updated["items"][0]["gap_before_ms"] == 0
        history = {
            r.revision: r.snapshot for r in db.scalars(
                select(TimelineRevision).where(TimelineRevision.timeline_id == tid)
            )
        }
        assert history[before["revision"]] == before
        assert history[updated["revision"]] == updated
        assert history[after["revision"]] == after
        assert editing.document(db, ctx.project.id, tid) == after
        for wid in works:
            from app.modules.engineering.documents import read_revision

            link = db.get(WorkTimeline, (wid, tid))
            _, record = read_revision(
                db, wid, uuid.uuid5(wid, "sequence:" + str(tid)), link.document_revision,
            )
            # Engineering hashes exclude the editor's revision counter. The
            # revision is addressed by the immutable work document instead.
            assert record.payload["editor"] == schemas.TimelineDocumentIn.model_validate(
                after
            ).model_dump(mode="json", exclude={"revision"})
            frozen = record.payload["render_snapshot"]
            assert frozen["clips"][0]["gap_before_ms"] == 50
            assert frozen["tracks"]["subtitles"][0]["text"] == "返航"
            assert frozen["tracks"]["audio"][0]["gain_db"] == -6.5
            assert frozen["tracks"]["visuals"][0]["opacity"] == 0.9
        assert max(len(first), len(second)) <= 26


@pytest.mark.parametrize("case", ["foreign", "stale", "corrupt"])
def test_work_ownership_or_version_failure_rolls_back_entire_save(studio, case):
    from app.core.errors import Conflict, NotFound
    from app.models.engineering import EngineeringDocumentRevision
    from app.models.work import CreativeWork

    _, sessions, ids = studio
    args, _ = line(studio)
    tid = uuid.UUID(args["timeline_id"])
    wid = uuid.UUID(work(studio))
    with sessions.begin() as db:
        ctx = context(db, ids)
        db.add(WorkTimeline(work_id=wid, timeline_id=tid))
        db.flush()
        doc = schemas.TimelineDocumentIn.model_validate(editing.document(db, ctx.project.id, tid))
        before = editing.save_document(db, ctx, tid, doc)
    with sessions.begin() as db:
        link = db.get(WorkTimeline, (wid, tid))
        revision = link.document_revision
        if case == "foreign":
            db.get(CreativeWork, wid).project_id = ids["other"]
        elif case == "stale":
            link.document_revision = 9999
        else:
            doc_id = uuid.uuid5(wid, "sequence:" + str(tid))
            db.get(EngineeringDocumentRevision, (doc_id, revision)).content_hash = "a" * 64
    with pytest.raises((Conflict, NotFound)), sessions.begin() as db:
        change = schemas.TimelineDocumentIn.model_validate(before)
        change.items[1].duration_ms = 1300
        editing.save_document(db, context(db, ids), tid, change)
    with sessions() as db:
        assert editing.document(db, uuid.UUID(ids["project"]), tid) == before
        assert not db.scalar(select(TimelineRevision.id).where(
            TimelineRevision.timeline_id == tid, TimelineRevision.revision > before["revision"]
        ))



def test_newly_locked_revision_does_not_capture_old_orm_rows(studio):
    from app.models.timeline import Timeline

    _, sessions, ids = studio
    args, _ = line(studio)
    tid = uuid.UUID(args["timeline_id"])
    with sessions() as db:
        ctx = context(db, ids)
        old = editing.capture(db, db.get(Timeline, tid))
        with sessions.begin() as other:
            change = schemas.TimelineDocumentIn.model_validate(old.document)
            change.items[0].note = "后来加的"
            change.audio[0].gain_db = -8
            expected = editing.save_document(other, context(other, ids), tid, change)
        assert old.items[0].note is None and old.audio[0].config["gain_db"] == 0
        current = editing.capture(db, editing.lock(db, ctx.project.id, tid))
        assert current.document == expected
        assert current.document["items"][0]["note"] == "后来加的"
        assert current.document["audio"][0]["gain_db"] == -8
