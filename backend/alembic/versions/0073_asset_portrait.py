"""Keep the library cover independent of production references."""

import sqlalchemy as sa
from alembic import op

revision = "0073_asset_portrait"
down_revision = "0072_model_directory_facts"
branch_labels = depends_on = None


def upgrade():
    op.add_column("asset", sa.Column("portrait_blob_hash", sa.String(128), nullable=True))
    op.create_foreign_key("fk_asset_portrait_blob", "asset", "blob", ["portrait_blob_hash"], ["hash"], ondelete="SET NULL")


def downgrade():
    op.drop_constraint("fk_asset_portrait_blob", "asset", type_="foreignkey")
    op.drop_column("asset", "portrait_blob_hash")
