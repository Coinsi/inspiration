"""Bounded payment recovery, single-dispatch refunds and statement review."""

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import UUID

from alembic import op

revision = "0117_billing_recovery"
down_revision = "0116_model_preferences"
branch_labels = None
depends_on = None


def _timestamps():
    return [
        sa.Column(name, sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False)
        for name in ("created_at", "updated_at")
    ]


def upgrade():
    op.add_column("billing_provider", sa.Column("statement_from", sa.Date()))
    op.add_column("billing_provider", sa.Column("statement_retry_at", sa.DateTime(timezone=True)))
    for table, names in (
        ("billing_order", ("checkout_lease_until", "last_check_at", "closing_check_until")),
        ("billing_refund", ("attempted_at", "resolved_at", "last_check_at")),
    ):
        for name in names:
            op.add_column(table, sa.Column(name, sa.DateTime(timezone=True)))
        op.add_column(table, sa.Column("check_issue", sa.String(32)))
    # Previously only locally cancelled EasyPay orders had an outstanding final scan.
    # Previously expired orders had already been closed by the processor.
    op.execute("""
        UPDATE billing_order AS o SET closing_check_until = o.expires_at + interval '30 minutes'
          FROM billing_provider AS p
         WHERE o.provider_id = p.id AND p.kind = 'easypay' AND o.status = 'cancelled'
           AND o.next_check_at <= o.expires_at + interval '30 minutes'
    """)
    op.create_index(
        "ix_billing_order_closing",
        "billing_order",
        ["next_check_at", "id"],
        postgresql_where=sa.text("closing_check_until IS NOT NULL"),
    )
    # All pre-migration approvals may have reached the provider. Never reissue.
    op.execute("""
        UPDATE billing_refund
           SET attempted_at = coalesce(submitted_at, created_at)
         WHERE status in ('pending','succeeded','failed')
    """)
    op.execute("""
        UPDATE billing_refund SET resolved_at = updated_at
         WHERE status in ('rejected','succeeded','failed')
    """)
    op.create_index("ix_billing_order_paid", "billing_order", ["paid_at", "provider_id"])
    op.create_index("ix_billing_order_completed", "billing_order", ["completed_at"])
    op.create_index(
        "ix_billing_order_pending_review",
        "billing_order",
        ["check_issue"],
        postgresql_where=sa.text("check_issue IS NOT NULL"),
    )
    op.create_index("ix_billing_refund_provider_ref", "billing_refund", ["provider_refund_id"])
    op.create_index("ix_credit_account_updated", "credit_account", ["updated_at", "user_id"])
    op.create_index("ix_credit_entry_created", "credit_entry", ["created_at", "user_id"])
    op.create_index(
        "ix_credit_entry_activity",
        "credit_entry",
        ["user_id", "created_at", "id"],
        postgresql_where=sa.text(
            "kind NOT IN ('generation_reserve', 'generation_settle', 'generation_release', "
            "'refund_settle', 'refund_release')"
        ),
    )
    op.create_index(
        "ix_credit_reservation_activity", "credit_reservation", ["user_id", "created_at", "job_id"]
    )
    op.create_index(
        "ix_membership_term_activity", "membership_term", ["user_id", "created_at", "order_id"]
    )
    op.create_index("ix_membership_term_updated", "membership_term", ["updated_at", "order_id"])
    op.create_index(
        "ix_membership_allocation_updated", "membership_allocation", ["updated_at", "order_id"]
    )
    op.create_index("ix_billing_order_owner_time", "billing_order", ["user_id", "created_at", "id"])
    op.create_index("ix_billing_refund_resolved", "billing_refund", ["resolved_at", "order_id"])
    op.create_table(
        "billing_recovery",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("token", UUID(as_uuid=True)),
        sa.Column("lease_until", sa.DateTime(timezone=True)),
        sa.Column("heartbeat_at", sa.DateTime(timezone=True)),
        sa.Column("finished_at", sa.DateTime(timezone=True)),
        sa.Column("checked", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("errors", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("audited_through", sa.Date()),
        sa.CheckConstraint("id = 1", name="ck_billing_recovery_singleton"),
    )
    op.create_table(
        "billing_statement",
        sa.Column("id", UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "provider_id", UUID(as_uuid=True), sa.ForeignKey("billing_provider.id"), nullable=False
        ),
        sa.Column("day", sa.Date(), nullable=False),
        sa.Column("currency", sa.String(3), nullable=False),
        sa.Column("source", sa.String(20), nullable=False),
        sa.Column("digest", sa.String(64), nullable=False),
        sa.Column("review_digest", sa.String(64), nullable=False),
        sa.Column("actor_id", UUID(as_uuid=True), sa.ForeignKey("user.id")),
        sa.Column("row_count", sa.Integer(), nullable=False),
        sa.Column("paid_minor", sa.BigInteger(), nullable=False),
        sa.Column("refunded_minor", sa.BigInteger(), nullable=False),
        sa.Column("fee_minor", sa.BigInteger()),
        *_timestamps(),
        sa.UniqueConstraint("provider_id", "day", name="uq_billing_statement_day"),
    )
    op.create_index("ix_billing_statement_day", "billing_statement", ["day"])
    op.create_table(
        "billing_finding",
        sa.Column("id", UUID(as_uuid=True), primary_key=True),
        sa.Column("key", sa.String(64), nullable=False, unique=True),
        sa.Column("source", sa.String(24), nullable=False),
        sa.Column("code", sa.String(40), nullable=False),
        sa.Column("day", sa.Date(), nullable=False),
        sa.Column("provider_id", UUID(as_uuid=True), sa.ForeignKey("billing_provider.id")),
        sa.Column("user_id", UUID(as_uuid=True), sa.ForeignKey("user.id")),
        sa.Column("order_id", UUID(as_uuid=True), sa.ForeignKey("billing_order.id")),
        sa.Column("reference", sa.String(200)),
        sa.Column("currency", sa.String(3)),
        sa.Column("expected_minor", sa.BigInteger()),
        sa.Column("actual_minor", sa.BigInteger()),
        sa.Column("resolved_at", sa.DateTime(timezone=True)),
        sa.Column("resolved_by", UUID(as_uuid=True), sa.ForeignKey("user.id")),
        sa.Column("resolution", sa.String(500)),
        *_timestamps(),
    )
    op.create_index("ix_billing_finding_review", "billing_finding", ["resolved_at", "created_at"])
    op.create_index("ix_billing_finding_order", "billing_finding", ["order_id"])


def downgrade():
    op.drop_column("billing_provider", "statement_from")
    op.drop_column("billing_provider", "statement_retry_at")
    for table in ("billing_finding", "billing_statement", "billing_recovery"):
        op.drop_table(table)
    op.drop_index("ix_membership_allocation_updated", table_name="membership_allocation")
    op.drop_index("ix_membership_term_updated", table_name="membership_term")
    op.drop_index("ix_membership_term_activity", table_name="membership_term")
    op.drop_index("ix_credit_reservation_activity", table_name="credit_reservation")
    op.drop_index("ix_credit_entry_activity", table_name="credit_entry")
    op.drop_index("ix_credit_entry_created", table_name="credit_entry")
    op.drop_index("ix_credit_account_updated", table_name="credit_account")
    op.drop_index("ix_billing_refund_provider_ref", table_name="billing_refund")
    op.drop_index("ix_billing_order_pending_review", table_name="billing_order")
    op.drop_index("ix_billing_order_closing", table_name="billing_order")
    op.drop_index("ix_billing_order_completed", table_name="billing_order")
    op.drop_index("ix_billing_order_paid", table_name="billing_order")
    op.drop_index("ix_billing_order_owner_time", table_name="billing_order")
    op.drop_index("ix_billing_refund_resolved", table_name="billing_refund")
    for table, names in (
        ("billing_order", ("checkout_lease_until", "last_check_at", "closing_check_until")),
        ("billing_refund", ("attempted_at", "resolved_at", "last_check_at")),
    ):
        for name in (*names, "check_issue"):
            op.drop_column(table, name)
