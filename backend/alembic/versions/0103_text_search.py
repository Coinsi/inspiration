"""Add an incremental, two-character search index for versioned chapter readings."""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "0103_text_search"
down_revision = "0102_chapter_reading"
branch_labels = None
depends_on = None


def upgrade():
    # NULL means "check the source", including previously imported books.
    op.add_column(
        "chapter_reading",
        sa.Column("pairs", postgresql.ARRAY(sa.Integer()), nullable=True),
    )
    op.create_index(
        "ix_chapter_reading_pairs",
        "chapter_reading",
        ["pairs"],
        postgresql_using="gin",
        postgresql_where=sa.text("pairs IS NOT NULL"),
    )


def downgrade():
    op.drop_index("ix_chapter_reading_pairs", table_name="chapter_reading")
    op.drop_column("chapter_reading", "pairs")
