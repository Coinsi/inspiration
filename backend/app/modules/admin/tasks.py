"""Bounded cross-project metadata queries. No prompts, private filenames or raw errors."""

import re
import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import (
    Boolean,
    String,
    Uuid,
    cast,
    false,
    func,
    literal,
    literal_column,
    or_,
    select,
    union_all,
)

from app.core.errors import NotFound
from app.core.localization import display, msg, render_labels
from app.models.attachment import Attachment as ConversationAttachment
from app.models.engineering import EngineeringArchiveJob
from app.models.generation import GenerationJob
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask
from app.models.identity import Membership, Project, User
from app.models.library import LibraryMedia, MediaVersion
from app.models.media_index import MediaIndex
from app.models.media_processing import MediaProcessingRun
from app.models.operations import UNCERTAIN
from app.models.transcription import TranscriptionRun
from app.models.work import CreativeWork
from app.modules.harness import validation_feedback
from app.modules.identity.names import admin_name, masked_email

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
    "waiting_job",
    "waiting_children",
    "waiting_import",
    "waiting_transcription",
    "validating_job",
    "validating_finish",
)
ATTENTION = (
    "failed",
    "needs_attention",
    "needs_review",
    "needs_plan_approval",
    "uncertain",
    "submission_unknown",
    "waiting_input",
    "waiting_review",
    "waiting_candidate",
)


def query(kind, *, detail=False):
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
    if detail:
        # Avoid loading request snapshots, file data, transcripts or an entire run.
        fields = {
            "upload": ("uploaded_bytes", "size_bytes"),
            "attachment": ("uploaded_bytes", "size_bytes"),
            "processing": ("remote_id",),
            "index": ("completed", "total"),
            "transcription": ("completed", "total"),
            "generation": ("estimated_cost", "actual_cost"),
            "production": ("work_id",),
            "archive": ("work_id",),
        }[kind]
        q = q.add_columns(*(getattr(model, name) for name in fields))
        if kind not in ("generation", "production"):
            q = q.add_columns(model.error)
        if kind == "production":
            q = q.add_columns(func.left(model.goal, 300).label("summary"))
    return q.add_columns(
        project.label("project_id"),
        (owner if owner is not None else literal(None, Uuid)).label("user_id"),
        cast(
            getattr(model, "request_type", getattr(model, "operation", literal(""))), String
        ).label("operation"),
    )


def describe(db, rows):
    """Resolve display metadata in batches, never expose private task inputs."""
    project_ids = {uuid.UUID(str(r["project_id"])) for r in rows if r.get("project_id")}
    user_ids = {uuid.UUID(str(r["user_id"])) for r in rows if r.get("user_id")}
    projects = (
        {
            str(p.id): p
            for p in db.execute(
                select(Project.id, Project.name, Project.code, Project.deleted_at).where(
                    Project.id.in_(project_ids)
                )
            )
        }
        if project_ids
        else {}
    )
    users = (
        {
            str(u.id): (admin_name(u), masked_email(u.email))
            for u in db.execute(
                select(User.id, User.username, User.display_name, User.email).where(
                    User.id.in_(user_ids)
                )
            )
        }
        if user_ids
        else {}
    )
    for r in rows:
        for key in ("project_id", "user_id"):
            if r.get(key):
                r[key] = str(r[key])
        kind, operation = r.get("kind"), r.get("operation")
        title = TASK_TITLES.get(kind, "admin.task")
        if kind == "generation":
            title = GENERATION_TITLES.get(operation, "admin.taskRender")
        elif kind == "archive" and operation == "import":
            title = "admin.taskImport"
        r["title"] = display(title)
        project = projects.get(str(r.get("project_id")))
        r["project_name"] = project.name if project else display("admin.missingProject")
        r["project_code"] = project.code if project else None
        r["reviewable"] = bool(project and not project.deleted_at)
        name, hint = users.get(str(r.get("user_id")), (None, None))
        r["user_hint"] = hint
        r["user_name"] = name or display(
            "admin.missingUser" if r.get("user_id") else "admin.noInitiator"
        )
    return rows


