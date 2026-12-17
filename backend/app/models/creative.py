"""Account-owned resources. A listing, share or installation points to a fixed edition."""

import uuid
from datetime import datetime

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, Index, String, Text, func, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin, uuid_pk


class Resource(Base, TimestampMixin):
    __tablename__ = "creative_resource"
    id: Mapped[uuid.UUID] = uuid_pk()
    owner_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("user.id", ondelete="CASCADE"))
    kind: Mapped[str] = mapped_column(String(12))
    official: Mapped[bool] = mapped_column(default=False)
    revision: Mapped[int] = mapped_column(default=1)
    pending: Mapped[int | None]
    published: Mapped[int | None]
    featured: Mapped[bool] = mapped_column(default=False)
    submitted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    review: Mapped[str | None] = mapped_column(String(500))
    link_digest: Mapped[str | None] = mapped_column(String(64), unique=True)
    linked: Mapped[int | None]
    archived: Mapped[bool] = mapped_column(default=False)
    used_by: Mapped[int] = mapped_column(default=0)
    favorites: Mapped[int] = mapped_column(default=0)
    helpful: Mapped[int] = mapped_column(default=0)
    __table_args__ = (
        CheckConstraint("kind IN ('skill','prompt','fragment')", name="ck_creative_kind"),
        CheckConstraint("official = (owner_id IS NULL)", name="ck_creative_owner"),
        Index("ix_creative_owner", "owner_id", "updated_at", "id"),
        Index(
            "ix_creative_pending",
            "submitted_at",
            "id",
            postgresql_where=text("pending IS NOT NULL"),
        ),
        Index(
            "ix_creative_public",
            "featured",
            "published_at",
            "id",
            postgresql_where=text("published IS NOT NULL"),
        ),
    )


class Edition(Base):
    __tablename__ = "creative_edition"
    resource_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("creative_resource.id", ondelete="CASCADE"), primary_key=True
    )
    revision: Mapped[int] = mapped_column(primary_key=True)
    title: Mapped[str] = mapped_column(String(120))
    description: Mapped[str] = mapped_column(String(1000))
    category: Mapped[str] = mapped_column(String(32))
    example: Mapped[str] = mapped_column(Text)
    thumbnail: Mapped[str | None] = mapped_column(Text, deferred=True)
    video_hash: Mapped[str | None] = mapped_column(ForeignKey("blob.hash"))
    preview_hash: Mapped[str | None] = mapped_column(ForeignKey("blob.hash"))
    document: Mapped[dict] = mapped_column(JSONB, deferred=True)
    digest: Mapped[str] = mapped_column(String(64))
    # Old, approved revisions remain usable only for existing pins while listed.
    approved: Mapped[bool] = mapped_column(default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    __table_args__ = (Index("ix_creative_category", "category", "resource_id"),)


class Collection(Base):
    __tablename__ = "creative_collection"
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("user.id", ondelete="CASCADE"), primary_key=True
    )
    resource_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("creative_resource.id", ondelete="CASCADE"), primary_key=True
    )
    favorite: Mapped[bool] = mapped_column(default=False)
    helpful: Mapped[bool] = mapped_column(default=False)
    saved: Mapped[int | None]
    enabled: Mapped[int | None]
    last_used: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (
        Index("ix_creative_recent", "user_id", "last_used"),
        Index("ix_creative_enabled", "user_id", postgresql_where=text("enabled IS NOT NULL")),
        Index("ix_creative_collected", "resource_id"),
    )


class Installation(Base):
    __tablename__ = "creative_installation"
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), primary_key=True
    )
    resource_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("creative_resource.id", ondelete="CASCADE"), primary_key=True
    )
    revision: Mapped[int]
    local_id: Mapped[uuid.UUID]
    digest: Mapped[str] = mapped_column(String(64))
    __table_args__ = (Index("ix_creative_installed", "resource_id"),)
