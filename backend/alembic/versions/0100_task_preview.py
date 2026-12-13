"""Keep ephemeral assistant progress outside the durable task JSON."""

import sqlalchemy as sa

from alembic import op

revision = "0100_task_preview"
down_revision = "0099_asr_receipts"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("production_task", sa.Column("model_preview", sa.Text(), nullable=True))


def downgrade():
    op.drop_column("production_task", "model_preview")
