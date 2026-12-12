"""Durable, single-use sandbox approvals and cleanup receipts."""

import sqlalchemy as sa

from alembic import op

revision = "0086_sandbox_execution"
down_revision = "0085_agent_memory"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "sandbox_execution",
        sa.Column(
            "id",
            sa.Uuid(),
            sa.ForeignKey("production_attempt.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column(
            "run_id",
            sa.Uuid(),
            sa.ForeignKey("production_run.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("task_id", sa.Uuid(), nullable=False),
        sa.Column("created_by", sa.Uuid(), nullable=False),
        sa.Column("fingerprint", sa.String(64), nullable=False),
        sa.Column("state", sa.String(24), nullable=False),
        sa.Column("sandbox_id", sa.String(128)),
        sa.Column("expires_at", sa.DateTime(timezone=True)),
        sa.Column("cleaned_at", sa.DateTime(timezone=True)),
        sa.Column("result", sa.dialects.postgresql.JSONB(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )
    op.create_index("ix_sandbox_owner_day", "sandbox_execution", ["created_by", "created_at"])
    op.create_index("ix_sandbox_run", "sandbox_execution", ["run_id"])


def downgrade():
    op.drop_table("sandbox_execution")
