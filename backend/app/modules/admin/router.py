"""Platform console API. Explicit DTOs keep creative content and credentials private."""

import hashlib
import uuid
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Literal

from fastapi import APIRouter, Depends, Query
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field
from sqlalchemy import func, or_, select, true, union_all
from sqlalchemy.orm import Session

from app.core import audit, health
from app.core.config import settings
from app.core.database import get_db
from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import display, msg
from app.core.platform_permissions import (
    console_member,
    financial_reader,
    operations_member,
    platform_admin,
    role,
    super_admin,
)
from app.models.attachment import Attachment as ConversationAttachment
from app.models.generation import GenerationJob, Quota
from app.models.identity import AuditLog, Membership, Project, User, UserIdentity
from app.models.library import MediaVersion
from app.models.storage import Blob
from app.models.work import CreativeWork
from app.modules.admin import (
    accounts,
    cases,
    connected_apps,
    monitoring,
    project_review,
    recovery,
    schedulers,
    tasks,
    trace,
)
from app.modules.identity.names import admin_name

router = APIRouter(prefix="/admin", tags=["platform-admin"])
router.include_router(project_review.router)
router.include_router(monitoring.router)
router.include_router(schedulers.router)
router.include_router(cases.router)
router.include_router(connected_apps.router)
DB = Depends(get_db, scope="function")
ADMIN = Depends(platform_admin)
OPS = Depends(operations_member)
SUPER = Depends(super_admin)
MEMBER = Depends(console_member)
FINANCE = Depends(financial_reader)
TaskKind = Literal[
    "generation",
    "production",
    "upload",
    "attachment",
    "index",
    "processing",
    "transcription",
    "archive",
]


@router.get("/session")
def session(user: User = MEMBER):
    return {"role": role(user), "can_manage_accounts": role(user) == "super"}


def count(db, model, *filters):
    return db.scalar(select(func.count()).select_from(model).where(*filters)) or 0


@router.get("/overview")
def overview(db: Session = DB, user: User = OPS):
    now = datetime.now(UTC)
    since = now - timedelta(days=7)
    # Aggregate each source before combining counts. The recent list needs no second total.
    counts = []
    for model in tasks.MODELS.values():
        counts.append(
            select(
                func.count().filter(model.status.in_(tasks.ACTIVE)).label("active"),
                func.count().filter(model.status.in_(tasks.ATTENTION)).label("attention"),
            ).where(model.status.in_((*tasks.ACTIVE, *tasks.ATTENTION)))
        )
    totals = union_all(*counts).subquery()
    population = (
        select(
            func.count().label("users"),
            func.count().filter(User.created_at >= since).label("new_users_7d"),
            func.count().filter(User.last_login_at >= since).label("active_users_7d"),
        )
        .select_from(User)
        .subquery()
    )
    usage = (
        select(
            func.coalesce(func.sum(GenerationJob.estimated_cost), 0).label("estimated"),
            func.coalesce(func.sum(GenerationJob.actual_cost), 0).label("recorded_actual"),
            func.count().filter(GenerationJob.actual_cost.is_(None)).label("unknown_jobs"),
        )
        .where(GenerationJob.created_at >= since)
        .subquery()
    )
    stats = (
        db.execute(
            select(
                func.sum(totals.c.active).label("active_tasks"),
                func.sum(totals.c.attention).label("attention_tasks"),
                select(func.count())
                .select_from(Project)
                .where(Project.deleted_at.is_(None))
                .scalar_subquery()
                .label("projects"),
                select(func.coalesce(func.sum(Blob.size_bytes), 0))
                .scalar_subquery()
                .label("storage_bytes"),
                select(func.row_to_json(population.table_valued()))
                .scalar_subquery()
                .label("population"),
                select(func.row_to_json(usage.table_valued())).scalar_subquery().label("usage_7d"),
            )
        )
        .mappings()
        .one()
    )
    recent = tasks.table(recent=5)
    rows = db.execute(
        select(recent).order_by(recent.c.updated_at.desc(), recent.c.kind, recent.c.id).limit(5)
    ).mappings()
    result = dict(stats)
    return {
        "as_of": now,
        **result.pop("population"),
        **result,
        "recent_attention": tasks.describe(db, [dict(row) for row in rows]),
    }


