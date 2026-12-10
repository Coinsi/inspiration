"""Bounded cross-project metadata queries. No prompts, private filenames or raw errors."""

import re
import uuid

from sqlalchemy import String, cast, func, literal, or_, select, union_all

from app.core.errors import NotFound
from app.core.localization import display, msg
from app.models.attachment import Attachment as ConversationAttachment
from app.models.engineering import EngineeringArchiveJob
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun
from app.models.identity import Membership, Project, User
from app.models.library import LibraryMedia, MediaVersion
from app.models.media_index import MediaIndex
from app.models.media_processing import MediaProcessingRun
from app.models.transcription import TranscriptionRun
from app.models.work import CreativeWork

MODELS = {
    "generation": GenerationJob,
    "production": ProductionRun,
    "upload": MediaVersion,
    "attachment": ConversationAttachment,
    "index": MediaIndex,
    "processing": MediaProcessingRun,
    "transcription": TranscriptionRun,
    "archive": EngineeringArchiveJob,
}
TASK_TITLES = {
    "production": "admin.taskProduction",
    "upload": "admin.taskUpload",
    "attachment": "admin.taskAttachment",
    "index": "admin.taskIndex",
    "processing": "admin.taskProcessing",
    "transcription": "admin.taskTranscription",
    "archive": "admin.taskArchive",
}
GENERATION_TITLES = {
    "image": "admin.taskImage",
    "video": "admin.taskVideo",
    "audio": "admin.taskAudio",
}
ACTIVE = (
    "pending",
    "queued",
    "submitted",
    "running",
    "processing",
    "waiting",
    "uploading",
    "probing",
)
ATTENTION = (
    "failed",
    "needs_attention",
    "needs_review",
    "needs_plan_approval",
    "uncertain",
    "submission_unknown",
)


def query(kind):
    model = MODELS[kind]
    project = getattr(model, "project_id", None)
    owner = getattr(model, "created_by", None)
    q = select(
        literal(kind).label("kind"), model.id, model.status, model.created_at, model.updated_at
    )
    if kind in {"upload", "index", "processing"}:
        if kind != "upload":
            q = q.select_from(model).join(MediaVersion, model.version_id == MediaVersion.id)
        q = q.join(LibraryMedia, MediaVersion.media_id == LibraryMedia.id)
        project = LibraryMedia.project_id
    elif kind == "archive":
        q = q.select_from(model).join(CreativeWork, model.work_id == CreativeWork.id)
        project = CreativeWork.project_id
    return q.add_columns(
        cast(project, String).label("project_id"),
        (cast(owner, String) if owner is not None else literal(None, String)).label("user_id"),
        cast(
            getattr(model, "request_type", getattr(model, "operation", literal(""))), String
        ).label("operation"),
    )


def describe(db, rows):
    """Resolve display metadata in batches, never expose private task inputs."""
    project_ids = {uuid.UUID(str(r["project_id"])) for r in rows if r.get("project_id")}
    user_ids = {uuid.UUID(str(r["user_id"])) for r in rows if r.get("user_id")}
    projects = (
        {str(p.id): p.name for p in db.scalars(select(Project).where(Project.id.in_(project_ids)))}
        if project_ids
        else {}
    )
    users = (
        {
            str(u.id): (u.display_name or u.username)
            for u in db.scalars(select(User).where(User.id.in_(user_ids)))
        }
        if user_ids
        else {}
    )
    for r in rows:
        kind, operation = r.get("kind"), r.get("operation")
        title = TASK_TITLES.get(kind, "admin.task")
        if kind == "generation":
            title = GENERATION_TITLES.get(operation, "admin.taskRender")
        elif kind == "archive" and operation == "import":
            title = "admin.taskImport"
        r["title"] = display(title)
        project_name = projects.get(str(r.get("project_id")))
        r["project_name"] = (
            project_name if project_name is not None else display("admin.missingProject")
        )
        r["user_name"] = users.get(str(r.get("user_id"))) or display(
            "admin.missingUser" if r.get("user_id") else "admin.noInitiator"
        )
    return rows


def table(kind=""):
    return (query(kind) if kind else union_all(*(query(k) for k in MODELS))).subquery()


