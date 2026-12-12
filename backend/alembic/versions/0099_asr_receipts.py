"""Keep compact receipts for acknowledged and orphaned transcription commands."""

import sqlalchemy as sa

from alembic import op

revision = "0099_asr_receipts"
down_revision = "0098_media_leases"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "transcription_request",
        sa.Column("project_id", sa.Uuid(), sa.ForeignKey("project.id", ondelete="CASCADE"),
                  primary_key=True),
        sa.Column("created_by", sa.Uuid(), primary_key=True),
        sa.Column("request_key", sa.Uuid(), primary_key=True),
        sa.Column("fingerprint", sa.String(64), nullable=False),
        sa.Column("run_id", sa.Uuid(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(),
                  nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(),
                  nullable=False),
    )


def downgrade():
    op.drop_table("transcription_request")
