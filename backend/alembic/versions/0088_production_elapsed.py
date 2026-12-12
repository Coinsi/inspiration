"""Accumulate closed action time without rescanning long production histories."""

import sqlalchemy as sa

from alembic import op

revision = "0088_production_elapsed"
down_revision = "0087_project_file_pages"
branch_labels = None
depends_on = None


def upgrade():
    # Null means "not yet rebuilt". Backfill only active runs on their next
    # claim under the run lock, without rewriting historical rows at deploy time.
    op.add_column("production_run", sa.Column("active_elapsed_ms", sa.BigInteger()))


def downgrade():
    op.drop_column("production_run", "active_elapsed_ms")
