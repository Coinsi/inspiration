"""Operator records have no cascading ownership of projects, jobs or customer accounts."""

import uuid
from datetime import date

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    Date,
    ForeignKey,
    Index,
    Integer,
    String,
    UniqueConstraint,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin, uuid_pk


class AdminCase(Base, TimestampMixin):
    __tablename__ = "admin_case"
    id: Mapped[uuid.UUID] = uuid_pk()
    target_type: Mapped[str] = mapped_column(String(32))
    target_id: Mapped[uuid.UUID]
    project_id: Mapped[uuid.UUID | None]
    user_id: Mapped[uuid.UUID | None]
    category: Mapped[str] = mapped_column(String(16))
    status: Mapped[str] = mapped_column(String(16), default="open")
    assignee_id: Mapped[uuid.UUID | None]
    revision: Mapped[int] = mapped_column(Integer, default=1)
    __table_args__ = (
        CheckConstraint(
            "status in ('open','assigned','waiting','resolved')", name="ck_admin_case_status"
        ),
        Index(
            "uq_admin_case_live",
            "target_type",
            "target_id",
            "category",
            unique=True,
            postgresql_where=text("status <> 'resolved'"),
        ),
        Index("ix_admin_case_queue", "status", "updated_at", "id"),
        Index("ix_admin_case_target", "target_id", "updated_at"),
        Index("ix_admin_case_assignee", "assignee_id", "updated_at"),
    )


class AdminCaseEntry(Base, TimestampMixin):
    __tablename__ = "admin_case_entry"
    id: Mapped[uuid.UUID] = uuid_pk()
    case_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("admin_case.id"))
    actor_id: Mapped[uuid.UUID]
    revision: Mapped[int] = mapped_column(Integer)
    fingerprint: Mapped[str] = mapped_column(String(64))
    action: Mapped[str] = mapped_column(String(24))
    note: Mapped[str] = mapped_column(String(500))
    __table_args__ = (UniqueConstraint("case_id", "revision", name="uq_admin_case_revision"),)


class OperatingExpense(Base, TimestampMixin):
    """Daily totals in currency minor units, never a payment instruction."""

    __tablename__ = "operating_expense"
    id: Mapped[uuid.UUID] = uuid_pk()
    day: Mapped[date] = mapped_column(Date)
    currency: Mapped[str] = mapped_column(String(3))
    category: Mapped[str] = mapped_column(String(16))
    amount_minor: Mapped[int] = mapped_column(BigInteger)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    __table_args__ = (
        CheckConstraint("amount_minor >= 0", name="ck_operating_expense_nonnegative"),
        UniqueConstraint("day", "currency", "category", name="uq_operating_expense"),
    )


# Built against fixed admin predicates. Exclude successful historical rows from
# the hot queue while preserving the general indexes used by normal creation.
ATTENTION = (
    "status IN ('failed','needs_attention','needs_review','needs_plan_approval',"
    "'uncertain','submission_unknown','waiting_input','waiting_review','waiting_candidate')"
)
UNCERTAIN = (
    "routing_state #>> '{harness_delivery,recovery}' = 'uncertain' "
    "OR routing_state ->> 'phase' = 'submission_unknown' "
    "OR (routing_state ->> 'phase' = 'dispatching' AND status IN ('failed','canceled')) "
    "OR status IN ('uncertain','submission_unknown')"
)


def _indexes():
    for table in (
        "generation_job",
        "production_run",
        "media_version",
        "conversation_attachment",
        "media_index",
        "media_processing_run",
        "transcription_run",
        "engineering_archive_job",
    ):
        yield "ix_admin_attention_" + table, table, ("updated_at", "id"), ATTENTION
    for table in ("generation_job", "production_run"):
        yield "ix_admin_owner_" + table, table, ("created_by", "created_at", "id"), None
        yield "ix_admin_recent_" + table, table, ("created_at", "id"), None
    yield "ix_admin_unknown_job", "generation_job", ("created_at", "id"), UNCERTAIN
    yield "ix_admin_user_created", "user", ("created_at", "id"), None
    yield "ix_admin_order_paid", "billing_order", ("paid_at", "user_id"), "paid_at IS NOT NULL"
    yield (
        "ix_admin_ledger_holds",
        "credit_reservation",
        ("updated_at", "job_id"),
        "status = 'reserved'",
    )
    yield "ix_admin_audit_recent", "audit_log", ("created_at", "id"), "project_id IS NULL"


def _register():
    for name, table, columns, predicate in _indexes():
        source = Base.metadata.tables[table]
        fields = [source.c[col] for col in columns]
        if name.startswith("ix_admin_attention_"):
            fields[0] = fields[0].desc()
        Index(name, *fields, postgresql_where=text(predicate) if predicate else None)


_register()
