"""Pin each run to one scheduler and make signal delivery transactional."""

import sqlalchemy as sa

from alembic import op

revision = "0084_temporal_orchestration"
down_revision = "0083_workflow_indexes"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "production_run",
        sa.Column("orchestrator", sa.String(16), server_default="local", nullable=False),
    )
    op.create_table(
        "production_wake",
        sa.Column(
            "run_id",
            sa.Uuid(),
            sa.ForeignKey("production_run.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("token", sa.Uuid(), nullable=False),
        sa.Column("due_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("attempts", sa.Integer(), nullable=False),
        sa.Column("last_error", sa.String(80)),
    )
    op.create_index("ix_production_wake_due", "production_wake", ["due_at", "run_id"])
    op.create_table(
        "production_worker",
        sa.Column("queue", sa.String(255), primary_key=True),
        sa.Column("seen_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade():
    op.drop_table("production_worker")
    op.drop_table("production_wake")
    op.drop_column("production_run", "orchestrator")
