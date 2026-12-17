"""Keep an interrupted, user-visible answer separate from the active attempt."""

import sqlalchemy as sa

from alembic import op

revision = "0108_interrupted_reply"
down_revision = "0107_creative"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("production_task", sa.Column("interrupted_preview", sa.Text(), nullable=True))


def downgrade():
    op.drop_column("production_task", "interrupted_preview")
