"""Project consent for external OAuth clients."""

import sqlalchemy as sa

from alembic import op

revision = "0079_agent_oauth"
down_revision = "0078_agent_connection"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "agent_oauth_grant",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "project_id", sa.Uuid(), sa.ForeignKey("project.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column(
            "user_id", sa.Uuid(), sa.ForeignKey("user.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("auth_version", sa.Integer(), nullable=False),
        sa.Column("client_id", sa.String(300), nullable=False),
        sa.Column("redirect_uri", sa.String(300), nullable=False),
        sa.Column("resource", sa.String(600), nullable=False),
        sa.Column("challenge", sa.String(43), nullable=False),
        sa.Column("code_hash", sa.String(64), unique=True),
        sa.Column("code_expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("access_hash", sa.String(64), unique=True),
        sa.Column("refresh_hash", sa.String(64), unique=True),
        sa.Column("access_expires_at", sa.DateTime(timezone=True)),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("last_used_at", sa.DateTime(timezone=True)),
    )
    op.create_index("ix_agent_oauth_member", "agent_oauth_grant", ["project_id", "user_id"])


def downgrade():
    op.drop_table("agent_oauth_grant")
