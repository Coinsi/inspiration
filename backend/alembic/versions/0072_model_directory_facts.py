"""Remember the input and output types reported by each model service."""

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

from alembic import op

revision = "0072_model_directory_facts"
down_revision = "0071_screenplay_scenes"
branch_labels = depends_on = None


def upgrade():
    for table in ("model_channel", "personal_model_service"):
        op.add_column(
            table, sa.Column("directory_capabilities", JSONB, nullable=False, server_default="{}")
        )


def downgrade():
    for table in ("model_channel", "personal_model_service"):
        op.drop_column(table, "directory_capabilities")
