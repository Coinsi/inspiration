"""Reconcile historical shot reviews only when the reviewed frame is known."""

from alembic import op

revision = "0074_current_frame_reviews"
down_revision = "0073_asset_portrait"
branch_labels = depends_on = None


def upgrade():
    op.execute("""
        WITH latest AS (
            SELECT DISTINCT ON (project_id, target_id)
                project_id, target_id, generation_id, status,
                count(*) OVER (PARTITION BY project_id, target_id, round_no) AS round_count
            FROM review
            WHERE target_type = 'shot'
            ORDER BY project_id, target_id, round_no DESC, created_at DESC, id DESC
        )
        UPDATE shot
        SET production_status = CASE latest.status
            WHEN 'approved' THEN 'approved'
            WHEN 'rejected' THEN 'revising'
            WHEN 'pending' THEN 'pending_review'
        END
        FROM latest
        WHERE latest.project_id = shot.project_id AND latest.target_id = shot.id
          AND latest.generation_id = shot.selected_generation_id
          AND latest.round_count = 1
          AND latest.status IN ('pending', 'approved', 'rejected')
          AND shot.production_status IN ('to_design', 'concept', 'generating')
    """)


def downgrade():
    # These are genuine review outcomes; the previous manual label is unknown.
    pass
