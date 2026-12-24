"""Payment orders and the personal points ledger."""

import uuid
from datetime import date, datetime
from decimal import Decimal

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    Numeric,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin, uuid_pk


class BillingSettings(Base, TimestampMixin):
    __tablename__ = "billing_settings"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    payment_required: Mapped[bool] = mapped_column(Boolean, default=False)
    public_origin: Mapped[str] = mapped_column(String(300), default="")
    checkout_minutes: Mapped[int] = mapped_column(Integer, default=60)
    subscription_usd_to_cny_rate: Mapped[Decimal | None] = mapped_column(Numeric(12, 6))
    welcome_credits: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")

    __table_args__ = (
        CheckConstraint("id = 1", name="ck_billing_settings_singleton"),
        CheckConstraint("checkout_minutes between 35 and 120", name="ck_billing_checkout_minutes"),
        CheckConstraint("welcome_credits between 0 and 1000000", name="ck_billing_welcome_credits"),
        CheckConstraint(
            "subscription_usd_to_cny_rate is null or "
            "subscription_usd_to_cny_rate between 0 and 999999.999999",
            name="ck_billing_subscription_rate",
        ),
    )


class BillingPack(Base, TimestampMixin):
    __tablename__ = "billing_pack"

    id: Mapped[uuid.UUID] = uuid_pk()
    name: Mapped[str] = mapped_column(String(100))
    description: Mapped[str] = mapped_column(String(500), default="")
    currency: Mapped[str] = mapped_column(String(3))
    amount_minor: Mapped[int] = mapped_column(BigInteger)
    credits: Mapped[int] = mapped_column(BigInteger)
    active: Mapped[bool] = mapped_column(Boolean, default=True)

    __table_args__ = (
        CheckConstraint("amount_minor > 0 and credits > 0", name="ck_billing_pack_amounts"),
    )


class BillingProvider(Base, TimestampMixin):
    __tablename__ = "billing_provider"

    id: Mapped[uuid.UUID] = uuid_pk()
    name: Mapped[str] = mapped_column(String(100))
    kind: Mapped[str] = mapped_column(String(32))
    currency: Mapped[str] = mapped_column(String(3))
    config_enc: Mapped[bytes] = mapped_column(LargeBinary)
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    allow_refunds: Mapped[bool] = mapped_column(Boolean, default=True)
    statement_from: Mapped[date | None] = mapped_column(Date)
    statement_retry_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class MembershipPlan(Base, TimestampMixin):
    __tablename__ = "membership_plan"

    id: Mapped[uuid.UUID] = uuid_pk()
    name: Mapped[str] = mapped_column(String(100))
    description: Mapped[str] = mapped_column(String(500), default="")
    features: Mapped[list[str]] = mapped_column(JSONB, default=list)
    currency: Mapped[str] = mapped_column(String(3))
    amount_minor: Mapped[int] = mapped_column(BigInteger)
    original_amount_minor: Mapped[int | None] = mapped_column(BigInteger)
    credits: Mapped[int] = mapped_column(BigInteger)
    duration: Mapped[int] = mapped_column(Integer)
    duration_unit: Mapped[str] = mapped_column(String(8))
    monthly_plan_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("membership_plan.id"), index=True
    )
    sort_order: Mapped[int] = mapped_column(Integer, default=0)
    active: Mapped[bool] = mapped_column(Boolean, default=True)

    __table_args__ = (
        CheckConstraint(
            "amount_minor > 0 and credits > 0 "
            "and (original_amount_minor is null or original_amount_minor >= amount_minor)",
            name="ck_membership_plan_amounts",
        ),
        CheckConstraint(
            "duration > 0 and duration_unit in ('day','week','month') and "
            "duration * case duration_unit when 'week' then 7 when 'month' then 30 "
            "else 1 end <= 3650",
            name="ck_membership_plan_duration",
        ),
        CheckConstraint("jsonb_typeof(features) = 'array'", name="ck_membership_plan_features"),
        CheckConstraint(
            "monthly_plan_id is null or monthly_plan_id <> id",
            name="ck_membership_plan_monthly_link",
        ),
        Index("ix_membership_plan_catalog", "active", "sort_order"),
    )


