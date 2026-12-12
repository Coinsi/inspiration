"""Claim individual ingest and transcription rows. Wake draft consumers by ID."""

import sqlalchemy as sa

from alembic import op

revision = "0098_media_leases"
down_revision = "0097_import_wait"
branch_labels = None
depends_on = None

QUEUES = (
    ("media_version", "ix_media_version_pending"),
    ("transcription_run", "ix_transcription_pending"),
)


def upgrade():
    for table, index in QUEUES:
        op.add_column(table, sa.Column("work_token", sa.Uuid(), nullable=True))
        op.add_column(
            table, sa.Column("work_expires_at", sa.DateTime(timezone=True), nullable=True)
        )
        op.create_index(
            index, table, ["created_at", "id"],
            postgresql_where=sa.text("status IN ('queued', 'processing')"),
        )
    op.create_index(
        "ix_task_transcription", "production_task",
        [sa.text("(state #>> '{waiting_transcription_id}')"), "run_id"],
        postgresql_where=sa.text("status = 'waiting_transcription'"),
    )


def downgrade():
    op.drop_index("ix_task_transcription", table_name="production_task")
    for table, index in QUEUES:
        op.drop_index(index, table_name=table)
        op.drop_column(table, "work_expires_at")
        op.drop_column(table, "work_token")
