"""Wake only production runs waiting for a particular shared original."""

import sqlalchemy as sa

from alembic import op

revision = "0097_import_wait"
down_revision = "0096_review_activity"
branch_labels = None
depends_on = None


def upgrade():
    op.create_index(
        "ix_task_import", "production_task",
        [sa.text("(state #>> '{waiting_import_id}')"), "run_id"],
        postgresql_where=sa.text("status = 'waiting_import'"),
    )


def downgrade():
    op.drop_index("ix_task_import", table_name="production_task")
