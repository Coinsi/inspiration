"""Private assistant preferences and per-note retrieval cues. No transcript backfill."""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "0112_assistant_preferences"
down_revision = "0111_dialogue_and_previews"
branch_labels = None
depends_on = None

_COLUMNS = (
    ("user", "assistant_defaults"),
    ("membership", "assistant_overrides"),
    ("agent_memory", "retrieval"),
)


def upgrade():
    for table, name in _COLUMNS:
        op.add_column(table, sa.Column(name, postgresql.JSONB()))


def downgrade():
    for table, name in reversed(_COLUMNS):
        op.drop_column(table, name)
