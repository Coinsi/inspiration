"""Application-owned production state; no model session is the source of truth."""

import uuid
from datetime import datetime

from sqlalchemy import BigInteger, DateTime, ForeignKey, Index, Integer, String, Text, text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, ProjectScopedMixin, TimestampMixin, uuid_pk


class ProductionRun(Base, TimestampMixin):
    __tablename__ = "production_run"
    id: Mapped[uuid.UUID] = uuid_pk()
    project_id: Mapped[uuid.UUID] = ProjectScopedMixin.project_fk()
    created_by: Mapped[uuid.UUID] = mapped_column(UUID, nullable=False)
    request_key: Mapped[uuid.UUID] = mapped_column(UUID, nullable=False)
    work_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    conversation_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    goal: Mapped[str] = mapped_column(Text)
    engine: Mapped[str] = mapped_column(String(64), default="cloud_llm")
    orchestrator: Mapped[str] = mapped_column(String(16), default="local", server_default="local")
    temporal_target: Mapped[str | None] = mapped_column(String(64))
    model_provider: Mapped[str | None] = mapped_column(String(120))
    status: Mapped[str] = mapped_column(String(32), default="queued", index=True)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    event_sequence: Mapped[int] = mapped_column(Integer, default=0)
    active_elapsed_ms: Mapped[int | None] = mapped_column(BigInteger)
    policy: Mapped[dict] = mapped_column(JSONB, default=dict)
    context: Mapped[dict] = mapped_column(JSONB, default=dict)
    plan: Mapped[dict] = mapped_column(JSONB, default=dict)
    result: Mapped[dict] = mapped_column(JSONB, default=dict)
    error: Mapped[dict] = mapped_column(JSONB, default=dict)
    __table_args__ = (
        Index("ix_production_conversation", "conversation_id", "created_by", "status"),
        Index("uq_production_request", "project_id", "created_by", "request_key", unique=True),
    )


class ProductionTask(Base, TimestampMixin):
    __tablename__ = "production_task"
    id: Mapped[uuid.UUID] = uuid_pk()
    run_id: Mapped[uuid.UUID] = mapped_column(
        UUID, ForeignKey("production_run.id", ondelete="CASCADE"), index=True
    )
    parent_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    key: Mapped[str] = mapped_column(String(80))
    plan_position: Mapped[int | None] = mapped_column(Integer)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    role: Mapped[str] = mapped_column(String(40), default="coordinator")
    kind: Mapped[str] = mapped_column(String(24), default="agent")
    goal: Mapped[str] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(32), default="queued", index=True)
    dependencies: Mapped[list] = mapped_column(JSONB, default=list)
    specification: Mapped[dict] = mapped_column(JSONB, default=dict)
    state: Mapped[dict] = mapped_column(JSONB, default=dict)
    model_preview: Mapped[str | None] = mapped_column(Text)
    # Presentation only. Never feed an unfinished action back into execution.
    interrupted_preview: Mapped[str | None] = mapped_column(Text, deferred=True)
    result: Mapped[dict] = mapped_column(JSONB, default=dict)
    error: Mapped[dict] = mapped_column(JSONB, default=dict)
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    lease_token: Mapped[uuid.UUID | None] = mapped_column(UUID)
    lease_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (
        Index("uq_production_task", "run_id", "revision", "key", unique=True),
        Index(
            "ix_task_candidate", text("(state #>> '{waiting_candidate,change_id}')"), "run_id",
            postgresql_where=text("status = 'waiting_candidate'"),
        ),
        Index(
            "ix_task_import", text("(state #>> '{waiting_import_id}')"), "run_id",
            postgresql_where=text("status = 'waiting_import'"),
        ),
        Index(
            "ix_task_transcription", text("(state #>> '{waiting_transcription_id}')"), "run_id",
            postgresql_where=text("status = 'waiting_transcription'"),
        ),
    )


class ProductionAttempt(Base, TimestampMixin):
    __tablename__ = "production_attempt"
    id: Mapped[uuid.UUID] = uuid_pk()
    task_id: Mapped[uuid.UUID] = mapped_column(
        UUID, ForeignKey("production_task.id", ondelete="CASCADE"), index=True
    )
    number: Mapped[int] = mapped_column(Integer)
    lease_token: Mapped[uuid.UUID] = mapped_column(UUID)
    status: Mapped[str] = mapped_column(String(32), default="started")
    operation: Mapped[dict] = mapped_column(JSONB, default=dict)
    result: Mapped[dict] = mapped_column(JSONB, default=dict)
    error: Mapped[dict] = mapped_column(JSONB, default=dict)
    __table_args__ = (
        Index("uq_production_attempt", "task_id", "number", unique=True),
        Index(
            "ix_attempt_present",
            "task_id",
            "created_at",
            "id",
            postgresql_where=text("(result ->> 'tool') = 'present'"),
        ),
    )


