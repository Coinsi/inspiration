"""Index unpinned timelines and immutable harness requests for batch adoption."""

import sqlalchemy as sa

from alembic import op

revision = "0095_timeline_pins"
down_revision = "0094_candidate_decision"
branch_labels = None
depends_on = None


def upgrade():
    op.create_index(
        "ix_timeline_item_unpinned", "timeline_item", ["shot_id", "timeline_id"],
        postgresql_where=sa.text("generation_id IS NULL"),
    )
    op.create_index("ix_audio_track_timeline", "audio_track", ["timeline_id"])
    key = "(input_snapshot #>> '{harness_origin,request_key}')"
    op.create_index(
        "ix_job_harness_request", "generation_job", ["project_id", "created_by", sa.text(key)],
        postgresql_where=sa.text(key + " IS NOT NULL"),
    )


def downgrade():
    op.drop_index("ix_job_harness_request", table_name="generation_job")
    op.drop_index("ix_audio_track_timeline", table_name="audio_track")
    op.drop_index("ix_timeline_item_unpinned", table_name="timeline_item")
