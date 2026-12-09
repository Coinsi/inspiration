"""Stage book uploads and their parsed chapters until the user confirms."""

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import UUID

from alembic import op

revision = "0076_novel_imports"
down_revision = "0075_script_model_provider"
branch_labels = depends_on = None


def upgrade():
    op.create_table(
        "novel_import",
        sa.Column("id", UUID(), primary_key=True),
        sa.Column(
            "project_id", UUID(), sa.ForeignKey("project.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("user_id", UUID(), sa.ForeignKey("user.id", ondelete="CASCADE"), nullable=False),
        sa.Column("filename", sa.String(255), nullable=False),
        sa.Column("source_format", sa.String(32), nullable=False),
        sa.Column("source_hash", sa.String(128), sa.ForeignKey("blob.hash"), nullable=False),
        sa.Column("phase", sa.String(24), nullable=False),
        sa.Column("title", sa.String(255)),
        sa.Column("completed", sa.Integer(), nullable=False),
        sa.Column("total", sa.Integer(), nullable=False),
        sa.Column("chapter_count", sa.Integer(), nullable=False),
        sa.Column("error", sa.Text()),
        sa.Column("novel_id", UUID(), sa.ForeignKey("novel.id", ondelete="SET NULL")),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )
    op.create_index("ix_novel_import_project_id", "novel_import", ["project_id"])
    op.create_index("ix_novel_import_phase_updated", "novel_import", ["phase", "updated_at"])
    op.create_table(
        "novel_import_chapter",
        sa.Column(
            "import_id",
            UUID(),
            sa.ForeignKey("novel_import.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("ordinal", sa.Integer(), primary_key=True),
        sa.Column("title", sa.String(255)),
        sa.Column("content", sa.Text(), nullable=False),
    )
    for table in ("novel_import", "novel_import_chapter"):
        op.execute(
            f"CREATE TRIGGER guard_blob_reference BEFORE INSERT OR UPDATE ON {table} "
            "FOR EACH ROW EXECUTE FUNCTION guard_blob_reference()"
        )


def downgrade():
    op.drop_table("novel_import_chapter")
    op.drop_table("novel_import")