STALE_MINUTES = 30
FAILURE_STATES = ("failed", "uncertain", "needs_attention", "blocked")


def submission_uncertain(status, phase, recovery):
    # Keep the same cases as the partial index, including dispatches lost before an acknowledgement.
    return (
        (recovery == "uncertain")
        | (phase == "submission_unknown")
        | ((phase == "dispatching") & ((status == "failed") | (status == "canceled")))
        | (status == "uncertain")
        | (status == "submission_unknown")
    )


def uncertain_job():
    # This constant contains only the indexed, fixed generation_job predicate.
    return literal_column(f"({UNCERTAIN})", type_=Boolean)


def uncertain_run():
    step = ProductionTask
    run = ProductionRun
    # Start with a small set of IDs from the two status indexes. An OR with a
    # correlated EXISTS on run.id otherwise visits the full history on every pulse.
    candidates = union_all(
        select(run.id).where(run.status.in_(("uncertain", "submission_unknown"))),
        select(step.run_id).where(step.status == "uncertain"),
    )
    return run.id.in_(candidates) & run.status.not_in(("succeeded", "canceled", "superseded"))


def table(kind="", *, uncertain=False, recent=0):
    def branch(key):
        part = query(key)
        if uncertain:
            part = part.where(
                uncertain_job()
                if key == "generation"
                else uncertain_run()
                if key == "production"
                else false()
            )
        if recent:
            model = MODELS[key]
            part = (
                part.where(model.status.in_(ATTENTION))
                .order_by(model.updated_at.desc(), model.id)
                .limit(recent)
            )
        return part

    kinds = ("generation", "production") if uncertain else MODELS
    return (branch(kind) if kind else union_all(*(branch(k) for k in kinds))).subquery()


def user_term(term, *, masked):
    # A partial match would let a restricted viewer recover a masked address letter by letter.
    email = (
        func.lower(User.email) == term.lower()
        if masked
        else User.email.icontains(term, autoescape=True)
    )
    return or_(
        User.display_name.icontains(term, autoescape=True),
        User.username.icontains(term, autoescape=True),
        email,
        User.username.icontains(term.removeprefix("创作者 "), autoescape=True),
    )


def filtered(
    kind="",
    state="",
    user_id=None,
    project_id=None,
    search="",
    since=None,
    until=None,
    stale_minutes=STALE_MINUTES,
    model="",
    channel="",
    request_type="",
    masked=False,
):
    t = table(kind or ("generation" if model or channel else ""), uncertain=state == "uncertain")
    conditions = []
    if state == "active":
        conditions.append(t.c.status.in_(ACTIVE))
    elif state == "stale":
        conditions.extend(
            (
                t.c.status.in_(ACTIVE),
                t.c.updated_at <= datetime.now(UTC) - timedelta(minutes=stale_minutes),
            )
        )
    elif state == "attention":
        conditions.append(t.c.status.in_(ATTENTION))
    elif state and state != "uncertain":
        conditions.append(t.c.status == state)
    if user_id:
        conditions.append(t.c.user_id == user_id)
    if project_id:
        conditions.append(t.c.project_id == project_id)
    if since:
        conditions.append(t.c.created_at >= since)
    if until:
        conditions.append(t.c.created_at < until)
    if request_type:
        conditions.extend((t.c.kind == "generation", t.c.operation == request_type))
    if model or channel:
        job = GenerationJob
        matching = select(job.id)
        if model:
            matching = matching.where(
                func.coalesce(job.routing_state["model_name"].astext, job.provider) == model
            )
        if channel:
            expression = job.routing_state["channel_name"].astext
            matching = matching.where(
                expression.is_(None) if channel == "@unassigned" else expression == channel
            )
        conditions.extend((t.c.kind == "generation", t.c.id.in_(matching)))
    if search.strip():
        term = search.strip()
        # Pasted IDs and the displayed #xxxxxxxx prefixes use UUID indexes.
        # A copied step ID should also lead back to the owning production run.
        if re.fullmatch(r"#[0-9a-fA-F]{8}", term):
            prefix = term[1:]
            conditions.append(
                t.c.id.between(
                    uuid.UUID(hex=prefix.ljust(32, "0")),
                    uuid.UUID(hex=prefix.ljust(32, "f")),
                )
            )
            return t, conditions
        try:
            ident = uuid.UUID(term.removeprefix("#"))
        except ValueError:
            pass
        else:
            conditions.append(
                or_(
                    t.c.id == ident,
                    (t.c.kind == "production")
                    & (
                        t.c.id
                        == select(ProductionTask.run_id)
                        .where(ProductionTask.id == ident)
                        .scalar_subquery()
                    ),
                )
            )
            return t, conditions
        conditions.append(
            or_(
                cast(t.c.id, String).icontains(term, autoescape=True),
                t.c.project_id.in_(
                    select(Project.id).where(
                        or_(
                            Project.name.icontains(term, autoescape=True),
                            Project.code.icontains(term, autoescape=True),
                        )
                    )
                ),
                t.c.user_id.in_(select(User.id).where(user_term(term, masked=masked))),
            )
        )
    return t, conditions


