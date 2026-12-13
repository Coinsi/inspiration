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


def _verify_indexes(*, partial):
    """IF NOT EXISTS is not proof of the intended index. Check all names in one read."""
    if op.get_context().as_sql:
        return
    wanted = {name: (table, columns, options) for name, table, columns, options in _indexes()}
    rows = op.get_bind().execute(sa.text("""
        SELECT c.relname, t.relname AS owner, am.amname,
               i.indisvalid AND i.indisready AND NOT i.indisunique
                 AND i.indnatts = i.indnkeyatts AND i.indexprs IS NULL AS usable,
               pg_get_expr(i.indpred, i.indrelid) AS predicate,
               ARRAY(SELECT pg_get_indexdef(c.oid, k, false)
                     FROM generate_series(1, i.indnkeyatts) AS k) AS fields,
               ARRAY(SELECT CASE WHEN o.opcdefault THEN '' ELSE o.opcname::text END
                     FROM unnest(i.indclass) WITH ORDINALITY AS u(id, pos)
                     JOIN pg_opclass o ON o.oid = u.id ORDER BY pos) AS operators
        FROM pg_class c
        LEFT JOIN pg_index i ON c.oid = i.indexrelid
        LEFT JOIN pg_class t ON i.indrelid = t.oid
        LEFT JOIN pg_am am ON c.relam = am.oid
        WHERE c.relnamespace = current_schema()::regnamespace AND c.relname IN :names
    """).bindparams(sa.bindparam("names", expanding=True)), {"names": list(wanted)})
    for row in rows:
        table, columns, options = wanted.pop(row.relname)
        predicate = options.get("postgresql_where")
        ops = options.get("postgresql_ops", {})
        if (
            not row.usable or row.owner != table or row.fields != columns
            or row.amname != options.get("postgresql_using", "btree")
            or row.operators != [ops.get(column, "") for column in columns]
            or row.predicate != (f"({predicate})" if predicate is not None else None)
        ):
            raise RuntimeError(f"Check invalid or mismatched index {row.relname} on {table}")
    if not partial and wanted:
        raise RuntimeError(f"Missing media indexes: {sorted(wanted)}")


def upgrade():
    concurrent = _concurrent()
    with op.get_context().autocommit_block() if concurrent else nullcontext():
        if concurrent:
            _verify_indexes(partial=True)
        for name, table, columns, options in _indexes():
            op.create_index(
                name, table, columns, **options,
                postgresql_concurrently=concurrent, if_not_exists=concurrent,
            )
        if concurrent:
            _verify_indexes(partial=False)


def downgrade():
    concurrent = _concurrent()
    with op.get_context().autocommit_block() if concurrent else nullcontext():
        if concurrent:
            _verify_indexes(partial=True)
        for name, table, _, _ in reversed(list(_indexes())):
            op.drop_index(
                name, table_name=table, postgresql_concurrently=concurrent,
                if_exists=concurrent,
            )
