"""Private dialogue retrieval, rolling handoffs and version-scoped creative videos."""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "0111_dialogue_and_previews"
down_revision = "0110_revision_media_pin"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("conversation", sa.Column("rollup", postgresql.JSONB()))
    op.add_column("conversation_message", sa.Column("recall_text", sa.String(1024)))
    op.add_column("agent_memory", sa.Column("capture_key", sa.String(160)))
    for name in ("video_hash", "preview_hash"):
        op.add_column(
            "creative_edition", sa.Column(name, sa.String(128), sa.ForeignKey("blob.hash"))
        )
    # Built-in GIN candidate filter works for single Chinese characters too. Existing
    # chat text is searchable immediately. Confirm actual substrings after the index.
    op.create_index(
        "ix_conversation_message_recall",
        "conversation_message",
        [
            sa.text(
                "string_to_array(lower(content || ' ' || coalesce(recall_text, '')), NULL::text)"
            )
        ],
        postgresql_using="gin",
    )


def downgrade():
    op.drop_index("ix_conversation_message_recall", table_name="conversation_message")
    for name in ("preview_hash", "video_hash"):
        op.drop_column("creative_edition", name)
    op.drop_column("agent_memory", "capture_key")
    op.drop_column("conversation_message", "recall_text")
    op.drop_column("conversation", "rollup")
