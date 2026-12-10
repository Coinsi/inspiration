"""Reusable public-client grants and refresh-token rotation."""

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

from alembic import op

revision = "0080_client_grants"
down_revision = "0079_agent_oauth"
branch_labels = None
depends_on = None


def upgrade():
    op.alter_column("agent_oauth_grant", "project_id", nullable=True)
    op.add_column(
        "agent_oauth_grant", sa.Column("project_ids", JSONB, nullable=False, server_default="[]")
    )
    op.add_column(
        "agent_oauth_grant",
        sa.Column("scope", sa.String(100), nullable=False, server_default="project:creative"),
    )
    op.create_table(
        "oauth_public_client",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("name", sa.String(100), nullable=False),
        sa.Column("redirect_uris", JSONB, nullable=False),
    )
    op.create_table(
        "oauth_used_refresh",
        sa.Column("digest", sa.String(64), primary_key=True),
        sa.Column(
            "grant_id",
            sa.Uuid(),
            sa.ForeignKey("agent_oauth_grant.id", ondelete="CASCADE"),
            nullable=False,
            index=True,
        ),
    )


def downgrade():
    op.drop_table("oauth_used_refresh")
    op.drop_table("oauth_public_client")
    op.execute("DELETE FROM agent_oauth_grant WHERE project_id IS NULL")
    op.drop_column("agent_oauth_grant", "scope")
    op.drop_column("agent_oauth_grant", "project_ids")
    op.alter_column("agent_oauth_grant", "project_id", nullable=False)