class BillingOrder(Base, TimestampMixin):
    __tablename__ = "billing_order"

    id: Mapped[uuid.UUID] = uuid_pk()
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("user.id"), index=True)
    pack_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("billing_pack.id"))
    plan_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("membership_plan.id"))
    membership_days: Mapped[int | None] = mapped_column(Integer)
    provider_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("billing_provider.id"))
    idempotency_key: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    pack_name: Mapped[str] = mapped_column(String(100))
    provider_name: Mapped[str] = mapped_column(String(100))
    public_origin: Mapped[str] = mapped_column(String(300))
    currency: Mapped[str] = mapped_column(String(3))
    amount_minor: Mapped[int] = mapped_column(BigInteger)
    original_amount_minor: Mapped[int | None] = mapped_column(BigInteger)
    conversion_rate: Mapped[Decimal | None] = mapped_column(Numeric(12, 6))
    credits: Mapped[int] = mapped_column(BigInteger)
    status: Mapped[str] = mapped_column(String(24), default="pending")
    provider_order_id: Mapped[str | None] = mapped_column(String(200))
    checkout_ip: Mapped[str | None] = mapped_column(String(45))
    checkout_mobile: Mapped[bool | None] = mapped_column(Boolean)
    payment_id: Mapped[str | None] = mapped_column(String(200))
    checkout_url: Mapped[str | None] = mapped_column(Text)
    qr_payload: Mapped[str | None] = mapped_column(Text)
    checkout_lease_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    closing_check_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_check_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    check_issue: Mapped[str | None] = mapped_column(String(32))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    next_check_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    paid_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    refunded_minor: Mapped[int] = mapped_column(BigInteger, default=0)
    refunded_credits: Mapped[int] = mapped_column(BigInteger, default=0)

    __table_args__ = (
        UniqueConstraint("user_id", "idempotency_key", name="uq_billing_order_idempotency"),
        UniqueConstraint("provider_id", "provider_order_id", name="uq_billing_provider_order"),
        UniqueConstraint("provider_id", "payment_id", name="uq_billing_provider_payment"),
        CheckConstraint(
            "amount_minor > 0 and credits > 0 and refunded_minor between 0 and amount_minor "
            "and refunded_credits between 0 and credits",
            name="ck_billing_order_amounts",
        ),
        CheckConstraint(
            "status in ('pending','paid','completed','failed','expired','cancelled')",
            name="ck_billing_order_status",
        ),
        CheckConstraint(
            "(pack_id is not null and plan_id is null and membership_days is null) or "
            "(pack_id is null and plan_id is not null and membership_days is not null "
            "and membership_days between 1 and 3650)",
            name="ck_billing_order_product",
        ),
        CheckConstraint(
            "(original_amount_minor is null and conversion_rate is null) or "
            "(original_amount_minor is not null and conversion_rate is not null "
            "and plan_id is not null and currency = 'cny' "
            "and original_amount_minor between 1 and 1000000000 "
            "and conversion_rate > 0 and conversion_rate <= 999999.999999 "
            "and amount_minor between 1 and 1000000000 "
            "and amount_minor = round(original_amount_minor * conversion_rate))",
            name="ck_billing_order_conversion",
        ),
        Index("ix_billing_order_reconcile", "status", "next_check_at"),
        Index("ix_billing_order_plan_id", "plan_id"),
        Index("ix_billing_order_paid", "paid_at", "provider_id"),
        Index("ix_billing_order_completed", "completed_at"),
        Index("ix_billing_order_closing", "next_check_at", "id",
              postgresql_where=text("closing_check_until IS NOT NULL")),
        Index("ix_billing_order_pending_review", "check_issue",
              postgresql_where=text("check_issue IS NOT NULL")),
        Index("ix_billing_order_owner_time", "user_id", "created_at", "id"),
    )


