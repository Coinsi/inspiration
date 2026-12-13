"""Index the project and user visibility checks on every media read.

Large installations may run this single revision with
alembic -x media_indexes_concurrently=1 upgrade 0101_media_read_indexes
after upgrading through 0100. The default path is transactional.
"""

from contextlib import nullcontext

import sqlalchemy as sa

from alembic import context, op

revision = "0101_media_read_indexes"
down_revision = "0100_task_preview"
branch_labels = None
depends_on = None

# Order and definitions frozen here independently of future ORM changes.
REFERENCES = (
    ("generation", "generation_file", "output_blob_hash", "project_id"),
    ("generation", "generation_thumb", "thumbnail_hash", "project_id"),
    ("conversation_attachment", "attachment_file", "blob_hash", "project_id"),
    ("conversation_attachment", "attachment_thumb", "thumbnail_hash", "project_id"),
    ("media_version", "original", "original_hash", "media_id"),
    ("media_version", "proxy", "proxy_hash", "media_id"),
    ("media_version", "poster", "poster_hash", "media_id"),
    ("asset", "representative", "representative_blob_hash", "project_id"),
    ("asset", "portrait", "portrait_blob_hash", "project_id"),
    ("asset_reference_image", "reference", "blob_hash", "asset_id"),
    ("generated_material_state", "custom_poster", "poster_hash", "generation_id"),
    ("novel", "novel_original", "original_blob_hash", "project_id"),
    ("novel", "novel_cover", "cover_blob_hash", "project_id"),
    ("script", "script_cover", "cover_blob_hash", "project_id"),
    ("audio_track", "audio", "blob_hash", "timeline_id"),
)


def _indexes():
    for table, key, field, owner in REFERENCES:
        options = {} if table == "asset_reference_image" else {
            "postgresql_where": sa.text(f"{field} IS NOT NULL"),
        }
        yield "ix_media_read_" + key, table, [field, owner], options
    yield "ix_media_read_frames", "media_segment", ["frames"], {
        "postgresql_using": "gin", "postgresql_ops": {"frames": "jsonb_path_ops"},
    }


def _concurrent():
    return context.get_x_argument(as_dictionary=True).get("media_indexes_concurrently") == "1"


def upgrade():
    concurrent = _concurrent()
    with op.get_context().autocommit_block() if concurrent else nullcontext():
        for name, table, columns, options in _indexes():
            op.create_index(
                name, table, columns, **options,
                postgresql_concurrently=concurrent, if_not_exists=concurrent,
            )
            # A failed concurrent operation can leave a named but invalid index.
            # Refuse to stamp this revision until the operator has repaired it.
            if concurrent and not op.get_context().as_sql:
                valid = op.get_bind().scalar(sa.text("""
                    SELECT i.indisvalid AND i.indisready
                    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
                    WHERE c.relnamespace = current_schema()::regnamespace
                      AND c.relname = :name AND i.indrelid = to_regclass(:tbl)
                """), {"name": name, "tbl": table})
                if not valid:
                    raise RuntimeError(f"Check invalid PostgreSQL index {name} on {table}")


def downgrade():
    concurrent = _concurrent()
    with op.get_context().autocommit_block() if concurrent else nullcontext():
        for name, table, _, _ in reversed(list(_indexes())):
            op.drop_index(
                name, table_name=table, postgresql_concurrently=concurrent,
                if_exists=concurrent,
            )