def filtered(kind="", state="", user_id=None, project_id=None, search=""):
    t = table(kind)
    conditions = []
    if state == "active":
        conditions.append(t.c.status.in_(ACTIVE))
    elif state == "attention":
        conditions.append(t.c.status.in_(ATTENTION))
    elif state:
        conditions.append(t.c.status == state)
    if user_id:
        conditions.append(t.c.user_id == str(user_id))
    if project_id:
        conditions.append(t.c.project_id == str(project_id))
    if search.strip():
        term = search.strip()
        conditions.append(
            or_(
                cast(t.c.id, String).icontains(term, autoescape=True),
                t.c.project_id.in_(
                    select(cast(Project.id, String)).where(
                        Project.name.icontains(term, autoescape=True)
                    )
                ),
                t.c.user_id.in_(
                    select(cast(User.id, String)).where(
                        or_(
                            User.display_name.icontains(term, autoescape=True),
                            User.username.icontains(term, autoescape=True),
                        )
                    )
                ),
            )
        )
    return t, conditions


def listing(db, *, offset=0, limit=25, **filters):
    t, conditions = filtered(**filters)
    total = db.scalar(select(func.count()).select_from(t).where(*conditions))
    rows = db.execute(
        select(t)
        .where(*conditions)
        .order_by(t.c.created_at.desc(), t.c.kind, t.c.id)
        .offset(offset)
        .limit(limit)
    ).mappings()
    return {"items": describe(db, [dict(r) for r in rows]), "total": total}


def diagnosis(error, status):
    raw = str(error or "").lower()
    code = re.search(r"(?:http[ /:]|status(?:_code)?[\s=:]+)([45]\d\d)", raw)
    code = code.group(1) if code else None
    if "unknown" in raw or "uncertain" in raw or "无法确认" in raw:
        message = display('admin.unknownSubmission')
    elif code in {"401", "403"}:
        message = display('admin.checkPermissions')
    elif code == "429" or "rate limit" in raw:
        message = display('admin.upstreamTrafficLimitIsInsufficientPleaseCheckTheChannel')
    elif "timeout" in raw or "超时" in raw:
        message = display('admin.connectionOrTaskTimeoutPleaseCheckTheServiceStatus')
    elif "index" in raw or "索引" in raw:
        message = display('admin.indexProcessingEncounteredAnExceptionPleaseCheckTheConfiguration')
    elif error:
        message = display('admin.executionExceptionOccurredPleaseUseTheTaskIdTo')
    elif status in ATTENTION:
        message = display('admin.needsAttention')
    else:
        message = display('admin.noErrorRecorded')
    return {"http_status": code, "message": message}


def detail(db, actor, kind, task_id):
    t = table(kind)
    meta = db.execute(select(t).where(t.c.id == task_id)).mappings().first()
    if not meta:
        raise NotFound(msg('admin.taskNotFound'))
    row = db.get(MODELS[kind], task_id)
    result = describe(db, [dict(meta)])[0]
    result["diagnosis"] = diagnosis(getattr(row, "error", None), row.status)
    result["has_upstream_receipt"] = bool(
        getattr(row, "external_job_id", None) or getattr(row, "remote_id", None)
    )
    if kind in {"upload", "attachment"}:
        result["transfer"] = {"uploaded_bytes": row.uploaded_bytes, "size_bytes": row.size_bytes}
    if kind in {"index", "transcription"}:
        result["progress"] = {"completed": row.completed, "total": row.total}
    if kind == "generation":
        result["cost"] = {"estimated": row.estimated_cost, "actual": row.actual_cost}
    # A platform administrator does not acquire project access by opening this page.
    pid = uuid.UUID(result["project_id"])
    member = db.scalar(
        select(Membership.id)
        .join(Project)
        .where(
            Membership.project_id == pid,
            Membership.user_id == actor.id,
            Project.deleted_at.is_(None),
        )
    )
    route = {
        "generation": "tasks",
        "production": "workbench?view=chat",
        "upload": "materials",
        "attachment": "materials",
        "index": "materials",
        "processing": "materials",
        "transcription": "transcriptions",
        "archive": "works",
    }[kind]
    result["project_url"] = f"/projects/{pid}/{route}" if member else None
    result["work_name"] = None
    result["summary"] = None
    if member and kind in {"production", "archive"}:
        work = db.get(CreativeWork, row.work_id) if row.work_id else None
        if work and work.project_id == pid:
            result["work_name"] = work.title
        if kind == "production":
            result["summary"] = row.goal[:300]
    return result
