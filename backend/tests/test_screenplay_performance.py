"""Database work for a connected screenplay edit must not scale with every scene."""

# ruff: noqa: F811
import threading
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import UTC, datetime

import pytest
from sqlalchemy import event, select

from app.models.identity import CodeSequence, Project
from app.models.narrative import Scene, SceneElement
from app.models.shot import Shot, ShotScriptSource
from app.modules.narrative import service
from app.platform import coding
from tests.test_harness_context import context
from tests.test_media_workflow import studio  # noqa: F401


@contextmanager
def measured(db):
    connection = db.connection()
    statements = Counter()

    def record(conn, cursor, statement, *args):
        statements[statement.split(maxsplit=1)[0].upper()] += 1

    event.listen(connection, "before_cursor_execute", record)
    try:
        yield statements
    finally:
        event.remove(connection, "before_cursor_execute", record)


def script_blocks(change="雨"):
    blocks = []
    for i in range(20):
        blocks.extend([
            {"id": f"h{i}", "block_type": "scene_heading", "text": f"海港{i}"},
            {"id": f"a{i}", "block_type": "action", "text": f"{change}落下{i}"},
            {"id": f"p{i}", "block_type": "character", "text": "林遥"},
            {"id": f"d{i}", "block_type": "dialogue", "text": f"第{i}次返航"},
        ])
    return blocks


def test_twenty_scene_creation_revision_and_reorder_have_bounded_round_trips(studio):
    _, sessions, ids = studio
    with sessions.begin() as db:
        ctx = context(db, ids)
        script = service.create_script(db, ctx, "返航")
        with measured(db) as create:
            service.update_script_blocks(
                db, ctx, script.id, script_blocks(), script.content_revision
            )
        scenes = list(db.scalars(
            select(Scene).where(Scene.script_id == script.id).order_by(Scene.ordinal)
        ))
        assert len(scenes) == 20
        assert [s.code for s in scenes] == [f"SC-{n:04d}" for n in range(1, 21)]
        assert [s.title for s in scenes] == [f"海港{n}" for n in range(20)]
        keys = [s.id for s in scenes]
        roster = set(db.scalars(select(SceneElement.id).where(SceneElement.scene_id.in_(keys))))
        assert len(roster) == 40
        # Each scene has a legacy shot with no source, plus a source-pinned one.
        manual = [
            Shot(scene_id=s.id, project_id=s.project_id, ordinal=1, code=f"{s.code}-SH001")
            for s in scenes
        ]
        pinned = [
            Shot(scene_id=s.id, project_id=s.project_id, ordinal=2, code=f"{s.code}-SH002")
            for s in scenes
        ]
        db.add_all([*manual, *pinned])
        db.flush()
        for i, shot in enumerate(pinned):
            for j in range(max(0, i - 1), i + 1):
                db.add(ShotScriptSource(
                    shot_id=shot.id, scene_id=scenes[j].id, block_id=f"a{j}",
                    accepted_text=f"雨落下{j}", current_text=f"雨落下{j}",
                ))
        db.flush()
        revised = script_blocks("雪")
        with measured(db) as edit:
            service.update_script_blocks(db, ctx, script.id, revised, script.content_revision)
        assert set(db.scalars(
            select(SceneElement.id).where(SceneElement.scene_id.in_(keys))
        )) == roster
        data = list(db.scalars(
            select(ShotScriptSource).where(ShotScriptSource.scene_id.in_(keys))
        ))
        assert len(data) == 20 + 20 + 19
        assert all("雨落下" in r.accepted_text and "雪落下" in r.current_text for r in data)
        last = scenes[-1].id
        # Reverse the first 19 scenes and detach the last. All continuity links
        # must visibly go stale, while direct links keep the original identities.
        changed = [b for i in reversed(range(19)) for b in revised[i * 4:i * 4 + 4]]
        with measured(db) as reorder:
            service.update_script_blocks(db, ctx, script.id, changed, script.content_revision)
        assert [s.id for s in script.screenplay] == list(reversed(keys[:-1]))
        assert scenes[-1].script_position is None
        direct = {row.id: row.scene_id for row in [*manual, *pinned]}
        data = list(db.scalars(
            select(ShotScriptSource).where(ShotScriptSource.scene_id.in_(keys))
            .execution_options(populate_existing=True)
        ))
        assert len(data) == 59
        for row in data:
            if row.scene_id == last or row.scene_id != direct[row.shot_id]:
                assert row.current_text is None
            else:
                assert "雪落下" in row.current_text
            assert "雨落下" in row.accepted_text
        print("20 scene SQL", create, edit, reorder, flush=True)
        for group in (create, edit, reorder):
            assert group["SELECT"] <= 18
            assert group.total() <= 29


