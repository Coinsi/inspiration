"""Project text tools use real PostgreSQL, not a mock keyword finder."""

# ruff: noqa: F811
import uuid
from datetime import UTC, datetime

import pytest
from pydantic import ValidationError
from sqlalchemy import event, select

from app.core.errors import Conflict, NotFound
from app.models.narrative import Chapter, Novel, Scene
from app.modules.harness import text_tools as text
from app.modules.tools.contracts import ToolContext
from tests.test_book_reading import ask, book, turn
from tests.test_harness_context import context
from tests.test_library_migrations import (  # noqa: F401
    library_migration_schema,
    seed_legacy_library,
)
from tests.test_media_workflow import studio  # noqa: F401


def test_scoped_search_and_read(studio, monkeypatch):
    _, sessions, ids = studio
    ref = book(studio, 84)
    with sessions() as db:
        record = db.scalar(select(Chapter).where(Chapter.ordinal == 53))
        record.content = "风声。" * 850 + "齐念在孤舟上看见灯火。第二次见到齐念是春夜。"
        db.commit()
        target = record.id
        tc = ToolContext()
        ctx = context(db, ids)
        first = text.search_text(db, ctx, tc, text.SearchText(query="齐念"))
        assert first["matched_files"] == 1
        assert first["hits"][0]["offset"] == 2550
    rid, _, pin, _ = ask(studio, monkeypatch, ref)
    assert turn(sessions, rid) == "queued"
    assert turn(sessions, rid) == "succeeded"
    with sessions() as db:
        ctx = context(db, ids)
        tc = ToolContext(input_context={"project_files": [pin]})
        queries = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: queries.append(a[2]))

        def search(**args):
            return text.search_text(db, ctx, tc, text.SearchText(**args))

        result = search(terms=["齐念", "孤舟"], mode="all")
        assert len(queries) == 2 and result["hits"] == first["hits"]
        hit = result["hits"][0]
        count = search(query="齐念", count_occurrences=True)
        assert count["matched_files"] == 1 and count["literal_occurrences"] == 2
        assert search(query="晚风", count_occurrences=True)["literal_occurrences"] == 0
        assert (
            search(query="打捞队", count_occurrences=True, limit=2)["literal_occurrences"] == 81 * 6
        )
        by_title = search(query="第53章", field="title")
        assert by_title["matched_files"] == 1 and by_title["hits"][0]["offset"] == 0
        assert by_title["hits"][0]["id"] == str(target)
        assert hit["id"] == str(target) and hit["ordinal"] == 53
        assert "孤舟" in hit["excerpt"] and hit["parent_name"] == "归途"
        assert search(query="齐念.{0,10}(灯火|星光)", mode="grep")["hits"] == [hit]
        assert not search(query="齐念.{0,1}灯火", mode="grep")["hits"]
        assert search(query="齐念|孤舟", mode="grep")["hits"] == [hit]
        more = search(id=target, query="齐念", start=2551)["hits"][0]
        assert more["offset"] > hit["offset"] and more["hit"] != hit["hit"]
        assert search(query="齐念", order="reverse")["hits"] == [more]
        assert search(query="打捞队", order="reverse", limit=1)["hits"][0]["ordinal"] == 84
        assert search(query="打捞队", order="position", limit=1)["hits"][0]["ordinal"] == 2
        focused = search(terms=["齐念", "孤舟"], mode="all", focus="孤舟")
        assert focused["hits"][0]["offset"] == 2553
        with pytest.raises(ValidationError):
            text.SearchText(terms=["孤舟"], mode="all", focus="齐念")
        assert not search(query="齐念", to_ordinal=52)["hits"]
        assert not search(query="齐念", from_ordinal=54)["hits"]
        assert not search(query="齐念", parent_id=uuid.uuid4())["hits"]
        broad = search(query="打捞队")
        assert broad["matched_files"] == 81 and broad["next_offset"] == 12
        assert broad["hits"][-1]["ordinal"] == 84
        assert not (
            {h["id"] for h in broad["hits"]}
            & {h["id"] for h in search(query="打捞队", offset=12)["hits"]}
        )
        tc.input_context["text_matches"] = [hit, more, *broad["hits"]]
        queries.clear()
        assert search(query="齐念", within_hit=hit["hit"], start=2551)["hits"] == [more]
        assert len(queries) == 2
        tags = [hit["hit"], more["hit"], *[h["hit"] for h in broad["hits"][:10]]]
        queries.clear()
        data = text.read_context(db, ctx, tc, text.ReadContext(hits=tags))
        assert len(queries) == 2 and len(data["sources"]) == 12
        assert data["sources"][0]["text"][320:].startswith("齐念在孤舟")
        assert data["sources"][1]["text"][320:].startswith("齐念是春夜")
        with pytest.raises(Conflict):
            text.read_context(db, ctx, tc, text.ReadContext(hits=["h000000000000"]))
        db.get(Chapter, target).content = "新正文"
        db.commit()
        with pytest.raises(Conflict):
            text.read_context(db, ctx, tc, text.ReadContext(hits=tags))
        with pytest.raises(Conflict):
            search(query="齐念")
        tc.input_context = {}
        assert not search(query="齐念")["hits"]
        assert search(query="新正文")["hits"]


