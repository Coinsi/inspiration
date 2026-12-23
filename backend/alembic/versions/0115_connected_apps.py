"""Add site connection settings and separate opt-in for assistant access."""

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import UUID

from alembic import op

revision = "0115_connected_apps"
down_revision = "0114_cloud_drives"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("drive_grant", sa.Column("assistant_epoch", UUID))
    op.create_table(
        "drive_integration",
        sa.Column("provider", sa.String(16), primary_key=True),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("transport", sa.String(16), nullable=False),
        sa.Column("client_id", sa.String(512), nullable=False),
        sa.Column("secret", sa.LargeBinary()),
        *[
            sa.Column(
                name, sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
            )
            for name in ("created_at", "updated_at")
        ],
    )


def downgrade():
    op.drop_table("drive_integration")
    op.drop_column("drive_grant", "assistant_epoch")