def test_first_code_allocations_in_separate_transactions_are_unique(studio):
    _, sessions, ids = studio
    project_id = uuid.UUID(ids["project"])
    clients = 4
    start = threading.Barrier(clients, timeout=30)
    raced = threading.Barrier(clients, timeout=30)

    def allocate(_):
        with sessions.begin() as db:
            project = db.get(Project, project_id)
            connection = db.connection()

            def pause_after_missing_counter(conn, cursor, statement, *args):
                if statement.lstrip().startswith("SELECT") and "code_sequence" in statement:
                    raced.wait()

            event.listen(connection, "after_cursor_execute", pause_after_missing_counter)
            try:
                start.wait()
                return coding.next_code(db, project, "outline")
            finally:
                event.remove(connection, "after_cursor_execute", pause_after_missing_counter)

    with ThreadPoolExecutor(max_workers=clients) as pool:
        assert sorted(pool.map(allocate, range(clients))) == [f"OL-{n:04d}" for n in range(1, 5)]
    with sessions() as db:
        row = db.get(CodeSequence, (project_id, "outline"))
        assert row.next_seq == 5


def test_code_ranges_follow_template_rollback_and_refresh_cached_counter(studio):
    _, sessions, ids = studio
    pid = uuid.UUID(ids["project"])
    with sessions.begin() as db:
        project = db.get(Project, pid)
        project.settings = {"coding": {"prefix": {"scene": "幕"}, "width": 2}}
        db.flush()
        with measured(db) as sql:
            assert coding.reserve_codes(db, project, "scene", 0) == []
            assert coding.reserve_codes(db, project, "scene", 3) == ["幕-01", "幕-02", "幕-03"]
        assert sql == {"INSERT": 1}
        seq = db.get(CodeSequence, (pid, "scene"))
        with db.begin_nested() as savepoint:
            assert coding.next_code(db, project, "scene") == "幕-04"
            assert seq.next_seq == 5
            savepoint.rollback()
        assert coding.reserve_codes(db, project, "scene", 2) == ["幕-04", "幕-05"]
        assert seq.next_seq == 6
        assert coding.next_code(db, project, "novel") == "NV-01"
        assert coding.next_code(db, db.get(Project, ids["other"]), "scene") == "SC-0001"


@pytest.mark.parametrize("edit", ["blocks", "append"])
def test_locked_script_lookup_rejects_deletion_after_the_first_read(studio, edit):
    from app.core.errors import NotFound
    from app.models.narrative import Script
    from app.modules.narrative import schemas

    _, sessions, ids = studio
    with sessions.begin() as db:
        key = service.create_script(db, context(db, ids), "夜航").id
    with sessions() as db:
        ctx = context(db, ids)
        retained = service.get_script(db, ctx.project.id, key)
        assert retained.deleted_at is None
        with sessions.begin() as other:
            other.get(Script, key).deleted_at = datetime.now(UTC)
        with pytest.raises(NotFound):
            if edit == "blocks":
                service.update_script_blocks(db, ctx, key, script_blocks()[:4])
            else:
                service.apply_scenes(
                    db, ctx, key, schemas.ApplyScenesIn(scenes=[{"title": "不应写入"}])
                )
        assert not db.scalar(select(Scene.id).where(Scene.script_id == key))


def test_read_and_write_together_use_one_copy_of_the_live_scenes(studio):
    _, sessions, ids = studio
    with sessions.begin() as db:
        ctx = context(db, ids)
        key = service.create_script(db, ctx, "大潮").id
        service.update_script_blocks(db, ctx, key, script_blocks())
    with sessions.begin() as db:
        ctx = context(db, ids)
        statements = []

        def record(conn, cursor, query, *args):
            if query.lstrip().startswith("SELECT") and "scene.script_blocks" in query:
                statements.append(query)

        connection = db.connection()
        event.listen(connection, "before_cursor_execute", record)
        try:
            saved = service.update_script_blocks(db, ctx, key, script_blocks("风"))
            assert saved.content_blocks == script_blocks("风")
            assert len(saved.screenplay) == 20
            assert len(statements) == 1 and "FOR UPDATE" in statements[0]
        finally:
            event.remove(connection, "before_cursor_execute", record)