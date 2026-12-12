"""Keep sibling order stable and index the small subset of chat presentation attempts."""

import sqlalchemy as sa

from alembic import op

revision = "0089_production_projection"
down_revision = "0088_production_elapsed"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("production_task", sa.Column("plan_position", sa.Integer()))
    op.create_index(
        "ix_attempt_present",
        "production_attempt",
        ["task_id", "created_at", "id"],
        postgresql_where=sa.text("(result ->> 'tool') = 'present'"),
    )


def downgrade():
    op.drop_index("ix_attempt_present", table_name="production_attempt")
    op.drop_column("production_task", "plan_position")
