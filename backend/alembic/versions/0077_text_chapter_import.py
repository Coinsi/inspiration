"""Remove media guards from prose and only check book files when their references change."""

from alembic import op

revision = "0077_text_chapter_import"
down_revision = "0076_novel_imports"
branch_labels = depends_on = None


def upgrade():
    op.alter_column("novel_import", "source_hash", nullable=True)
    for name in ("chapter", "novel_import_chapter", "novel", "novel_import"):
        op.execute(f"DROP TRIGGER IF EXISTS guard_blob_reference ON {name}")
    for name, fields in (
        ("novel", "original_blob_hash, cover_blob_hash"),
        ("novel_import", "source_hash"),
    ):
        op.execute(
            f"CREATE TRIGGER guard_blob_reference BEFORE INSERT OR UPDATE OF {fields} ON {name} "
            "FOR EACH ROW EXECUTE FUNCTION guard_blob_reference()"
        )


def downgrade():
    op.execute("DELETE FROM novel_import WHERE source_hash IS NULL AND phase = 'canceled'")
    op.alter_column("novel_import", "source_hash", nullable=False)
    for name in ("chapter", "novel_import_chapter", "novel", "novel_import"):
        op.execute(f"DROP TRIGGER IF EXISTS guard_blob_reference ON {name}")
        op.execute(
            f"CREATE TRIGGER guard_blob_reference BEFORE INSERT OR UPDATE ON {name} "
            "FOR EACH ROW EXECUTE FUNCTION guard_blob_reference()"
        )