class BillingRefund(Base, TimestampMixin):
    __tablename__ = "billing_refund"

    id: Mapped[uuid.UUID] = uuid_pk()
    order_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("billing_order.id"), index=True)
    requested_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("user.id"))
    idempotency_key: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    amount_minor: Mapped[int] = mapped_column(BigInteger)
    credits: Mapped[int] = mapped_column(BigInteger)
    reason: Mapped[str] = mapped_column(String(500))
    status: Mapped[str] = mapped_column(String(24), default="requested")
    provider_refund_id: Mapped[str | None] = mapped_column(String(200))
    submitted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    attempted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_check_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    check_issue: Mapped[str | None] = mapped_column(String(32))
    next_check_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))

    __table_args__ = (
        UniqueConstraint("order_id", "idempotency_key", name="uq_billing_refund_idempotency"),
        CheckConstraint("amount_minor > 0 and credits >= 0", name="ck_billing_refund_amounts"),
        CheckConstraint(
            "status in ('requested','pending','succeeded','failed','rejected')",
            name="ck_billing_refund_status",
        ),
        Index("ix_billing_refund_reconcile", "status", "next_check_at"),
        Index("ix_billing_refund_resolved", "resolved_at", "order_id"),
        Index("ix_billing_refund_provider_ref", "provider_refund_id"),
    )


class BillingRecovery(Base):
    """Shared scheduling and health for API fallback and dedicated reconcilers."""
    __tablename__ = "billing_recovery"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    token: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    lease_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    checked: Mapped[int] = mapped_column(Integer, server_default="0")
    errors: Mapped[int] = mapped_column(Integer, server_default="0")
    audited_through: Mapped[date | None] = mapped_column(Date)
    __table_args__ = (CheckConstraint("id = 1", name="ck_billing_recovery_singleton"),)


class BillingStatement(Base, TimestampMixin):
    """One canonical daily channel statement per provider. Never store raw uploads."""
    __tablename__ = "billing_statement"

    id: Mapped[uuid.UUID] = uuid_pk()
    provider_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("billing_provider.id"))
    day: Mapped[date] = mapped_column(Date)
    currency: Mapped[str] = mapped_column(String(3))
    source: Mapped[str] = mapped_column(String(20))
    digest: Mapped[str] = mapped_column(String(64))
    review_digest: Mapped[str] = mapped_column(String(64))
    actor_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("user.id"))
    row_count: Mapped[int] = mapped_column(Integer)
    paid_minor: Mapped[int] = mapped_column(BigInteger)
    refunded_minor: Mapped[int] = mapped_column(BigInteger)
    fee_minor: Mapped[int | None] = mapped_column(BigInteger)
    __table_args__ = (
        UniqueConstraint("provider_id", "day", name="uq_billing_statement_day"),
        Index("ix_billing_statement_day", "day"),
    )


class BillingFinding(Base, TimestampMixin):
    """Review items, with a stable key to deduplicate retries and an audited disposition."""
    __tablename__ = "billing_finding"

    id: Mapped[uuid.UUID] = uuid_pk()
    key: Mapped[str] = mapped_column(String(64), unique=True)
    source: Mapped[str] = mapped_column(String(24))
    code: Mapped[str] = mapped_column(String(40))
    day: Mapped[date] = mapped_column(Date)
    provider_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("billing_provider.id"))
    user_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("user.id"))
    order_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("billing_order.id"))
    reference: Mapped[str | None] = mapped_column(String(200))
    currency: Mapped[str | None] = mapped_column(String(3))
    expected_minor: Mapped[int | None] = mapped_column(BigInteger)
    actual_minor: Mapped[int | None] = mapped_column(BigInteger)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    resolved_by: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("user.id"))
    resolution: Mapped[str | None] = mapped_column(String(500))
    __table_args__ = (
        Index("ix_billing_finding_review", "resolved_at", "created_at"),
        Index("ix_billing_finding_order", "order_id"),
    )


class CreditAccount(Base, TimestampMixin):
    __tablename__ = "credit_account"

    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("user.id"), primary_key=True)
    available: Mapped[int] = mapped_column(BigInteger, default=0)
    reserved: Mapped[int] = mapped_column(BigInteger, default=0)
    grant_available: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    grant_reserved: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    welcome_processed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    __table_args__ = (
        Index("ix_credit_account_updated", "updated_at", "user_id"),
        CheckConstraint("available >= 0 and reserved >= 0", name="ck_credit_account_balance"),
        CheckConstraint(
            "grant_available between 0 and available and grant_reserved between 0 and reserved",
            name="ck_credit_account_grants",
        ),
    )


