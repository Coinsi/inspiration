"""Batch final cuts freeze shared and repeated shots without per-shot SQL."""

# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import event, select

from app.core.errors import Conflict
from app.models.shot import Shot
from app.models.timeline import Cut, Timeline, TimelineItem
from app.models.versioning import BaselineItem, Version
from app.modules.timeline import service
from tests.test_harness_context import context
from tests.test_media_workflow import studio  # noqa: F401


def test_two_baselines_freeze_96_clips_and_64_versions_with_bounded_sql(studio):
    _, sessions, ids = studio
    with sessions() as db:
        source = db.get(Shot, uuid.UUID(ids["shot"]))
        project = source.project_id
        shots = [source] + [
            Shot(project_id=project, scene_id=source.scene_id, code=f"B{i}", ordinal=i + 1)
            for i in range(1, 64)
        ]
        t = Timeline(project_id=project, name="片头")
        db.add_all([*shots, t])
        db.flush()
        shot_ids = [s.id for s in shots]
        for i in range(96):
            db.add(TimelineItem(
                timeline_id=t.id, ordinal=i, shot_id=shot_ids[i % 64],
                in_point_ms=i * 200, duration_ms=1000,
            ))
        cuts = [
            Cut(name=f"剪辑 {n}", code=f"trial-{n}", project_id=project, timeline_id=t.id)
            for n in [1, 2]
        ]
        db.add_all(cuts)
        db.flush()
        cuts[1].name = "长" * 255
        cut_ids = [cut.id for cut in cuts]
        db.commit()

    with sessions() as db:
        ctx = context(db, ids)
        preview = service.prepare_cut(db, ctx, cut_ids[0])
        with pytest.raises(Conflict):
            service.freeze_prepared_cut(db, ctx, preview)
        stale = service.prepare_cut(db, ctx, cut_ids[0], lock=True)
        db.commit()
        with pytest.raises(Conflict):
            service.freeze_prepared_cut(db, ctx, stale)

    for number, cut_id in enumerate(cut_ids, 1):
        with sessions() as db:
            ctx = context(db, ids)
            queries = []

            def capture(_conn, _cursor, sql, *_, observed=queries):
                observed.append(sql)

            event.listen(db.connection(), "before_cursor_execute", capture)
            baseline = service.finalize_cut(db, ctx, cut_id)
            print("Freeze 96 clips/64 shots", number, len(queries), "queries")
            assert len(queries) <= 24
            versions = db.scalars(
                select(Version)
                .join(BaselineItem, BaselineItem.version_id == Version.id)
                .where(BaselineItem.baseline_id == baseline.id)
            ).all()
            assert len(versions) == 65 and len(baseline.name) <= 128
            assert all(v.is_locked and v.status == "locked" for v in versions)
            assert all(v.version_no == number for v in versions if v.entity_id != shot_ids[0])
            repeated = [v for v in versions if v.entity_id in shot_ids[:32]]
            assert len(repeated) == 32
            assert all(len(v.content["timeline_items"]) == 2 for v in repeated)
            assert all(
                v.content["timeline_items"][1]["in_point_ms"]
                == v.content["timeline_items"][0]["in_point_ms"] + 64 * 200
                for v in repeated
            )
            db.commit()