# Avoid pulling password material or private profile fields into list responses.
USER_FIELDS = (
    User.id,
    User.username,
    User.display_name,
    User.email,
    User.is_active,
    User.is_platform_admin,
    User.platform_role,
    User.admin_revision,
    User.created_at,
    User.last_login_at,
)


@router.get("/users")
def users(
    search: str = Query("", max_length=254),
    status: Literal["all", "active", "disabled"] = "all",
    account_role: Literal["all", "user", "admin", "super", "support", "finance", "editor"] = "all",
    offset: int = Query(0, ge=0),
    limit: int = Query(25, ge=1, le=100),
    db: Session = DB,
    actor: User = OPS,
):
    filters = []
    if ident := trace.identifier(search.strip()):
        filters.append(User.id == ident)
    elif search.strip():
        filters.append(
            tasks.user_term(search.strip(), masked=role(actor) in {"support", "finance"})
        )
    if status != "all":
        filters.append(User.is_active == (status == "active"))
    if account_role == "user":
        filters.append(User.is_platform_admin.is_(False))
    elif account_role in {"admin", "support", "finance", "editor"}:
        filters.extend([User.is_platform_admin.is_(True), User.platform_role == account_role])
    elif account_role == "super":
        filters.extend(
            [
                User.is_platform_admin.is_(True),
                or_(User.platform_role == "super", User.platform_role.is_(None)),
            ]
        )
    rows = db.execute(
        select(*USER_FIELDS)
        .where(*filters)
        .order_by(User.created_at.desc(), User.id)
        .offset(offset)
        .limit(limit)
    )
    return {
        "items": [accounts.out(u, viewer=actor) for u in rows],
        "total": count(db, User, *filters),
    }


@router.get("/users/{user_id}")
def user_detail(user_id: uuid.UUID, db: Session = DB, actor: User = OPS):
    def total(model, *conditions):
        return select(func.count()).select_from(model).where(*conditions).scalar_subquery()

    usage = (
        select(
            func.count().label("jobs"),
            func.sum(GenerationJob.estimated_cost).label("estimated"),
            func.sum(GenerationJob.actual_cost).label("actual"),
            func.count().filter(GenerationJob.actual_cost.is_(None)).label("unknown"),
        )
        .where(GenerationJob.created_by == user_id)
        .cte()
    )
    user = db.execute(
        select(
            *USER_FIELDS,
            User.password_hash.is_not(None).label("has_password"),
            select(func.array_agg(func.distinct(UserIdentity.provider)))
            .where(UserIdentity.user_id == user_id)
            .scalar_subquery()
            .label("providers"),
            total(Project, Project.owner_id == user_id, Project.deleted_at.is_(None)).label(
                "owned"
            ),
            total(Membership, Membership.user_id == user_id).label("memberships"),
            total(CreativeWork, CreativeWork.created_by == user_id).label("works"),
            usage.c.jobs,
            usage.c.estimated,
            usage.c.actual,
            usage.c.unknown,
        )
        .select_from(User)
        .join(usage, true())
        .where(User.id == user_id)
    ).one_or_none()
    if not user:
        raise NotFound(msg("admin.userDoesNotExist"))
    return {
        **accounts.out(user, viewer=actor),
        "login_methods": (["password"] if user.has_password else []) + sorted(user.providers or []),
        "owned_projects": user.owned,
        "memberships": user.memberships,
        "works_created": user.works,
        "generation_usage": {
            "jobs": user.jobs,
            "estimated": user.estimated or 0,
            "recorded_actual": user.actual or 0,
            "unknown_jobs": user.unknown,
        },
    }