class CreditEntry(Base, TimestampMixin):
    __tablename__ = "credit_entry"

    id: Mapped[uuid.UUID] = uuid_pk()
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("credit_account.user_id"))
    kind: Mapped[str] = mapped_column(String(32))
    reference_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    available_delta: Mapped[int] = mapped_column(BigInteger)
    reserved_delta: Mapped[int] = mapped_column(BigInteger)
    grant_available_delta: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    grant_reserved_delta: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")

    __table_args__ = (
        UniqueConstraint("kind", "reference_id", name="uq_credit_entry_operation"),
        Index("ix_credit_entry_user_created", "user_id", "created_at"),
        Index("ix_credit_entry_created", "created_at", "user_id"),
        Index(
            "ix_credit_entry_activity", "user_id", "created_at", "id",
            postgresql_where=text(
                "kind NOT IN ('generation_reserve', 'generation_settle', 'generation_release', "
                "'refund_settle', 'refund_release')"
            ),
        ),
    )


class CreditReservation(Base, TimestampMixin):
    __tablename__ = "credit_reservation"

    job_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("generation_job.id"), primary_key=True)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("credit_account.user_id"))
    units: Mapped[int] = mapped_column(BigInteger)
    grant_units: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    settled_units: Mapped[int | None] = mapped_column(BigInteger)
    status: Mapped[str] = mapped_column(String(16), default="reserved")

    __table_args__ = (
        Index("ix_credit_reservation_activity", "user_id", "created_at", "job_id"),
        CheckConstraint("units > 0 and settled_units >= 0", name="ck_credit_reservation_units"),
        CheckConstraint("grant_units between 0 and units", name="ck_credit_reservation_grants"),
        CheckConstraint(
            "status in ('reserved','settled','released')", name="ck_credit_reservation_status"
        ),
    )


class CreditAdjustment(Base, TimestampMixin):
    """An administrator's idempotent, reasoned change to complimentary credits."""

    __tablename__ = "credit_adjustment"

    id: Mapped[uuid.UUID] = uuid_pk()
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("credit_account.user_id"))
    actor_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("user.id"))
    idempotency_key: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    operation: Mapped[str] = mapped_column(String(8))
    units: Mapped[int] = mapped_column(BigInteger)
    reason: Mapped[str] = mapped_column(String(500))

    __table_args__ = (
        UniqueConstraint("user_id", "idempotency_key", name="uq_credit_adjustment_idempotency"),
        CheckConstraint("operation in ('grant','revoke')", name="ck_credit_adjustment_operation"),
        CheckConstraint("units > 0 and units <= 10000000000", name="ck_credit_adjustment_units"),
        Index("ix_credit_adjustment_user_created", "user_id", "created_at"),
    )


class MembershipTerm(Base, TimestampMixin):
    __tablename__ = "membership_term"

    order_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("billing_order.id"), primary_key=True)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("user.id"))
    plan_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("membership_plan.id"))
    starts_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    credits: Mapped[int] = mapped_column(BigInteger)
    available: Mapped[int] = mapped_column(BigInteger)
    reserved: Mapped[int] = mapped_column(BigInteger, default=0)
    status: Mapped[str] = mapped_column(String(24), default="granted")

    __table_args__ = (
        CheckConstraint("expires_at > starts_at", name="ck_membership_term_period"),
        CheckConstraint(
            "credits > 0 and available >= 0 and reserved >= 0 and available + reserved <= credits",
            name="ck_membership_term_balances",
        ),
        CheckConstraint(
            "status in ('granted','refund_pending','refunded')", name="ck_membership_term_status"
        ),
        Index("ix_membership_term_user_plan", "user_id", "plan_id", "expires_at"),
        Index("ix_membership_term_user_expiry", "user_id", "expires_at"),
        Index("ix_membership_term_activity", "user_id", "created_at", "order_id"),
        Index("ix_membership_term_updated", "updated_at", "order_id"),
    )


class MembershipAllocation(Base, TimestampMixin):
    __tablename__ = "membership_allocation"

    job_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("generation_job.id"), primary_key=True)
    order_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("membership_term.order_id"), primary_key=True
    )
    units: Mapped[int] = mapped_column(BigInteger)
    settled_units: Mapped[int | None] = mapped_column(BigInteger)

    __table_args__ = (
        CheckConstraint(
            "units > 0 and (settled_units is null or settled_units between 0 and units)",
            name="ck_membership_allocation_units",
        ),
        Index("ix_membership_allocation_order", "order_id"),
        Index("ix_membership_allocation_updated", "updated_at", "order_id"),
    )
