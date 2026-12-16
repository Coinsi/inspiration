"""Private reusable resources, immutable editions and opt-in project copies."""

from datetime import UTC, datetime

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

from alembic import op

revision = "0107_creative"
down_revision = "0106_announcements"
branch_labels = None
depends_on = None


def fk(name, target):
    return sa.Column(name, sa.Uuid, sa.ForeignKey(target, ondelete="CASCADE"), primary_key=True)


def stamp(name):
    return sa.Column(name, sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now())


def upgrade():
    resources = op.create_table(
        "creative_resource",
        sa.Column("id", sa.Uuid, primary_key=True),
        sa.Column("owner_id", sa.Uuid, sa.ForeignKey("user.id", ondelete="CASCADE")),
        sa.Column("kind", sa.String(12), nullable=False),
        sa.Column("official", sa.Boolean, nullable=False),
        sa.Column("revision", sa.Integer, nullable=False),
        sa.Column("pending", sa.Integer),
        sa.Column("published", sa.Integer),
        sa.Column("featured", sa.Boolean, nullable=False),
        sa.Column("submitted_at", sa.DateTime(timezone=True)),
        sa.Column("published_at", sa.DateTime(timezone=True)),
        sa.Column("review", sa.String(500)),
        sa.Column("link_digest", sa.String(64), unique=True),
        sa.Column("linked", sa.Integer),
        sa.Column("archived", sa.Boolean, nullable=False),
        sa.Column("used_by", sa.Integer, nullable=False),
        sa.Column("favorites", sa.Integer, nullable=False),
        sa.Column("helpful", sa.Integer, nullable=False),
        stamp("created_at"),
        stamp("updated_at"),
        sa.CheckConstraint("kind IN ('skill','prompt','fragment')", name="ck_creative_kind"),
        sa.CheckConstraint("official = (owner_id IS NULL)", name="ck_creative_owner"),
    )
    op.create_index("ix_creative_owner", "creative_resource", ["owner_id", "updated_at", "id"])
    op.create_index(
        "ix_creative_pending",
        "creative_resource",
        ["submitted_at", "id"],
        postgresql_where=sa.text("pending IS NOT NULL"),
    )
    op.create_index(
        "ix_creative_public",
        "creative_resource",
        ["featured", "published_at", "id"],
        postgresql_where=sa.text("published IS NOT NULL"),
    )
    editions = op.create_table(
        "creative_edition",
        fk("resource_id", "creative_resource.id"),
        sa.Column("revision", sa.Integer, primary_key=True),
        sa.Column("title", sa.String(120), nullable=False),
        sa.Column("description", sa.String(1000), nullable=False),
        sa.Column("category", sa.String(32), nullable=False),
        sa.Column("example", sa.Text, nullable=False),
        sa.Column("thumbnail", sa.Text),
        sa.Column("document", JSONB, nullable=False),
        sa.Column("digest", sa.String(64), nullable=False),
        sa.Column("approved", sa.Boolean, nullable=False),
        stamp("created_at"),
    )
    op.create_index("ix_creative_category", "creative_edition", ["category", "resource_id"])
    op.create_table(
        "creative_collection",
        fk("user_id", "user.id"),
        fk("resource_id", "creative_resource.id"),
        sa.Column("favorite", sa.Boolean, nullable=False),
        sa.Column("helpful", sa.Boolean, nullable=False),
        sa.Column("saved", sa.Integer),
        sa.Column("enabled", sa.Integer),
        sa.Column("last_used", sa.DateTime(timezone=True)),
    )
    op.create_index("ix_creative_recent", "creative_collection", ["user_id", "last_used"])
    op.create_index(
        "ix_creative_enabled",
        "creative_collection",
        ["user_id"],
        postgresql_where=sa.text("enabled IS NOT NULL"),
    )
    op.create_index("ix_creative_collected", "creative_collection", ["resource_id"])
    op.create_table(
        "creative_installation",
        fk("project_id", "project.id"),
        fk("resource_id", "creative_resource.id"),
        sa.Column("revision", sa.Integer, nullable=False),
        sa.Column("local_id", sa.Uuid, nullable=False),
        sa.Column("digest", sa.String(64), nullable=False),
    )
    op.create_index("ix_creative_installed", "creative_installation", ["resource_id"])
    from app.modules.creative.catalog_v1 import seed

    seed(op.get_bind(), resources, editions, datetime.now(UTC))


def downgrade():
    for name in (
        "creative_installation",
        "creative_collection",
        "creative_edition",
        "creative_resource",
    ):
        op.drop_table(name)
