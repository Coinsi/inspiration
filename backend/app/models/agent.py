"""Durable, bounded project tool runs with reviewable writes."""

import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Index, Integer, String
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, ProjectScopedMixin, TimestampMixin, uuid_pk


class AgentConnection(Base):
    __tablename__ = "agent_connection"

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("user.id", ondelete="CASCADE"), primary_key=True
    )
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    auth_version: Mapped[int] = mapped_column(Integer)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class AgentOAuthGrant(Base):
    """A client grant for one legacy project or an explicit set of account projects."""

    __tablename__ = "agent_oauth_grant"

    id: Mapped[uuid.UUID] = uuid_pk()
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("project.id", ondelete="CASCADE")
    )
    project_ids: Mapped[list] = mapped_column(JSONB, server_default="[]", default=list)
    scope: Mapped[str] = mapped_column(String(100), server_default="project:creative")
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("user.id", ondelete="CASCADE"))
    auth_version: Mapped[int] = mapped_column(Integer)
    client_id: Mapped[str] = mapped_column(String(300))
    redirect_uri: Mapped[str] = mapped_column(String(300))
    resource: Mapped[str] = mapped_column(String(600))
    challenge: Mapped[str] = mapped_column(String(43))
    code_hash: Mapped[str | None] = mapped_column(String(64), unique=True)
    code_expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    access_hash: Mapped[str | None] = mapped_column(String(64), unique=True)
    refresh_hash: Mapped[str | None] = mapped_column(String(64), unique=True)
    access_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (Index("ix_agent_oauth_member", "project_id", "user_id"),)


class OAuthClient(Base):
    __tablename__ = "oauth_public_client"
    id: Mapped[uuid.UUID] = uuid_pk()
    name: Mapped[str] = mapped_column(String(100))
    redirect_uris: Mapped[list] = mapped_column(JSONB)


class UsedRefreshToken(Base):
    __tablename__ = "oauth_used_refresh"
    digest: Mapped[str] = mapped_column(String(64), primary_key=True)
    grant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("agent_oauth_grant.id", ondelete="CASCADE"), index=True
    )


class AgentRun(Base, TimestampMixin):
    __tablename__ = "agent_run"
    id: Mapped[uuid.UUID] = uuid_pk()
    project_id: Mapped[uuid.UUID] = ProjectScopedMixin.project_fk()
    created_by: Mapped[uuid.UUID] = mapped_column(UUID)
    request_key: Mapped[uuid.UUID] = mapped_column(UUID)
    goal: Mapped[str] = mapped_column(String(8000))
    engine: Mapped[str] = mapped_column(String(32))
    model_provider: Mapped[str | None] = mapped_column(String(120))
    status: Mapped[str] = mapped_column(String(32), default="queued")
    scope: Mapped[list] = mapped_column(JSONB)
    input_context: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    skill_snapshot: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    max_turns: Mapped[int] = mapped_column(Integer, default=12)
    turns: Mapped[int] = mapped_column(Integer, default=0)
    steps: Mapped[list] = mapped_column(JSONB, default=list)
    result: Mapped[str | None] = mapped_column(String(8000))
    error: Mapped[str | None] = mapped_column(String(1000))
    claim_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    __table_args__ = (
        Index("ix_agent_queue", "status", "updated_at", "id"),
        Index("uq_agent_request", "project_id", "created_by", "request_key", unique=True),
    )
