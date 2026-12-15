"""Private operator cases, append-only notes, and daily expense totals."""

import sqlalchemy as sa

from alembic import op

revision = "0104_admin_cases"
down_revision = "0103_text_search"
branch_labels = None
depends_on = None


def _common():
    return (
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
    )


def upgrade():
    op.create_table(
        "admin_case",
        *_common(),
        sa.Column("target_type", sa.String(32), nullable=False),
        sa.Column("target_id", sa.Uuid(), nullable=False),
        sa.Column("project_id", sa.Uuid()),
        sa.Column("user_id", sa.Uuid()),
        sa.Column("category", sa.String(16), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("assignee_id", sa.Uuid()),
        sa.CheckConstraint(
            "status in ('open','assigned','waiting','resolved')", name="ck_admin_case_status"
        ),
    )
    op.create_index(
        "uq_admin_case_live",
        "admin_case",
        ["target_type", "target_id", "category"],
        unique=True,
        postgresql_where=sa.text("status <> 'resolved'"),
    )
    op.create_index("ix_admin_case_queue", "admin_case", ["status", "updated_at", "id"])
    op.create_index("ix_admin_case_target", "admin_case", ["target_id", "updated_at"])
    op.create_index("ix_admin_case_assignee", "admin_case", ["assignee_id", "updated_at"])
    op.create_table(
        "admin_case_entry",
        *_common(),
        sa.Column("case_id", sa.Uuid(), sa.ForeignKey("admin_case.id"), nullable=False),
        sa.Column("actor_id", sa.Uuid(), nullable=False),
        sa.Column("fingerprint", sa.String(64), nullable=False),
        sa.Column("action", sa.String(24), nullable=False),
        sa.Column("note", sa.String(500), nullable=False),
        sa.UniqueConstraint("case_id", "revision", name="uq_admin_case_revision"),
    )
    op.create_table(
        "operating_expense",
        *_common(),
        sa.Column("day", sa.Date(), nullable=False),
        sa.Column("currency", sa.String(3), nullable=False),
        sa.Column("category", sa.String(16), nullable=False),
        sa.Column("amount_minor", sa.BigInteger(), nullable=False),
        sa.CheckConstraint("amount_minor >= 0", name="ck_operating_expense_nonnegative"),
        sa.UniqueConstraint("day", "currency", "category", name="uq_operating_expense"),
    )


def downgrade():
    op.drop_table("operating_expense")
    op.drop_table("admin_case_entry")
    op.drop_table("admin_case")
