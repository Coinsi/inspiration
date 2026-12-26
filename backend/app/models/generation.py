"""generation:供应商配置、配额、生成任务、不可变溯源/变体。"""

import uuid

from sqlalchemy import (
    Boolean,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    Numeric,
    String,
    Text,
    UniqueConstraint,
    and_,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.core.config import settings
from app.models.base import Base, ProjectScopedMixin, TimestampMixin, uuid_pk
from app.models.enums import JobStatus, ProviderKind, QuotaScope, RequestType


class ModelChannel(Base, TimestampMixin):
    __tablename__ = "model_channel"

    id: Mapped[uuid.UUID] = uuid_pk()
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("project.id", ondelete="CASCADE"), nullable=True, index=True
    )
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    endpoint: Mapped[str] = mapped_column(String(512), default="")
    provider_template_id: Mapped[str | None] = mapped_column(String(80))
    directory_capabilities: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    credentials_encrypted: Mapped[bytes | None] = mapped_column(LargeBinary)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    revision: Mapped[int] = mapped_column(Integer, default=1)


class ProviderConfig(Base, TimestampMixin):
    """One model profile on a channel. The channel owns the endpoint and secret."""

    __tablename__ = "provider_config"

    id: Mapped[uuid.UUID] = uuid_pk()
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("project.id", ondelete="CASCADE"), nullable=True, index=True
    )
    provider_name: Mapped[str] = mapped_column(String(64), nullable=False)
    kind: Mapped[ProviderKind] = mapped_column(String(16), default=ProviderKind.generation)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    capabilities: Mapped[dict] = mapped_column(JSONB, default=dict)
    config: Mapped[dict] = mapped_column(JSONB, default=dict)
    # Kept out of adapter configuration, job snapshots and public model metadata.
    audience: Mapped[dict | None] = mapped_column(JSONB)

    @classmethod
    def channel_profile(cls):
        """Only profiles created with a channel, modality and transport can be selected."""
        return and_(
            cls.config["channel_id"].astext != "",
            cls.config["modality"].astext.in_(("image", "video", "audio", "text")),
            cls.config["protocol"].astext != "",
        )

    __table_args__ = (
        UniqueConstraint("project_id", "provider_name", name="uq_provider"),
        Index(
            "uq_platform_provider_name",
            "provider_name",
            unique=True,
            postgresql_where=text("project_id IS NULL"),
        ),
    )


class CreativeModel(Base, TimestampMixin):
    """A stable creator-facing identity; revisions are frozen into queued jobs."""

    __tablename__ = "creative_model"
    id: Mapped[uuid.UUID] = uuid_pk()
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("project.id", ondelete="CASCADE"), nullable=True, index=True
    )
    name: Mapped[str] = mapped_column(String(100))
    modality: Mapped[str] = mapped_column(String(16))
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    definition: Mapped[dict] = mapped_column(JSONB, default=dict)
    audience: Mapped[dict | None] = mapped_column(JSONB)

    __table_args__ = (Index("ix_creative_model_project", "project_id"),)


class Quota(Base, TimestampMixin):
    __tablename__ = "quota"

    id: Mapped[uuid.UUID] = uuid_pk()
    project_id: Mapped[uuid.UUID] = ProjectScopedMixin.project_fk()
    scope: Mapped[QuotaScope] = mapped_column(String(16), default=QuotaScope.project)
    user_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("user.id"))
    limit_cost: Mapped[float] = mapped_column(Numeric(14, 2), default=0)
    used_cost: Mapped[float] = mapped_column(Numeric(14, 2), default=0)
    period: Mapped[str] = mapped_column(String(16), default="total")
    blocked: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")

    __table_args__ = (UniqueConstraint("project_id", "scope", "user_id", name="uq_quota"),)