@router.get("/users/{user_id}/finance")
def user_finance(
    user_id: uuid.UUID,
    view: Literal["ledger", "orders", "memberships"] = "ledger",
    offset: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=100),
    db: Session = DB,
    actor: User = FINANCE,
):
    from app.models.billing import BillingOrder as Order
    from app.models.billing import CreditAccount
    from app.models.billing import CreditEntry as Entry
    from app.modules.billing.wallet import balance_view

    if not db.scalar(select(User.id).where(User.id == user_id)):
        raise NotFound(msg("admin.userDoesNotExist"))
    if view == "memberships":
        from app.modules.billing import memberships

        terms = memberships.for_user(db, user_id, datetime.now(UTC), offset=offset, limit=limit + 1)
        return {"items": terms[:limit], "more": len(terms) > limit}
    if view == "ledger":
        query = (
            select(
                Entry.id,
                Entry.kind,
                Entry.reference_id,
                Entry.available_delta,
                Entry.reserved_delta,
                Entry.grant_available_delta,
                Entry.grant_reserved_delta,
                Entry.created_at,
            )
            .where(Entry.user_id == user_id)
            .order_by(Entry.created_at.desc(), Entry.id.desc())
        )
    else:
        query = (
            select(
                Order.id,
                Order.pack_name,
                Order.status,
                Order.amount_minor,
                Order.refunded_minor,
                Order.currency,
                Order.credits,
                Order.created_at,
                Order.paid_at,
            )
            .where(Order.user_id == user_id)
            .order_by(Order.created_at.desc(), Order.id.desc())
        )
    rows = db.execute(query.offset(offset).limit(limit + 1)).mappings().all()
    return {
        "balance": balance_view(db.get(CreditAccount, user_id)) if view == "ledger" else None,
        "more": len(rows) > limit,
        "items": [dict(row) for row in rows[:limit]],
    }


@router.post("/users/{user_id}/actions")
def user_action(
    user_id: uuid.UUID, data: accounts.AccountChange, db: Session = DB, actor: User = SUPER
):
    return accounts.out(accounts.change(db, actor.id, user_id, data))


@router.get("/tasks")
def task_list(
    kind: TaskKind | None = None,
    state: str = Query("", max_length=32),
    order: Literal["created", "updated", "oldest"] = "created",
    period: int = Query(0, ge=0, le=90),
    include_total: bool = True,
    since: AwareDatetime | None = None,
    until: AwareDatetime | None = None,
    stale_minutes: int = Query(tasks.STALE_MINUTES, ge=5, le=43200),
    model: str = Query("", max_length=100),
    channel: str = Query("", max_length=100),
    request_type: Literal["", "image", "video", "audio"] = "",
    search: str = Query("", max_length=254),
    user_id: uuid.UUID | None = None,
    project_id: uuid.UUID | None = None,
    offset: int = Query(0, ge=0),
    limit: int = Query(25, ge=1, le=100),
    db: Session = DB,
    actor: User = OPS,
):
    return tasks.listing(
        db,
        kind=kind or "",
        state=state,
        order=order,
        include_total=include_total,
        since=since or (datetime.now(UTC) - timedelta(days=period) if period else None),
        until=until,
        stale_minutes=stale_minutes,
        model=model,
        channel=channel,
        request_type=request_type,
        masked=role(actor) in {"support", "finance"},
        search=search,
        user_id=user_id,
        project_id=project_id,
        offset=offset,
        limit=limit,
    )


@router.get("/tasks/{kind}/{task_id}")
def task_detail(kind: TaskKind, task_id: uuid.UUID, db: Session = DB, actor: User = OPS):
    result = tasks.detail(db, actor, kind, task_id)
    if kind == "generation":
        trace.job_evidence(db, actor, result)
    return result


@router.get("/runs/{run_id}/trace")
def run_trace(
    run_id: uuid.UUID,
    view: Literal["steps", "jobs", "events"] = "steps",
    status: str = Query("", max_length=32),
    offset: int = Query(0, ge=0),
    before: int | None = Query(None, ge=1),
    limit: int = Query(20, ge=1, le=50),
    db: Session = DB,
    actor: User = OPS,
):
    return trace.trace(
        db, actor, run_id, view=view, status=status, offset=offset, before=before, limit=limit
    )


