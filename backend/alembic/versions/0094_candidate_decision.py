"""Keep the review decision and find waiting production tasks by exact candidate."""

import sqlalchemy as sa

from alembic import op

revision = "0094_candidate_decision"
down_revision = "0093_engineering_previews"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("engineering_change", sa.Column("decision_by", sa.Uuid(), nullable=True))
    op.add_column("engineering_change", sa.Column("decision_note", sa.String(1000), nullable=True))
    op.create_index(
        "ix_task_candidate", "production_task",
        [sa.text("(state #>> '{waiting_candidate,change_id}')"), "run_id"],
        postgresql_where=sa.text("status = 'waiting_candidate'"),
    )


def downgrade():
    op.drop_index("ix_task_candidate", table_name="production_task")
    op.drop_column("engineering_change", "decision_note")
    op.drop_column("engineering_change", "decision_by")