class GenerationJob(Base, TimestampMixin):
    """异步生成任务(生命周期)。input_snapshot 冻结输入(溯源雏形)。"""

    __tablename__ = "generation_job"

    id: Mapped[uuid.UUID] = uuid_pk()
    project_id: Mapped[uuid.UUID] = ProjectScopedMixin.project_fk()
    target_type: Mapped[str] = mapped_column(String(16), default="shot")  # shot/asset
    target_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    provider: Mapped[str] = mapped_column(String(64), nullable=False)
    request_type: Mapped[RequestType] = mapped_column(String(16), default=RequestType.image)
    status: Mapped[JobStatus] = mapped_column(String(16), default=JobStatus.pending)
    external_job_id: Mapped[str | None] = mapped_column(Text)
    priority: Mapped[int] = mapped_column(Integer, default=0)
    params: Mapped[dict] = mapped_column(JSONB, default=dict)
    input_snapshot: Mapped[dict] = mapped_column(JSONB, default=dict)
    routing_state: Mapped[dict] = mapped_column(JSONB, default=dict)
    shot_input_key: Mapped[str | None] = mapped_column(String(64), index=True)
    estimated_cost: Mapped[float | None] = mapped_column(Numeric(14, 2))
    actual_cost: Mapped[float | None] = mapped_column(Numeric(14, 2))
    cost_raw: Mapped[dict | None] = mapped_column(JSONB)
    error: Mapped[str | None] = mapped_column(Text)
    created_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))

    __table_args__ = (
        Index("ix_job_project_status", "project_id", "status"),
        Index("ix_job_sched", "status", "priority"),
        Index("ix_job_project_page", "project_id", "created_at", "id"),
        Index(
            "ix_job_project_retry",
            "project_id",
            text("(input_snapshot ->> 'retry_of')"),
            postgresql_where=text("(input_snapshot ->> 'retry_of') IS NOT NULL"),
        ),
        Index(
            "ix_job_billing_receiver",
            text("(input_snapshot #>> '{billing,reservation_job_id}')"),
            postgresql_where=text(
                "(input_snapshot #>> '{billing,reservation_job_id}') IS NOT NULL"
            ),
        ),
        Index(
            "ix_job_engineering_preview",
            "project_id",
            text("(input_snapshot ->> 'engineering_change_id')"),
            text("(input_snapshot ->> 'engineering_output_id')"),
            text("created_at DESC"),
            text("id DESC"),
            postgresql_where=text("(input_snapshot ->> 'engineering_change_id') IS NOT NULL"),
        ),
        Index("ix_job_target_history", "project_id", "target_type", "target_id", "created_at"),
        Index(
            "ix_job_harness_request",
            "project_id",
            "created_by",
            text("(input_snapshot #>> '{harness_origin,request_key}')"),
            postgresql_where=text(
                "(input_snapshot #>> '{harness_origin,request_key}') IS NOT NULL"
            ),
        ),
        Index(
            "ix_job_harness_run",
            text("(input_snapshot #>> '{harness_origin,run_id}')"),
            postgresql_where=text("(input_snapshot #>> '{harness_origin,run_id}') IS NOT NULL"),
        ),
    )


class Generation(Base, TimestampMixin):
    """不可变溯源记录 + 变体。"""

    __tablename__ = "generation"

    id: Mapped[uuid.UUID] = uuid_pk()
    project_id: Mapped[uuid.UUID] = ProjectScopedMixin.project_fk()
    job_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("generation_job.id"))
    target_type: Mapped[str] = mapped_column(String(16), default="shot")
    target_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    provider: Mapped[str] = mapped_column(String(64))
    model: Mapped[str | None] = mapped_column(String(128))
    seed: Mapped[int | None] = mapped_column(Integer)
    params: Mapped[dict] = mapped_column(JSONB, default=dict)
    prompt_snapshot: Mapped[str] = mapped_column(Text, default="")
    input_refs: Mapped[dict] = mapped_column(JSONB, default=dict)
    output_blob_hash: Mapped[str | None] = mapped_column(String(128), ForeignKey("blob.hash"))
    output_type: Mapped[RequestType] = mapped_column(String(16), default=RequestType.image)
    thumbnail_hash: Mapped[str | None] = mapped_column(String(128), ForeignKey("blob.hash"))
    rating: Mapped[int | None] = mapped_column(Integer)
    is_favorite: Mapped[bool] = mapped_column(Boolean, default=False)
    is_selected: Mapped[bool] = mapped_column(Boolean, default=False)
    cost_points: Mapped[float] = mapped_column(Numeric(14, 2), default=0)
    cost_raw: Mapped[dict | None] = mapped_column(JSONB)

    @classmethod
    def is_job_output(cls):
        """Adopting a take on another target shares the job and blob for provenance.

        The resulting library association is not another output of the job.
        Genuine variants (including equal hashes) remain distinct by ID.
        """
        return cls.input_refs["adoption_source_id"].astext.is_(None)

    if settings.enable_pgvector:  # EXT-01:pgvector 启用时才建向量列
        from pgvector.sqlalchemy import Vector

        embedding = mapped_column(Vector(512), nullable=True)

    __table_args__ = (
        Index(
            "ix_media_read_generation_file", "output_blob_hash", "project_id",
            postgresql_where=text("output_blob_hash IS NOT NULL"),
        ),
        Index(
            "ix_media_read_generation_thumb", "thumbnail_hash", "project_id",
            postgresql_where=text("thumbnail_hash IS NOT NULL"),
        ),
        Index("ix_generation_target", "target_type", "target_id"),
        Index("ix_generation_project_page", "project_id", text("created_at DESC"), "id"),
        Index(
            "ix_generation_project_adoption",
            "project_id",
            text("(input_refs ->> 'adoption_source_id')"),
            postgresql_where=text("(input_refs ->> 'adoption_source_id') IS NOT NULL"),
        ),
        Index("ix_generation_job_outputs", "job_id", "created_at", "id"),
    )


class ProviderTemplate(Base, TimestampMixin):
    """Public onboarding metadata; never stores credentials or executable adapters."""

    __tablename__ = "provider_template"
    id: Mapped[str] = mapped_column(String(80), primary_key=True)
    definition: Mapped[dict] = mapped_column(JSONB, default=dict)
    revision: Mapped[int] = mapped_column(Integer, default=1)