@router.get("/runs/{run_id}/steps/{task_id}/attempts")
def step_attempts(
    run_id: uuid.UUID,
    task_id: uuid.UUID,
    offset: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=50),
    db: Session = DB,
    actor: User = OPS,
):
    return trace.attempts(db, run_id, task_id, offset, limit)


@router.post("/runs/{run_id}/recover")
def recover_run(
    run_id: uuid.UUID, data: recovery.Intervention, db: Session = DB, actor: User = SUPER
):
    return recovery.apply(db, actor, run_id, data)


def quota_out(q):
    limit = format(q.limit_cost, ".2f")
    token = hashlib.sha256(
        f"{q.id}:{limit}:{q.period}:{q.blocked}:{q.updated_at}".encode()
    ).hexdigest()
    return {
        "id": q.id,
        "project_id": q.project_id,
        "user_id": q.user_id,
        "scope": q.scope,
        "limit": q.limit_cost,
        "used": q.used_cost,
        "period": q.period,
        "blocked": q.blocked,
        "version": token,
    }


@router.get("/quotas")
def quotas(
    offset: int = Query(0, ge=0),
    limit: int = Query(25, ge=1, le=100),
    user_id: uuid.UUID | None = None,
    project_id: uuid.UUID | None = None,
    db: Session = DB,
    actor: User = ADMIN,
):
    conditions = [Quota.user_id == user_id] if user_id else []
    if project_id:
        conditions.append(Quota.project_id == project_id)
    rows = db.scalars(
        select(Quota)
        .where(*conditions)
        .order_by(Quota.created_at.desc(), Quota.id)
        .offset(offset)
        .limit(limit)
    )
    return {
        "items": tasks.describe(db, [quota_out(q) for q in rows]),
        "total": count(db, Quota, *conditions),
    }


