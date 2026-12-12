"""Support bounded project browsing, retry checks and worker scans."""

import sqlalchemy as sa

from alembic import op

revision = "0083_workflow_indexes"
down_revision = "0082_merge_client_generation"
branch_labels = None
depends_on = None


def _indexes():
    yield "ix_job_project_page", "generation_job", ["project_id", "created_at", "id"], None
    yield (
        "ix_generation_project_page",
        "generation",
        [
            "project_id",
            sa.text("created_at DESC"),
            "id",
        ],
        None,
    )
    yield (
        "ix_audit_target_history",
        "audit_log",
        [
            "project_id",
            "target_id",
            "created_at",
            "id",
        ],
        None,
    )
    yield (
        "ix_production_conversation",
        "production_run",
        [
            "conversation_id",
            "created_by",
            "status",
        ],
        None,
    )
    yield (
        "ix_conversation_active",
        "conversation_message",
        [
            "conversation_id",
            "status",
            "execution_kind",
        ],
        sa.text("role = 'assistant'"),
    )
    yield (
        "ix_asset_reference_image_order",
        "asset_reference_image",
        [
            "asset_id",
            "ordinal",
            "created_at",
            "id",
        ],
        None,
    )
    yield "ix_agent_queue", "agent_run", ["status", "updated_at", "id"], None
    for name, table, project, expression in (
        ("ix_job_project_retry", "generation_job", True, "input_snapshot ->> 'retry_of'"),
        (
            "ix_job_billing_receiver",
            "generation_job",
            False,
            "input_snapshot #>> '{billing,reservation_job_id}'",
        ),
        (
            "ix_generation_project_adoption",
            "generation",
            True,
            "input_refs ->> 'adoption_source_id'",
        ),
        ("ix_audit_generation_selection", "audit_log", True, "detail ->> 'generation'"),
    ):
        columns = ["project_id"] if project else []
        columns.append(sa.text(f"({expression})"))
        yield name, table, columns, sa.text(f"({expression}) IS NOT NULL")


def upgrade():
    for name, table, columns, predicate in _indexes():
        op.create_index(name, table, columns, postgresql_where=predicate)


def downgrade():
    for name, table, _, _ in reversed(list(_indexes())):
        op.drop_index(name, table_name=table)
