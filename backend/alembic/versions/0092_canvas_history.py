"""Read a canvas history page in display order without sorting all earlier batches."""

import sqlalchemy as sa

from alembic import op

revision = "0092_canvas_history"
down_revision = "0091_canvas_waits"
branch_labels = None
depends_on = None


def upgrade():
    op.create_index(
        "ix_canvas_run_history", "canvas_run", ["canvas_id", sa.text("created_at DESC"), "id"]
    )


def downgrade():
    op.drop_index("ix_canvas_run_history", table_name="canvas_run")
