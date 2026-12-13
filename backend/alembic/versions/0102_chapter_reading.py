"""Incremental source-linked reading index. No synchronous backfill."""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "0102_chapter_reading"
down_revision = "0101_media_read_indexes"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "chapter_reading",
        sa.Column(
            "chapter_id",
            postgresql.UUID(),
            sa.ForeignKey("chapter.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("source_updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("algorithm", sa.Integer(), nullable=False),
        sa.Column("characters", sa.Integer(), nullable=False),
        sa.Column("excerpt", sa.Text(), nullable=False),
        sa.Column("terms", postgresql.JSONB(), nullable=False),
    )
    op.create_table(
        "novel_reading",
        sa.Column(
            "novel_id",
            postgresql.UUID(),
            sa.ForeignKey("novel.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("edition", sa.String(32), nullable=False),
        sa.Column("algorithm", sa.Integer(), nullable=False),
        sa.Column("sections", postgresql.JSONB(), nullable=False),
    )


def downgrade():
    op.drop_table("novel_reading")
    op.drop_table("chapter_reading")
