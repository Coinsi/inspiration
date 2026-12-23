"""User-owned cloud access. A shared project never acquires its members' grants."""

import uuid
from datetime import datetime

from sqlalchemy import (
    BigInteger,
    Boolean,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    String,
    UniqueConstraint,
)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin, uuid_pk


class DriveIntegration(Base, TimestampMixin):
    """Overrides for server-owned clients. Never accept an arbitrary remote endpoint."""

    __tablename__ = "drive_integration"
    provider: Mapped[str] = mapped_column(String(16), primary_key=True)
    revision: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    transport: Mapped[str] = mapped_column(String(16), nullable=False, default="api")
    client_id: Mapped[str] = mapped_column(String(512), nullable=False)
    secret: Mapped[bytes | None] = mapped_column(LargeBinary, deferred=True)


class DriveGrant(Base, TimestampMixin):
    __tablename__ = "drive_grant"
    user_id: Mapped[uuid.UUID] = mapped_column(
        UUID, ForeignKey("user.id", ondelete="CASCADE"), primary_key=True
    )
    provider: Mapped[str] = mapped_column(String(16), primary_key=True)
    # Epoch changes on successful new consent, never during token rotation.
    epoch: Mapped[uuid.UUID | None] = mapped_column(UUID)
    # An OAuth grant from a picker is never an assistant grant.
    assistant_epoch: Mapped[uuid.UUID | None] = mapped_column(UUID)
    credentials: Mapped[bytes | None] = mapped_column(LargeBinary, deferred=True)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    pending_hash: Mapped[str | None] = mapped_column(String(64))
    lease_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    lease_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class DriveDocument(Base, TimestampMixin):
    """Immutable, authorized plain text. No credentials or provider URLs."""

    __tablename__ = "drive_document"
    id: Mapped[uuid.UUID] = uuid_pk()
    user_id: Mapped[uuid.UUID] = mapped_column(UUID, ForeignKey("user.id", ondelete="CASCADE"))
    project_id: Mapped[uuid.UUID] = mapped_column(
        UUID, ForeignKey("project.id", ondelete="CASCADE")
    )
    request_key: Mapped[uuid.UUID] = mapped_column(UUID)
    message_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID, ForeignKey("conversation_message.id", ondelete="CASCADE")
    )
    provider: Mapped[str] = mapped_column(String(16))
    fingerprint: Mapped[str] = mapped_column(String(64))
    name: Mapped[str] = mapped_column(String(255))
    length: Mapped[int] = mapped_column(BigInteger)
    content: Mapped[bytes] = mapped_column(LargeBinary, deferred=True)
    __table_args__ = (
        UniqueConstraint("project_id", "user_id", "request_key", name="uq_drive_document_request"),
        Index("ix_drive_document_message", "message_id"),
        Index("ix_drive_document_staged", "created_at", postgresql_where=message_id.is_(None)),
    )
