"""Casting reads identity and aliases without loading arbitrary asset metadata."""

# ruff: noqa: F811
import uuid
from datetime import UTC, datetime

from sqlalchemy import event, inspect

from app.models.asset import Asset, AssetStorySource
from app.models.evidence import StoryIdentity
from app.modules.asset.story_sources import AssetNames, spelling_key
from tests.test_media_workflow import studio  # noqa: F401


def seed(studio):
    _, sessions, ids = studio
    project = uuid.UUID(ids["project"])
    scope, other = uuid.uuid4(), uuid.uuid4()
    with sessions.begin() as db:
        def add(title, kind="character", **extra):
            subject = Asset(
                project_id=project, code=title, name=title, type=kind, summary="s" * 16384,
                meta={"aliases": [title + "同学", None], "large": "x" * 32768}, **extra,
            )
            db.add(subject)
            db.flush()
            return subject.id

        alice = add("阿宁")
        lee = add("李四")
        unaffiliated = add("陆月")
        add("海岸", kind="location")
        add("前任", deleted_at=datetime.now(UTC))
        for aid, current, name in [
            (alice, scope, "临时演员"), (alice, scope, "小兰"), (alice, scope, "临时演员"),
            (alice, other, "另一名演员"), (lee, other, "不公开"), (unaffiliated, None, "无来源"),
        ]:
            db.add(AssetStorySource(
                project_id=project, asset_id=aid, scope_id=current, source_type="scene",
                source_id=uuid.uuid4(), source_name=name, source_key=name, evidence="e" * 16384,
            ))
        for name, aliases in [("宁夏", ["安宁", "Ning"]), ("阿 宁", ["宁宁"])]:
            db.add(StoryIdentity(
                project_id=project, asset_id=alice, name=name, aliases=aliases,
                created_by=ids["user"], description="d" * 16384,
            ))
    return project, scope, alice, lee, unaffiliated


def test_scoped_aliases_are_grouped_once_and_remain_explicitly_disambiguated(studio):
    _, sessions, _ = studio
    project, scope, alice, lee, anna = seed(studio)
    with sessions() as db:
        queries = []
        connection = db.connection()

        def record(conn, cursor, statement, *args):
            queries.append(statement)

        event.listen(connection, "before_cursor_execute", record)
        try:
            names = AssetNames(db, project, scope, kinds={"character"})
            assert set(names.by_id) == {alice, lee, anna}
            assert {"meta", "summary", "tags"} <= inspect(names.by_id[alice]).unloaded
            for alias in ["临时演员", "阿宁同学", "Ning", "安宁", "宁夏", "宁宁", "阿宁"]:
                assert [a.id for a in names.find("character", alias)] == [alice]
            assert [a.id for a in names.find("character", "陆月")] == [anna]
            for alias in ["另一名演员", "不公开", "李四", "无来源", "前任"]:
                assert not names.find("character", alias)
            assert names.other_names["character", spelling_key("李四")][0].id == lee
            assert names.visible_subject("character", "Ning", "Ning 出现。").id == alice
        finally:
            event.remove(connection, "before_cursor_execute", record)
        assert len(queries) == 1
        assert all(word not in queries[0] for word in (
            "asset.summary", "asset.tags", "story_identity.description",
            "asset_story_source.evidence",
        ))
        global_names = AssetNames(db, project, None, kinds={"character"})
        assert global_names.find("character", "无来源")[0].id == anna
        assert global_names.find("character", "李四")[0].id == lee
        assert not global_names.find("character", "临时演员")
        assert not AssetNames(db, project, scope, kinds=set()).by_id


def test_full_catalog_retains_complete_assets_for_resolution(studio):
    _, sessions, _ = studio
    project, scope, alice, _, _ = seed(studio)
    with sessions() as db:
        names = AssetNames(db, project, scope)
        item, = names.find("character", "临时演员")
        assert item.id == alice and len(item.summary) == 16384 and len(item.meta["large"]) == 32768
        assert names.find("location", "海岸")[0].name == "海岸"
        assert not names.find("character", "另一名演员")
