"""Park canvas graphs on outstanding receipts without writing on every scheduler tick."""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "0091_canvas_waits"
down_revision = "0090_temporal_target"
branch_labels = None
depends_on = None


def upgrade():
    # Existing rows remain eligible on the next scan.
    op.add_column("canvas_run", sa.Column("waiting_job_ids", postgresql.ARRAY(postgresql.UUID)))
    op.add_column("canvas_run", sa.Column("next_inspection_at", sa.DateTime(timezone=True)))
    op.create_index(
        "ix_canvas_running_updated", "canvas_run", ["updated_at", "id"],
        postgresql_where=sa.text("status = 'running'"),
    )


def downgrade():
    op.drop_index("ix_canvas_running_updated", table_name="canvas_run")
    op.drop_column("canvas_run", "next_inspection_at")
    op.drop_column("canvas_run", "waiting_job_ids")
