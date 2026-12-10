"""Project-scoped, revocable credentials for remote creative assistants."""

import sqlalchemy as sa

from alembic import op

revision = "0078_agent_connection"
down_revision = "0077_text_chapter_import"
branch_labels = depends_on = None


def upgrade():
    op.create_table(
        "agent_connection",
        sa.Column(
            "project_id",
            sa.Uuid(),
            sa.ForeignKey("project.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column(
            "user_id", sa.Uuid(), sa.ForeignKey("user.id", ondelete="CASCADE"), primary_key=True
        ),
        sa.Column("token_hash", sa.String(64), nullable=False, unique=True),
        sa.Column("auth_version", sa.Integer(), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("last_used_at", sa.DateTime(timezone=True)),
    )


def downgrade():
    op.drop_table("agent_connection")
