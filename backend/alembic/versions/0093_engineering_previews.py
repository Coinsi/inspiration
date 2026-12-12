"""Read just the selected candidate's latest previews in output order."""

import sqlalchemy as sa

from alembic import op

revision = "0093_engineering_previews"
down_revision = "0092_canvas_history"
branch_labels = None
depends_on = None


def upgrade():
    op.create_index(
        "ix_job_engineering_preview", "generation_job",
        [
            "project_id",
            sa.text("(input_snapshot ->> 'engineering_change_id')"),
            sa.text("(input_snapshot ->> 'engineering_output_id')"),
            sa.text("created_at DESC"),
            sa.text("id DESC"),
        ],
        postgresql_where=sa.text("(input_snapshot ->> 'engineering_change_id') IS NOT NULL"),
    )


def downgrade():
    op.drop_index("ix_job_engineering_preview", table_name="generation_job")
