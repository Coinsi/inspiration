"""Keep the selected text model through queued chapter adaptations."""

import sqlalchemy as sa

from alembic import op

revision = "0075_script_model_provider"
down_revision = "0074_current_frame_reviews"
branch_labels = depends_on = None


def upgrade():
    op.add_column(
        "script_generation_task", sa.Column("model_provider", sa.String(160), nullable=True)
    )


def downgrade():
    op.drop_column("script_generation_task", "model_provider")
