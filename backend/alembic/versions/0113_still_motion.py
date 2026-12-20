"""Store a frozen still-image move on each timeline occurrence."""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "0113_still_motion"
down_revision = "0112_assistant_preferences"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("timeline_item", sa.Column("still_motion", postgresql.JSONB(none_as_null=True)))


def downgrade():
    op.drop_column("timeline_item", "still_motion")
