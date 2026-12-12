"""Live, per-project seek pagination for the largest resource tables."""

import sqlalchemy as sa

from alembic import op

revision = "0087_project_file_pages"
down_revision = "0086_sandbox_execution"
branch_labels = None
depends_on = None

TABLES = ("asset", "library_media", "scene", "script", "shot", "prompt", "prompt_fragment", "novel")


def upgrade():
    for table in TABLES:
        op.create_index(
            f"ix_{table}_project_live_page",
            table,
            ["project_id", "created_at", "id"],
            postgresql_where=sa.text("deleted_at IS NULL"),
        )


def downgrade():
    for table in reversed(TABLES):
        op.drop_index(f"ix_{table}_project_live_page", table_name=table)
