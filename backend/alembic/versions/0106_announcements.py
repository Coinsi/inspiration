"""Site announcements and sparse per-user read receipts, independent of the public landing page."""

import sqlalchemy as sa

from alembic import op

revision = "0106_announcements"
down_revision = "0105_admin_indexes"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "platform_announcement",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("title", sa.String(100), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("category", sa.String(24), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("updated_by", sa.Uuid(), nullable=False),
        sa.Column("starts_at", sa.DateTime(timezone=True)),
        sa.Column("ends_at", sa.DateTime(timezone=True)),
        sa.Column("published_at", sa.DateTime(timezone=True)),
        sa.Column("withdrawn_at", sa.DateTime(timezone=True)),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.CheckConstraint(
            "category IN ('update','maintenance','important','general')",
            name="ck_announcement_category",
        ),
        sa.CheckConstraint(
            "published_at IS NULL OR starts_at IS NOT NULL", name="ck_announcement_start"
        ),
        sa.CheckConstraint(
            "ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at",
            name="ck_announcement_window",
        ),
    )
    op.create_index("ix_announcement_recent", "platform_announcement", ["updated_at", "id"])
    op.create_index(
        "ix_announcement_feed",
        "platform_announcement",
        ["starts_at", "id"],
        postgresql_where=sa.text("published_at IS NOT NULL AND withdrawn_at IS NULL"),
    )
    op.create_table(
        "platform_announcement_read",
        sa.Column(
            "announcement_id",
            sa.Uuid(),
            sa.ForeignKey("platform_announcement.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column(
            "user_id", sa.Uuid(), sa.ForeignKey("user.id", ondelete="CASCADE"), primary_key=True
        ),
        sa.Column(
            "read_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
    )
    op.create_index(
        "ix_announcement_reader", "platform_announcement_read", ["user_id", "announcement_id"]
    )


def downgrade():
    op.drop_table("platform_announcement_read")
    op.drop_table("platform_announcement")
