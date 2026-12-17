"""Small, private previews for the homepage and article editors."""

import sqlalchemy as sa

from alembic import op

revision = "0109_site_media_poster"
down_revision = "0108_interrupted_reply"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("website_media", sa.Column("thumbnail", sa.Text(), nullable=True))


def downgrade():
    op.drop_column("website_media", "thumbnail")