class ProductionEvent(Base, TimestampMixin):
    __tablename__ = "production_event"
    id: Mapped[uuid.UUID] = uuid_pk()
    run_id: Mapped[uuid.UUID] = mapped_column(
        UUID, ForeignKey("production_run.id", ondelete="CASCADE"), index=True
    )
    sequence: Mapped[int] = mapped_column(Integer)
    request_key: Mapped[uuid.UUID | None] = mapped_column(UUID)
    kind: Mapped[str] = mapped_column(String(48))
    actor_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    payload: Mapped[dict] = mapped_column(JSONB, default=dict)
    __table_args__ = (
        Index("uq_production_event_order", "run_id", "sequence", unique=True),
        Index("uq_production_event_request", "run_id", "request_key", unique=True),
    )


class ProductionWake(Base):
    """One coalescing, transactional signal per Temporal-owned production run."""

    __tablename__ = "production_wake"
    run_id: Mapped[uuid.UUID] = mapped_column(
        UUID, ForeignKey("production_run.id", ondelete="CASCADE"), primary_key=True
    )
    target: Mapped[str] = mapped_column(String(64), nullable=False)
    token: Mapped[uuid.UUID] = mapped_column(UUID, nullable=False)
    due_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    last_error: Mapped[str | None] = mapped_column(String(80))

    __table_args__ = (Index("ix_production_wake_target_due", "target", "due_at", "run_id"),)


class ProductionWorker(Base):
    """Bounded health record, independent of API process lifetime."""

    __tablename__ = "production_worker"
    target: Mapped[str] = mapped_column(String(255), primary_key=True)
    seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class AgentMemory(Base, TimestampMixin):
    """Private, revocable preferences. Never part of the shared project document."""

    __tablename__ = "agent_memory"
    id: Mapped[uuid.UUID] = uuid_pk()
    project_id: Mapped[uuid.UUID] = ProjectScopedMixin.project_fk()
    created_by: Mapped[uuid.UUID] = mapped_column(UUID)
    work_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID, ForeignKey("creative_work.id", ondelete="CASCADE")
    )
    source_message_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID, ForeignKey("conversation_message.id", ondelete="SET NULL")
    )
    title: Mapped[str] = mapped_column(String(72))
    content: Mapped[str] = mapped_column(Text)
    pinned: Mapped[bool] = mapped_column(default=False)
    # Manual edits and pins take the note back out of automatic replacement.
    capture_key: Mapped[str | None] = mapped_column(String(160))
    # Search cues are private, bounded and never instructions for the model.
    retrieval: Mapped[dict | None] = mapped_column(JSONB)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    __table_args__ = (
        Index("ix_memory_owner", "project_id", "created_by", "work_id", "updated_at"),
    )


class MemoryRequest(Base, TimestampMixin):
    """Idempotency receipts survive erasure, without retaining the erased text."""

    __tablename__ = "agent_memory_request"
    project_id: Mapped[uuid.UUID] = mapped_column(
        UUID, ForeignKey("project.id", ondelete="CASCADE"), primary_key=True
    )
    created_by: Mapped[uuid.UUID] = mapped_column(UUID, primary_key=True)
    request_key: Mapped[uuid.UUID] = mapped_column(UUID, primary_key=True)
    fingerprint: Mapped[str] = mapped_column(String(64))
    memory_id: Mapped[uuid.UUID] = mapped_column(UUID)
    revision: Mapped[int] = mapped_column(Integer)


class SandboxExecution(Base, TimestampMixin):
    """One explicit review grants at most one short, isolated remote execution."""

    __tablename__ = "sandbox_execution"
    id: Mapped[uuid.UUID] = mapped_column(
        UUID, ForeignKey("production_attempt.id", ondelete="CASCADE"), primary_key=True
    )
    run_id: Mapped[uuid.UUID] = mapped_column(
        UUID, ForeignKey("production_run.id", ondelete="CASCADE")
    )
    task_id: Mapped[uuid.UUID] = mapped_column(UUID)
    created_by: Mapped[uuid.UUID] = mapped_column(UUID)
    fingerprint: Mapped[str] = mapped_column(String(64))
    state: Mapped[str] = mapped_column(String(24))
    sandbox_id: Mapped[str | None] = mapped_column(String(128))
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    cleaned_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    result: Mapped[dict] = mapped_column(JSONB, default=dict)
    __table_args__ = (
        Index("ix_sandbox_owner_day", "created_by", "created_at"),
        Index("ix_sandbox_run", "run_id"),
    )
