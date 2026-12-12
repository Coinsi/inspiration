"""Pin Temporal runs and outbox entries to the cluster, namespace and queue."""

import hashlib
import json

import sqlalchemy as sa

from alembic import op
from app.core.config import settings

revision = "0090_temporal_target"
down_revision = "0089_production_projection"
branch_labels = None
depends_on = None


def upgrade():
    # In the short-lived 0084..0089 schema all Temporal runs shared a single
    # destination. Run this migration with that cluster's settings before moving.
    key = [
        settings.temporal_cluster_id or settings.temporal_address.casefold(),
        settings.temporal_namespace,
        settings.temporal_task_queue,
    ]
    target = hashlib.sha256(json.dumps(key).encode()).hexdigest()
    op.add_column("production_run", sa.Column("temporal_target", sa.String(64)))
    op.add_column("production_wake", sa.Column("target", sa.String(64)))
    op.execute(
        sa.text(
            "UPDATE production_run SET temporal_target = :target WHERE orchestrator = 'temporal'"
        ).bindparams(target=target)
    )
    op.execute(sa.text("UPDATE production_wake SET target = :target").bindparams(target=target))
    op.alter_column("production_wake", "target", nullable=False)
    op.create_index(
        "ix_production_wake_target_due", "production_wake", ["target", "due_at", "run_id"]
    )
    op.drop_index("ix_production_wake_due", table_name="production_wake")
    # Heartbeats expire after 45s. Old queue names do not prove the new route.
    op.execute("DELETE FROM production_worker")
    op.alter_column("production_worker", "queue", new_column_name="target")


def downgrade():
    op.execute("DELETE FROM production_worker")
    op.alter_column("production_worker", "target", new_column_name="queue")
    op.create_index("ix_production_wake_due", "production_wake", ["due_at", "run_id"])
    op.drop_index("ix_production_wake_target_due", table_name="production_wake")
    op.drop_column("production_wake", "target")
    op.drop_column("production_run", "temporal_target")
