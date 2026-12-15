"""Publish once for the platform. A receipt exists only after a user reads a notice."""

import uuid
from datetime import datetime

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    func,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin, uuid_pk


class Announcement(Base, TimestampMixin):
    __tablename__ = "platform_announcement"

    id: Mapped[uuid.UUID] = uuid_pk()
    title: Mapped[str] = mapped_column(String(100))
    body: Mapped[str] = mapped_column(Text)
    category: Mapped[str] = mapped_column(String(24))
    revision: Mapped[int] = mapped_column(Integer, default=1)
    updated_by: Mapped[uuid.UUID]
    starts_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    ends_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    withdrawn_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    __table_args__ = (
        CheckConstraint(
            "category IN ('update','maintenance','important','general')",
            name="ck_announcement_category",
        ),
        CheckConstraint(
            "published_at IS NULL OR starts_at IS NOT NULL", name="ck_announcement_start"
        ),
        CheckConstraint(
            "ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at",
            name="ck_announcement_window",
        ),
        Index("ix_announcement_recent", "updated_at", "id"),
        Index(
            "ix_announcement_feed",
            "starts_at",
            "id",
            postgresql_where=text("published_at IS NOT NULL AND withdrawn_at IS NULL"),
        ),
    )


class AnnouncementRead(Base):
    __tablename__ = "platform_announcement_read"

    announcement_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("platform_announcement.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("user.id", ondelete="CASCADE"), primary_key=True
    )
    read_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    __table_args__ = (Index("ix_announcement_reader", "user_id", "announcement_id"),)
