"""Add private, consented cloud-drive grants and selected text attachments."""

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import UUID

from alembic import op

revision = "0114_cloud_drives"
down_revision = "0113_still_motion"
branch_labels = None
depends_on = None


def _timestamps():
    return [
        sa.Column(name, sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False)
        for name in ("created_at", "updated_at")
    ]


def upgrade():
    op.create_table(
        "drive_grant",
        sa.Column("user_id", UUID, sa.ForeignKey("user.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("provider", sa.String(16), primary_key=True),
        sa.Column("epoch", UUID),
        sa.Column("credentials", sa.LargeBinary()),
        sa.Column("expires_at", sa.DateTime(timezone=True)),
        sa.Column("pending_hash", sa.String(64)),
        sa.Column("lease_id", UUID),
        sa.Column("lease_until", sa.DateTime(timezone=True)),
        *_timestamps(),
    )
    op.create_table(
        "drive_document",
        sa.Column("id", UUID, primary_key=True),
        sa.Column("user_id", UUID, sa.ForeignKey("user.id", ondelete="CASCADE"), nullable=False),
        sa.Column(
            "project_id", UUID, sa.ForeignKey("project.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("request_key", UUID, nullable=False),
        sa.Column("message_id", UUID, sa.ForeignKey("conversation_message.id", ondelete="CASCADE")),
        sa.Column("provider", sa.String(16), nullable=False),
        sa.Column("fingerprint", sa.String(64), nullable=False),
        sa.Column("name", sa.String(255), nullable=False),
        sa.Column("length", sa.BigInteger(), nullable=False),
        sa.Column("content", sa.LargeBinary(), nullable=False),
        sa.UniqueConstraint(
            "project_id", "user_id", "request_key", name="uq_drive_document_request"
        ),
        *_timestamps(),
    )
    op.create_index("ix_drive_document_message", "drive_document", ["message_id"])
    op.create_index(
        "ix_drive_document_staged",
        "drive_document",
        ["created_at"],
        postgresql_where=sa.text("message_id IS NULL"),
    )


def downgrade():
    op.drop_table("drive_document")
    op.drop_table("drive_grant")
