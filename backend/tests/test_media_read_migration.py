"""Exercise both installers on isolated PostgreSQL schemas, including rollback."""

import argparse
import json
import os
import uuid

import pytest
from alembic.config import Config
from sqlalchemy import create_engine, text
from sqlalchemy.schema import CreateSchema, DropSchema

from alembic import command
from app.models import Base
from app.models.media_index import MediaIndex
from tests.test_library_migrations import library_migration_schema, seed_legacy_library  # noqa: F401

PREVIOUS = "0100_task_preview"
REVISION = "0101_media_read_indexes"


def installed(conn):
    return set(conn.execute(text("""
        SELECT c.relname FROM pg_class c JOIN pg_index i ON c.oid = i.indexrelid
        WHERE c.relnamespace = current_schema()::regnamespace
          AND c.relname LIKE 'ix_media_read_%' AND i.indisvalid AND i.indisready
    """)).scalars())


def expected():
    return {
        index.name for table in Base.metadata.tables.values() for index in table.indexes
        if index.name and index.name.startswith("ix_media_read_")
    }


def frame_plan(conn):
    explain = conn.scalar(text("""
        EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT EXISTS (
            SELECT id FROM media_segment WHERE frames @> CAST(:match AS jsonb)
        )
    """), {"match": json.dumps([{"hash": "z" * 64}])})
    root = explain[0]["Plan"]
    return root["Shared Hit Blocks"] + root["Shared Read Blocks"], json.dumps(root)


def test_frame_index_preserves_existing_media(library_migration_schema):  # noqa: F811
    conn, config, schema = library_migration_schema
    ids = seed_legacy_library(conn, schema)
    command.upgrade(config, PREVIOUS)
    key = uuid.uuid4()
    conn.execute(MediaIndex.__table__.insert(), {
        "id": key, "version_id": ids["version"], "model_key": "offline",
    })
    conn.execute(text("""
        INSERT INTO media_segment (id,index_id,ordinal,start_ms,end_ms,frames,embedding)
        SELECT gen_random_uuid(), :key, i, i*100, i*100 + 100,
               jsonb_build_array(jsonb_build_object('hash', repeat(md5(i::text), 2))),
               ARRAY[0.1]::float[]
        FROM generate_series(1, 16000) AS i
    """), {"key": key})
    conn.execute(text("ANALYZE media_segment"))
    before, plan = frame_plan(conn)
    assert "Seq Scan" in plan and not installed(conn)
    command.upgrade(config, REVISION)
    assert installed(conn) == expected() and len(expected()) == 16
    after, plan = frame_plan(conn)
    print("16,000 segments, frame membership shared blocks", before, after)
    assert "ix_media_read_frames" in plan and after < before // 4
    command.downgrade(config, PREVIOUS)
    assert not installed(conn)
    assert conn.scalar(text("SELECT count(*) FROM media_segment")) == 16000
    command.upgrade(config, REVISION)
    assert installed(conn) == expected()


def test_concurrent_index_upgrade_can_resume_after_an_interruption(monkeypatch):
    from app.core.config import settings

    if not (url := os.environ.get("TEST_DATABASE_URL")):
        pytest.skip("TEST_DATABASE_URL required")
    monkeypatch.setattr("logging.config.fileConfig", lambda *args, **kwargs: None)
    monkeypatch.setattr(settings, "enable_pgvector", False)
    engine = create_engine(url)
    schema = "test_read_migration_" + uuid.uuid4().hex
    with engine.begin() as conn:
        conn.execute(CreateSchema(schema))
    try:
        with engine.connect() as conn:
            conn.execute(text(f'SET search_path TO "{schema}", public'))
            assert conn.scalar(text("SELECT current_schema()")) == schema
            conn.commit()
            cfg = Config("alembic.ini")
            cfg.attributes.update(connection=conn, version_table_schema=schema)
            command.upgrade(cfg, PREVIOUS)
            cfg.cmd_opts = argparse.Namespace(x=["media_indexes_concurrently=1"])
            # A same-name index on the right table can still be unrelated. Do
            # not stamp the migration, delete it or create the remaining names.
            for name, ddl in (
                ("generation_file", "ON generation (project_id, output_blob_hash) "
                 "WHERE output_blob_hash IS NOT NULL"),
                ("generation_file", "ON generation (output_blob_hash, project_id)"),
                ("frames", "ON media_segment USING gin (frames)"),
            ):
                index = "ix_media_read_" + name
                with conn.begin():
                    conn.execute(text(f"CREATE INDEX {index} {ddl}"))
                with pytest.raises(RuntimeError, match="mismatched index"):
                    command.upgrade(cfg, REVISION)
                conn.rollback()
                with conn.begin():
                    assert conn.scalar(text("SELECT version_num FROM alembic_version")) == PREVIOUS
                    assert installed(conn) == {index}
                    conn.execute(text(f"DROP INDEX {index}"))
            # First index already exists, as if the original process exited.
            with conn.begin():
                conn.execute(text("""
                    CREATE INDEX ix_media_read_generation_file
                    ON generation (output_blob_hash, project_id)
                    WHERE output_blob_hash IS NOT NULL
                """))
            command.upgrade(cfg, REVISION)
            assert installed(conn) == expected()
            conn.commit()
            command.downgrade(cfg, PREVIOUS)
            assert not installed(conn)
    finally:
        with engine.begin() as conn:
            conn.execute(DropSchema(schema, cascade=True))
        engine.dispose()
