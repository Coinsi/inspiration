"""Private project and work memory with content-free idempotency receipts."""

import sqlalchemy as sa

from alembic import op

revision = "0085_agent_memory"
down_revision = "0084_temporal_orchestration"
branch_labels = None
depends_on = None


def stamps():
    return [
        sa.Column(name, sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False)
        for name in ("created_at", "updated_at")
    ]


def upgrade():
    op.create_table(
        "agent_memory",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "project_id", sa.Uuid(), sa.ForeignKey("project.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("created_by", sa.Uuid(), nullable=False),
        sa.Column("work_id", sa.Uuid(), sa.ForeignKey("creative_work.id", ondelete="CASCADE")),
        sa.Column(
            "source_message_id",
            sa.Uuid(),
            sa.ForeignKey("conversation_message.id", ondelete="SET NULL"),
        ),
        sa.Column("title", sa.String(72), nullable=False),
        sa.Column("content", sa.Text(), nullable=False),
        sa.Column("pinned", sa.Boolean(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        *stamps(),
    )
    op.create_index("ix_agent_memory_project_id", "agent_memory", ["project_id"])
    op.create_index(
        "ix_memory_owner", "agent_memory", ["project_id", "created_by", "work_id", "updated_at"]
    )
    op.create_table(
        "agent_memory_request",
        sa.Column(
            "project_id",
            sa.Uuid(),
            sa.ForeignKey("project.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("created_by", sa.Uuid(), primary_key=True),
        sa.Column("request_key", sa.Uuid(), primary_key=True),
        sa.Column("fingerprint", sa.String(64), nullable=False),
        # Intentionally not a FK. Replaying an old create after deletion may not recreate it.
        sa.Column("memory_id", sa.Uuid(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        *stamps(),
    )


def downgrade():
    op.drop_table("agent_memory_request")
    op.drop_table("agent_memory")