class QuotaChange(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_version: str = Field(min_length=64, max_length=64)
    limit: Decimal = Field(ge=0, max_digits=14, decimal_places=2)
    reason: str = Field(min_length=1, max_length=300)
    blocked: bool | None = None


class QuotaCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    project_id: uuid.UUID
    user_id: uuid.UUID | None = None
    limit: Decimal = Field(ge=0, max_digits=14, decimal_places=2)
    reason: str = Field(min_length=1, max_length=300)
    blocked: bool = False


@router.get("/quotas/projects")
def quota_projects(search: str = Query("", max_length=120), db: Session = DB, actor: User = SUPER):
    stmt = select(Project).where(Project.deleted_at.is_(None))
    if search.strip():
        term = search.strip()
        stmt = stmt.where(
            or_(
                Project.name.icontains(term, autoescape=True),
                Project.code.icontains(term, autoescape=True),
            )
        )
    return [
        {"id": project.id, "name": project.name, "code": project.code}
        for project in db.scalars(stmt.order_by(Project.updated_at.desc(), Project.id).limit(25))
    ]


@router.get("/quotas/projects/{project_id}/members")
def quota_members(
    project_id: uuid.UUID,
    search: str = Query("", max_length=254),
    db: Session = DB,
    actor: User = SUPER,
):
    if not db.scalar(
        select(Project.id).where(Project.id == project_id, Project.deleted_at.is_(None))
    ):
        raise NotFound(msg("admin.theItemDoesNotExist"))
    stmt = (
        select(User)
        .join(Membership, Membership.user_id == User.id)
        .where(Membership.project_id == project_id)
    )
    if search.strip():
        term = search.strip()
        stmt = stmt.where(
            or_(
                User.email.icontains(term, autoescape=True),
                User.display_name.icontains(term, autoescape=True),
            )
        )
    return [
        {"id": member.id, "display_name": admin_name(member), "email": member.email}
        for member in db.scalars(stmt.order_by(User.display_name, User.id).limit(25))
    ]


@router.post("/quotas", status_code=201)
def create_quota(data: QuotaCreate, db: Session = DB, actor: User = SUPER):
    project_id = db.scalar(
        select(Project.id)
        .where(Project.id == data.project_id, Project.deleted_at.is_(None))
        .with_for_update()
    )
    if not project_id:
        raise NotFound(msg("admin.theItemDoesNotExist"))
    if data.user_id and not db.scalar(
        select(Membership.id).where(
            Membership.project_id == project_id, Membership.user_id == data.user_id
        )
    ):
        raise CapabilityUnsupported(msg("admin.selectMembersOfTheProjectTeam"))
    scope = "user" if data.user_id else "project"
    if db.scalar(
        select(Quota.id)
        .where(Quota.project_id == project_id, Quota.scope == scope, Quota.user_id == data.user_id)
        .limit(1)
    ):
        raise Conflict(msg("admin.alreadyAtTheLimitPleaseAdjustInTheList"))
    q = Quota(
        project_id=project_id,
        user_id=data.user_id,
        scope=scope,
        limit_cost=data.limit,
        blocked=data.blocked,
    )
    db.add(q)
    db.flush()
    audit.record(
        db,
        user_id=actor.id,
        project_id=project_id,
        action="admin.quota.create",
        target_type="quota",
        target_id=q.id,
        detail={"limit": str(data.limit), "blocked": q.blocked, "reason": data.reason},
    )
    return quota_out(q)


@router.put("/quotas/{quota_id}")
def change_quota(quota_id: uuid.UUID, data: QuotaChange, db: Session = DB, actor: User = SUPER):
    project_id = db.scalar(select(Quota.project_id).where(Quota.id == quota_id))
    if project_id is None:
        raise NotFound(msg("admin.quotaNotAvailable"))
    db.scalar(select(Project.id).where(Project.id == project_id).with_for_update())
    q = db.scalar(
        select(Quota)
        .where(Quota.id == quota_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if not q:
        raise NotFound(msg("admin.quotaNotAvailable"))
    if quota_out(q)["version"] != data.expected_version:
        raise Conflict(msg("admin.theQuotaHasBeenChangedPleaseRefreshThePage"))
    unlimited = data.limit == 0 and data.blocked is not None
    if not data.reason.strip() or (not unlimited and data.limit < q.used_cost):
        raise Conflict(msg("admin.pleaseFillInTheReasonTheQuotaCannotBe"))
    before = str(q.limit_cost)
    q.limit_cost = data.limit
    if data.blocked is not None:
        q.blocked = data.blocked
    audit.record(
        db,
        user_id=actor.id,
        action="admin.quota.update",
        target_type="quota",
        target_id=q.id,
        detail={
            "before": before,
            "after": str(data.limit),
            "blocked": q.blocked,
            "reason": data.reason.strip(),
        },
    )
    db.flush()
    return quota_out(q)


@router.get("/audit")
def audit_list(
    action: str = Query("", max_length=64),
    user_id: uuid.UUID | None = None,
    target_id: uuid.UUID | None = None,
    since: AwareDatetime | None = None,
    until: AwareDatetime | None = None,
    offset: int = Query(0, ge=0),
    limit: int = Query(25, ge=1, le=100),
    db: Session = DB,
    actor: User = ADMIN,
):
    # Global records only. Project logs may contain private creative content.
    filters = [AuditLog.project_id.is_(None)]
    sensitive = role(actor) == "super"
    if not sensitive:
        # Never expose the identity of a restricted review case or its disposition.
        filters.extend(
            [
                AuditLog.action != "admin.expense.set",
                or_(
                    AuditLog.target_type.is_distinct_from("case"),
                    AuditLog.detail["category"].astext.is_distinct_from("review"),
                ),
            ]
        )
    if action:
        filters.append(AuditLog.action.icontains(action, autoescape=True))
    if user_id:
        filters.append(AuditLog.user_id == user_id)
    if target_id:
        filters.append(AuditLog.target_id == target_id)
    if since:
        filters.append(AuditLog.created_at >= since)
    if until:
        filters.append(AuditLog.created_at < until)
    fields = ["kind", "item_id", "reason", "title"]
    if sensitive:
        fields.extend(["day", "category", "currency", "before", "after", "units", "resolution"])
    rows = db.execute(
        select(
            AuditLog.id,
            AuditLog.user_id,
            AuditLog.action,
            AuditLog.target_type,
            AuditLog.target_id,
            AuditLog.created_at,
            *(AuditLog.detail[key].label(key) for key in fields),
        )
        .where(*filters)
        .order_by(AuditLog.created_at.desc(), AuditLog.id)
        .offset(offset)
        .limit(limit)
    ).all()
    user_targets = [r.target_id for r in rows if r.target_type == "user" and r.target_id]
    targets = (
        {
            str(u.id): admin_name(u)
            for u in db.execute(
                select(User.id, User.username, User.display_name).where(User.id.in_(user_targets))
            )
        }
        if user_targets
        else {}
    )
    project_targets = [r.target_id for r in rows if r.target_type == "project" and r.target_id]
    names = (
        dict(
            db.execute(
                select(Project.id, Project.name).where(Project.id.in_(project_targets))
            ).all()
        )
        if project_targets
        else {}
    )
    return {
        "total": count(db, AuditLog, *filters),
        "items": tasks.describe(
            db,
            [
                {
                    "id": r.id,
                    "user_id": r.user_id,
                    "action": r.action,
                    "target_type": r.target_type,
                    "target_name": targets.get(str(r.target_id))
                    if r.target_type == "user"
                    else names.get(r.target_id)
                    if r.target_type == "project"
                    else r.title
                    if r.target_type == "announcement"
                    else None,
                    "read_kind": r.kind if r.action == "admin.project.read" else None,
                    "read_id": r.item_id if r.action == "admin.project.read" else None,
                    "target_id": r.target_id,
                    "created_at": r.created_at,
                    "reason": r.reason
                    if r.action.startswith("admin.")
                    or (sensitive and r.action == "billing.generation_hold_resolved")
                    else None,
                    **(
                        {
                            "expense": {
                                "day": r.day,
                                "category": r.category,
                                "currency": r.currency,
                                "before": r.before,
                                "after": r.after,
                            }
                        }
                        if sensitive and r.action == "admin.expense.set"
                        else {}
                    ),
                    **(
                        {"hold": {"resolution": r.resolution, "units": r.units}}
                        if sensitive and r.action == "billing.generation_hold_resolved"
                        else {}
                    ),
                }
                for r in rows
            ],
        ),
    }


@router.get("/system")
def system(db: Session = DB, actor: User = ADMIN):
    return {
        "storage_backend": settings.storage_backend,
        "blob_count": count(db, Blob),
        "blob_bytes": db.scalar(select(func.coalesce(func.sum(Blob.size_bytes), 0))),
        "uploads_incomplete": count(db, MediaVersion, MediaVersion.status == "uploading"),
        "attachments_incomplete": count(
            db, ConversationAttachment, ConversationAttachment.status == "uploading"
        ),
        "services": [
            {"name": display(name_key), "enabled": enabled, "configured": configured}
            for name_key, enabled, configured in [
                (
                    "admin.serviceIndex",
                    settings.library_worker_enabled,
                    bool(settings.library_indexer_url),
                ),
                (
                    "admin.serviceProcessing",
                    settings.library_processing_enabled,
                    bool(settings.library_wise_url or settings.library_mediacms_url),
                ),
                (
                    "admin.serviceTranscription",
                    settings.transcription_worker_enabled,
                    bool(settings.transcriber_url),
                ),
                (
                    "admin.serviceAgent",
                    settings.agent_worker_enabled,
                    settings.production_harness_enabled,
                ),
            ]
        ],
        "retention": {
            "gc_enabled": settings.storage_gc_enabled,
            "archive_days": settings.archive_retention_days,
            "attachment_draft_days": settings.attachment_draft_ttl_days,
        },
    }


@router.post("/system/check")
def check_system(db: Session = DB, actor: User = ADMIN):
    result = health.readiness()
    audit.record(
        db, user_id=actor.id, action="admin.system.check", detail={"status": result["status"]}
    )
    return result