def listing(db, *, offset=0, limit=25, order="created", include_total=True, **filters):
    t, conditions = filtered(**filters)
    sort = {
        "created": t.c.created_at.desc(),
        "updated": t.c.updated_at.desc(),
        "oldest": t.c.updated_at.asc(),
    }[order]
    # Interactive queues need a next page, not a full scan on every refresh.
    rows = (
        db.execute(
            select(t)
            .where(*conditions)
            .order_by(sort, t.c.kind, t.c.id)
            .offset(offset)
            .limit(limit + 1)
        )
        .mappings()
        .all()
    )
    more = len(rows) > limit
    items = describe(db, [dict(r) for r in rows[:limit]])
    diagnostics(db, items)
    result = {"items": items, "more": more}
    if include_total:
        result["total"] = (
            offset + len(items)
            if not more and (not offset or items)
            else db.scalar(select(func.count()).select_from(t).where(*conditions))
        )
    return result


def diagnosis(error, status, check=None):
    if isinstance(error, dict) and error.get("code") == "TECHNICAL_VALIDATION_FAILED":
        # Rebuild from measured facts, never interpolate raw provider text or saved message_args.
        try:
            reason = validation_feedback.detail(check or {})
        except (AttributeError, IndexError, KeyError, TypeError):
            reason = msg("validation.unknown")
        return {"http_status": None, "message": render_labels(reason)}
    raw = str(error or "").lower()
    code = re.search(
        r"(?:http(?:/\d(?:\.\d)?)?|status(?:_code)?|response)[\s=:/'\"]+([45]\d\d)", raw
    )
    code = code.group(1) if code else None
    if status in ("uncertain", "submission_unknown") or any(
        term in raw
        for term in (
            "submission_unknown",
            "submission unknown",
            "uncertain",
            "无法确认",
            "受理状态不明",
        )
    ):
        message = display("admin.unknownSubmission")
    elif code in {"401", "403"}:
        message = display("admin.checkPermissions")
    elif code == "429" or "rate limit" in raw or "限流" in raw:
        message = display("admin.upstreamTrafficLimitIsInsufficientPleaseCheckTheChannel")
    elif "timeout" in raw or "timed out" in raw or "超时" in raw:
        message = display("admin.connectionOrTaskTimeoutPleaseCheckTheServiceStatus")
    elif code and code.startswith("5"):
        message = display("admin.upstreamFailure")
    elif code in {"400", "413", "422"}:
        message = display("admin.invalidInputs")
    elif "quota" in raw or "额度" in raw or "余额" in raw:
        message = display("admin.insufficientQuota")
    elif "limit_exceeded" in raw or "no_progress" in raw:
        message = display("admin.runLimit")
    elif "permission" in raw or "forbidden" in raw:
        message = display("admin.checkPermissions")
    elif "model_configuration" in raw or "provider_error" in raw:
        message = display("admin.providerFailure")
    elif "generation_job_failed" in raw:
        message = display("admin.generationFailure")
    elif "decision_correction" in raw or "execution_error" in raw:
        message = display("admin.stepFailed")
    elif "index" in raw or "索引" in raw:
        message = display("admin.indexProcessingEncounteredAnExceptionPleaseCheckTheConfiguration")
    elif error:
        message = display("admin.executionExceptionOccurredPleaseUseTheTaskIdTo")
    elif status in ATTENTION:
        message = display("admin.needsAttention")
    else:
        message = display("admin.noErrorRecorded")
    return {"http_status": code, "message": message}


