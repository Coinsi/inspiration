"""Read the latest feedback for one review without scanning other productions."""

from alembic import op

revision = "0096_review_activity"
down_revision = "0095_timeline_pins"
branch_labels = None
depends_on = None


def upgrade():
    op.create_index(
        "ix_annotation_review_activity", "annotation", ["review_id", "created_at", "id"]
    )


def downgrade():
    op.drop_index("ix_annotation_review_activity", table_name="annotation")