def test_text_scope_versions_and_mixed_reads(studio):
    _, sessions, ids = studio
    ref = book(studio, 4)
    with sessions() as db:
        ctx = context(db, ids)
        tc = ToolContext()
        scene = db.scalar(select(Scene))
        scene.summary = "Moonrise 潮汐"
        chapter = db.scalar(select(Chapter).where(Chapter.ordinal == 1))
        # Very long single entry. Search outside every summarizer window.
        chapter.content = "雪" * 51000 + "Moonrise 风帆。" + "水" * 150000
        other = Novel(project_id=ids["other"], title="另一项目", code="PRIVATE")
        db.add(other)
        db.flush()
        foreign = Chapter(novel_id=other.id, ordinal=1, title="隐藏", content="Moonrise 私有")
        db.add(foreign)
        db.commit()
        chapter_hits = text.search_text(db, ctx, tc, text.SearchText(query="moonRISE"))
        assert chapter_hits["matched_files"] == 1
        scene_hits = text.search_text(
            db, ctx, tc, text.SearchText(kind="scene", query="moonrise", parent_id=scene.script_id)
        )
        hits = chapter_hits["hits"] + scene_hits["hits"]
        assert len(hits) == 2
        tc.input_context["text_matches"] = hits
        reads = text.read_context(db, ctx, tc, text.ReadContext(hits=[h["hit"] for h in hits]))
        novel_text, scene_text = reads["sources"]
        assert novel_text["start"] == 50680 and "风帆" in novel_text["text"]
        assert "潮汐" in scene_text["text"]
        assert len(novel_text["text"]) == 940 and novel_text["next_offset"] == 51620
        with pytest.raises(NotFound):
            text.read_context(
                db,
                ctx,
                tc,
                text.ReadContext(
                    locations=[
                        text.Location(
                            kind="chapter", id=foreign.id, expected_updated_at=foreign.updated_at
                        )
                    ]
                ),
            )
        db.get(Novel, uuid.UUID(ref["id"])).deleted_at = datetime.now(UTC)
        db.commit()
        assert not text.search_text(db, ctx, tc, text.SearchText(query="风帆"))["hits"]
        with pytest.raises(NotFound):
            text.read_context(db, ctx, tc, text.ReadContext(hits=[hits[0]["hit"]]))


@pytest.mark.parametrize("value", ["a.*b", "(x+)+", "(?=foo)", "a.{0,1200}b", "|", ".*"])
def test_unbounded_regex_is_not_accepted(value):
    with pytest.raises(ValidationError):
        text.SearchText(mode="grep", query=value)


