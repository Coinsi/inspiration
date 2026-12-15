"""Bound administrative queue and reporting reads. Optional online build for large sites."""

from contextlib import nullcontext

import sqlalchemy as sa

from alembic import context, op

revision = "0105_admin_indexes"
down_revision = "0104_admin_cases"
branch_labels = None
depends_on = None

# Built against fixed admin predicates. Exclude successful historical rows from
# the hot queue while preserving the general indexes used by normal creation.
ATTENTION = (
    "status IN ('failed','needs_attention','needs_review','needs_plan_approval',"
    "'uncertain','submission_unknown','waiting_input','waiting_review','waiting_candidate')"
)
UNCERTAIN = (
    "routing_state #>> '{harness_delivery,recovery}' = 'uncertain' "
    "OR routing_state ->> 'phase' = 'submission_unknown' "
    "OR (routing_state ->> 'phase' = 'dispatching' AND status IN ('failed','canceled')) "
    "OR status IN ('uncertain','submission_unknown')"
)


def _indexes():
    for table in (
        "generation_job",
        "production_run",
        "media_version",
        "conversation_attachment",
        "media_index",
        "media_processing_run",
        "transcription_run",
        "engineering_archive_job",
    ):
        yield "ix_admin_attention_" + table, table, ("updated_at", "id"), ATTENTION
    for table in ("generation_job", "production_run"):
        yield "ix_admin_owner_" + table, table, ("created_by", "created_at", "id"), None
        yield "ix_admin_recent_" + table, table, ("created_at", "id"), None
    yield "ix_admin_unknown_job", "generation_job", ("created_at", "id"), UNCERTAIN
    yield "ix_admin_user_created", "user", ("created_at", "id"), None
    yield "ix_admin_order_paid", "billing_order", ("paid_at", "user_id"), "paid_at IS NOT NULL"
    yield (
        "ix_admin_ledger_holds",
        "credit_reservation",
        ("updated_at", "job_id"),
        "status = 'reserved'",
    )
    yield "ix_admin_audit_recent", "audit_log", ("created_at", "id"), "project_id IS NULL"


def _online():
    return context.get_x_argument(as_dictionary=True).get("admin_indexes_concurrently") == "1"


def upgrade():
    online = _online()
    with op.get_context().autocommit_block() if online else nullcontext():
        for name, table, columns, predicate in _indexes():
            fields = list(columns)
            if name.startswith("ix_admin_attention_"):
                fields[0] = sa.text("updated_at DESC")
            op.create_index(
                name,
                table,
                fields,
                postgresql_concurrently=online,
                postgresql_where=sa.text(predicate) if predicate else None,
                if_not_exists=online,
            )
        if online and not op.get_context().as_sql:
            found = dict(
                op.get_bind()
                .execute(
                    sa.text("""
                SELECT i.relname, t.relname FROM pg_index x
                JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid
                WHERE i.relnamespace = current_schema()::regnamespace
                  AND x.indisvalid AND x.indisready
                AND i.relname LIKE 'ix_admin_%'
            """)
                )
                .all()
            )
            if any(found.get(name) != table for name, table, _, _ in _indexes()):
                raise RuntimeError(
                    "Check for incomplete admin indexes before retrying the migration."
                )


def downgrade():
    online = _online()
    with op.get_context().autocommit_block() if online else nullcontext():
        for name, table, _, _ in reversed(list(_indexes())):
            op.drop_index(name, table_name=table, postgresql_concurrently=online, if_exists=online)