def _diagnostic_label(value):
    """Only provider aliases and enum-like values, never endpoints, prompts or keys."""
    if not isinstance(value, str) or not re.fullmatch(r"[\w .()·+:/-]{1,100}", value):
        return None
    if re.search(r"(?i)://|(?:sk-|bearer |api[_-]?key|token[ :])|[\da-f]{32}", value):
        return None
    return value


def _job_info(row):
    phase = _diagnostic_label(row.phase)
    unknown = submission_uncertain(row.status, phase, row.recovery)
    return {
        "id": row.id,
        "status": row.status,
        "type": row.request_type,
        "model": _diagnostic_label(row.model_name) or _diagnostic_label(row.provider),
        "channel": _diagnostic_label(row.channel_name),
        "phase": phase,
        "receipt": bool(row.receipt),
        "uncertain": unknown,
        "diagnosis": diagnosis("submission_unknown" if unknown else row.error, row.status),
    }


def _failures(db, ids, limit):
    # Rank lightweight IDs first. Fetch state and latest attempt only for the
    # selected rows, never for every historical failure of a long-running agent.
    t, a = ProductionTask, ProductionAttempt
    ranked = (
        select(
            t.id,
            func.row_number()
            .over(
                partition_by=t.run_id,
                order_by=(
                    (t.status == "uncertain").desc(),
                    t.updated_at.desc(),
                    t.id,
                ),
            )
            .label("position"),
        )
        .where(t.run_id.in_(ids), t.status.in_(FAILURE_STATES))
        .subquery()
    )
    latest = (
        select(a.id)
        .where(a.task_id == t.id)
        .order_by(a.number.desc())
        .limit(1)
        .correlate(t)
        .scalar_subquery()
    )
    return db.execute(
        select(
            t.run_id,
            t.id,
            t.status,
            t.attempts,
            t.kind,
            t.updated_at,
            t.error,
            func.coalesce(
                t.state["technical_checks"][-1], t.state["finish_technical_checks"][-1]
            ).label("last_check"),
            t.plan_position,
            a.operation["phase"].astext.label("phase"),
            a.operation["tool"].astext.label("tool"),
            ranked.c.position,
        )
        .select_from(ranked)
        .join(t, t.id == ranked.c.id)
        .outerjoin(a, a.id == latest)
        .where(ranked.c.position <= limit)
        .order_by(ranked.c.position)
    )


