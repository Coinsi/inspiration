"""Model audiences and per-account defaults. Existing installations keep their access."""

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

from alembic import op

revision = "0116_model_preferences"
down_revision = "0115_connected_apps"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("user", sa.Column("model_preferences", JSONB))
    for table in ("provider_config", "creative_model"):
        op.add_column(table, sa.Column("audience", JSONB))


def downgrade():
    for table in ("creative_model", "provider_config"):
        op.drop_column(table, "audience")
    op.drop_column("user", "model_preferences")