def test_spread_prefers_titles_and_nearby_terms_and_preserves_endpoints(studio):
    _, sessions, ids = studio
    ref = book(studio, 30)
    with sessions.begin() as db:
        for row in db.scalars(select(Chapter).where(Chapter.novel_id == uuid.UUID(ref["id"]))):
            row.content = "高桥" + ("。" if row.ordinal == 19 else "。" * 701) + "风铃"
            if row.ordinal == 11:
                row.title = "风铃响了"

    with sessions() as db:
        ctx = context(db, ids)

        def ordered(**options):
            args = text.SearchText(terms=["高桥", "风铃"], mode="all", **options)
            found = text.search_text(db, ctx, ToolContext(), args)
            assert found["matched_files"] == 30
            return [h["ordinal"] for h in found["hits"]]

        assert ordered(limit=4) == [1, 11, 19, 30]
        assert ordered(order="relevance", limit=2) == [11, 19]
        assert ordered(order="position", limit=3) == [1, 2, 3]
        assert ordered(order="reverse", limit=3) == [30, 29, 28]


def test_pairs_migration_preserves_a_previously_indexed_chapter(library_migration_schema):
    from sqlalchemy import inspect
    from sqlalchemy import text as sql
    from sqlalchemy.orm import Session

    from alembic import command

    connection, config, schema = library_migration_schema
    seed_legacy_library(connection, schema)
    command.upgrade(config, "0102_chapter_reading")
    with Session(bind=connection, join_transaction_mode="create_savepoint") as db:
        novel = Novel(
            project_id=db.scalar(sql("select id from project limit 1")),
            code="SOURCE",
            title="保留旧稿",
        )
        db.add(novel)
        db.flush()
        row = Chapter(novel_id=novel.id, ordinal=1, title="开篇", content="归航")
        db.add(row)
        db.flush()
        db.execute(
            sql("""
            insert into chapter_reading
                (chapter_id, source_updated_at, algorithm, characters, excerpt, terms)
            select id, updated_at, 1, 2, content, '[]' from chapter where id = :id
        """),
            {"id": row.id},
        )
        db.commit()

    command.upgrade(config, "0103_text_search")
    index = next(
        i
        for i in inspect(connection).get_indexes("chapter_reading", schema=schema)
        if i["name"] == "ix_chapter_reading_pairs"
    )
    options = index["dialect_options"]
    assert options["postgresql_using"] == "gin"
    assert "IS NOT NULL" in options["postgresql_where"]
    assert connection.execute(
        sql("select algorithm, excerpt, pairs from chapter_reading")
    ).one() == (1, "归航", None)

    command.downgrade(config, "0102_chapter_reading")
    assert connection.execute(sql("select algorithm, excerpt from chapter_reading")).one() == (
        1,
        "归航",
    )
    assert "pairs" not in {
        c["name"] for c in inspect(connection).get_columns("chapter_reading", schema=schema)
    }


def test_required_subject_plus_alternative_events_are_not_a_flat_or(studio, monkeypatch):
    _, sessions, ids = studio
    ref = book(studio, 10)
    with sessions.begin() as db:
        for row in db.scalars(select(Chapter)):
            row.content = {
                1: "林秋抵达。",
                2: "高桥归还了书，又去远航。",
                3: "高桥看到了归还的书。林秋决定出发。",
                4: "林秋和高桥一起远航。",
                5: "林秋（Lin）在岸边归还信物。",
            }.get(row.ordinal, "风声")
    rid, _, _, _ = ask(studio, monkeypatch, ref)
    assert turn(sessions, rid) == "queued"
    assert turn(sessions, rid) == "succeeded"
    with sessions() as db:
        ctx = context(db, ids)

        def search(**args):
            return text.search_text(db, ctx, ToolContext(), text.SearchText(**args))

        result = search(anchor="林秋", terms=["归还", "远航"])
        assert [(h["ordinal"], h["offset"]) for h in result["hits"]] == [(3, 5), (4, 7), (5, 10)]
        assert result["anchor"] == "林秋" and result["matched_files"] == 3
        assert search(anchor="LIN", terms=["归还"])["hits"][0]["ordinal"] == 5
        with pytest.raises(ValidationError):
            text.SearchText(anchor="林秋", terms=["林秋", "远航"])
        with pytest.raises(ValidationError):
            text.SearchText(anchor="林秋", terms=["归还", "远航"], mode="all")
