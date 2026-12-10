"""Recover accepted image responses without another provider submission."""

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

from alembic import op

revision = "0080_generation_receipts"
down_revision = "0079_agent_oauth"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "generation_dispatch_turn",
        sa.Column("user_id", sa.Uuid(), primary_key=True),
        sa.Column("served_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.add_column(
        "personal_model_service",
        sa.Column("connection_revision", sa.Integer(), nullable=False, server_default="1"),
    )
    op.execute("UPDATE personal_model_service SET connection_revision = revision")
    op.add_column("engineering_delivery", sa.Column("image_receipt", JSONB(), nullable=True))
    op.execute("""
        INSERT INTO engineering_delivery (job_id, state, attempts, next_attempt_at)
        SELECT id, 'pending', 0, now() FROM generation_job
        WHERE status = 'pending' AND request_type = 'image' AND provider NOT IN ('local', 'mock')
        ON CONFLICT (job_id) DO NOTHING
    """)
    # Legacy in-flight images have no persisted synchronous response. Allow an old
    # worker to drain; an abandoned submission must go to reconciliation, never POST again.
    op.execute("""
        INSERT INTO engineering_delivery
            (job_id, state, attempts, next_attempt_at, lease_expires_at)
        SELECT id, 'acknowledged', 0, now(), now() + interval '24 hours'
        FROM generation_job
        WHERE status IN ('submitted', 'running') AND request_type = 'image'
          AND provider NOT IN ('local', 'mock')
        ON CONFLICT (job_id) DO NOTHING
    """)


def downgrade():
    op.drop_table("generation_dispatch_turn")
    op.drop_column("engineering_delivery", "image_receipt")
    op.drop_column("personal_model_service", "connection_revision")