def diagnostics(db, items, *, detail=False):
    """Batch the current failures and referenced jobs for this page only."""
    runs = {r["id"]: r for r in items if r["kind"] == "production"}
    jobs = {r["id"]: r for r in items if r["kind"] == "generation"}
    linked = {}
    if runs:
        t, run = ProductionTask, ProductionRun
        for result in db.execute(
            select(
                run.id, run.model_provider, run.orchestrator, run.error, run.conversation_id
            ).where(run.id.in_(runs))
        ):
            item = runs[result.id]
            item["model"] = _diagnostic_label(result.model_provider)
            item["orchestrator"] = result.orchestrator
            if detail:
                item["conversation_id"] = result.conversation_id
                item["failures"] = []
            if detail or result.error:
                item["diagnosis"] = diagnosis(result.error, item["status"])
        if not detail:
            # Group only the runs on this page. Do not fetch their graphs or event histories.
            for run_id, state, total in db.execute(
                select(t.run_id, t.status, func.count())
                .where(t.run_id.in_(runs), t.status != "superseded")
                .group_by(t.run_id, t.status)
            ):
                runs[run_id].setdefault("progress", {})[state] = total
        affected = [
            key
            for key, item in runs.items()
            if item["status"] not in ("succeeded", "canceled", "superseded")
            and (detail or not set(item.get("progress", {})).isdisjoint(FAILURE_STATES))
        ]
        for step in _failures(db, affected, 20 if detail else 1) if affected else ():
            item = runs[step.run_id]
            error = step.error if isinstance(step.error, dict) else {}
            code = _diagnostic_label(error.get("code"))
            issue = {
                "id": step.id,
                "kind": _diagnostic_label(step.kind),
                "status": step.status,
                "attempts": step.attempts,
                "updated_at": step.updated_at,
                "code": code,
                "position": step.plan_position,
                "tool": _diagnostic_label(step.tool),
                "phase": _diagnostic_label(step.phase),
                "diagnosis": diagnosis(error, step.status, step.last_check),
            }
            if detail:
                item["failures"].append(issue)
            if step.position == 1:
                item["diagnosis"] = issue["diagnosis"]
                item["failure_tool"] = issue["tool"]
                item["uncertain"] = step.status == "uncertain"
            try:
                job_id = uuid.UUID(str(error.get("job_id")))
            except ValueError:
                continue
            linked.setdefault(job_id, []).append((item, issue, step.position == 1))
    if not jobs and not linked:
        return
    j = GenerationJob
    route = j.routing_state
    for job in db.execute(
        select(
            j.id,
            j.project_id,
            j.provider,
            j.status,
            j.request_type,
            j.created_by,
            func.left(j.error, 4096).label("error"),
            j.external_job_id.is_not(None).label("receipt"),
            route["model_name"].astext.label("model_name"),
            route["channel_name"].astext.label("channel_name"),
            route["phase"].astext.label("phase"),
            route["harness_delivery"]["recovery"].astext.label("recovery"),
            j.input_snapshot["harness_origin"]["run_id"].astext.label("run_id"),
        ).where(j.id.in_(jobs.keys() | linked.keys()))
    ):
        info = _job_info(job)
        if job.id in jobs:
            item = jobs[job.id]
            item["model"] = info["model"]
            item["channel"] = info["channel"]
            item["uncertain"] = info["uncertain"]
            item["diagnosis"] = info["diagnosis"]
            if detail:
                item["generation"] = info
                if job.run_id and re.fullmatch("[a-f0-9-]{36}", job.run_id):
                    item["run_id"] = job.run_id
        for item, issue, first in linked.get(job.id, ()):
            if (
                str(job.project_id) != str(item["project_id"])
                or job.run_id != str(item["id"])
                or str(job.created_by) != str(item["user_id"])
            ):
                continue
            issue["generation"] = info
            if info["uncertain"] or (
                job.error
                and issue["code"]
                not in {
                    "GENERATION_SUBMISSION_UNCERTAIN",
                    "TECHNICAL_VALIDATION_FAILED",
                }
            ):
                issue["diagnosis"] = info["diagnosis"]
                if first:
                    item["diagnosis"] = info["diagnosis"]


def detail(db, actor, kind, task_id):
    row = db.execute(query(kind, detail=True).where(MODELS[kind].id == task_id)).mappings().first()
    if not row:
        raise NotFound(msg("admin.taskNotFound"))
    meta = {
        k: row[k]
        for k in (
            "id",
            "kind",
            "status",
            "operation",
            "project_id",
            "user_id",
            "created_at",
            "updated_at",
        )
    }
    result = describe(db, [meta])[0]
    result["diagnosis"] = diagnosis(row.get("error"), row.status)
    diagnostics(db, [result], detail=True)
    result["has_upstream_receipt"] = bool(
        result.get("generation", {}).get("receipt") or row.get("remote_id")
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
        if row.work_id:
            result["work_name"] = db.scalar(
                select(CreativeWork.title).where(
                    CreativeWork.id == row.work_id,
                    CreativeWork.project_id == pid,
                )
            )
        if kind == "production":
            result["summary"] = row.summary
    return result
