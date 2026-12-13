"""Candidate previews and atomic adoption through the existing timeline writer."""

import copy
import uuid

from sqlalchemy import String, column, literal_column, select, true, values
from sqlalchemy.orm import Bundle

from app.core.database import distinct_on
from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.core.permissions import can, require
from app.models.engineering import EngineeringChange
from app.models.generation import Generation, GenerationJob
from app.models.storage import Blob
from app.modules.engineering import schemas, service, timeline
from app.modules.generation import jobs
from app.modules.generation.error_copy import job_error_text
from app.modules.timeline import editing
from app.modules.timeline.schemas import TimelineDocumentIn


def propose_timeline(db, ctx, work, candidate, command):
    t = editing.lock(db, ctx.project.id, command.timeline_id)
    if isinstance(command, schemas.RestoreTimeline):
        old = service.snapshot_at(db, work.id, command.engineering_revision)
        captured = old.get("timeline_captures", {}).get(str(t.id))
        if not captured:
            raise NotFound(msg('engineering.thisProjectVersionDoesNotIncludeThisTimeline'))
        data = TimelineDocumentIn.model_validate(
            {
                **captured["document"],
                "revision": command.timeline_revision,
            }
        )
    else:
        data = command.document
    from app.modules.engineering.collaboration import timeline_baseline

    before = TimelineDocumentIn.model_validate(
        timeline_baseline(db, ctx, t.id, data.revision)
    ).model_dump(mode="json")
    if data.revision != t.revision:
        data = fixed_timeline_draft(data, before)
    document, frozen = jobs.document_render_snapshot(db, ctx, t.id, data)
    summary = []
    for field, label in (
        ("items", "片段"),
        ("audio", "音轨"),
        ("subtitles", "字幕"),
        ("visuals", "叠加画面"),
    ):
        old = {str(item.get("id")): item for item in before[field]}
        new = {str(item.get("id")): item for item in document[field]}
        added, removed = len(new.keys() - old.keys()), len(old.keys() - new.keys())
        changed = sum(new[key] != old[key] for key in new.keys() & old.keys())
        if added or removed or changed:
            summary.append(f"{label}：新增 {added}，修改 {changed}，移除 {removed}")
        elif list(old) != list(new):
            summary.append(f"{label}：调整顺序")
    timeline.store(candidate, t.id, document, frozen)
    return {
        "timeline_id": str(t.id),
        "expected_revision": data.revision,
        "document": document,
        "render_snapshot": frozen,
        "aspect_ratio": command.aspect_ratio,
        "summary": summary or ["保留当前剪辑内容，建立可审阅版本"],
    }


def fixed_timeline_draft(data, before):
    """Resolve omitted legacy fields against the old revision, never live edits."""
    raw = data.model_dump(mode="json")
    if "visuals" not in data.model_fields_set:
        raw["visuals"] = copy.deepcopy(before.get("visuals", []))
    for field, key in (("items", "shot_id"), ("audio", "generation_id"), ("subtitles", None)):
        used = {item["id"] for item in raw[field] if item.get("id")}
        for item in raw[field]:
            if not item.get("id"):
                previous = next(
                    (
                        old
                        for old in before[field]
                        if old.get("id") not in used
                        and (key is None or old.get(key) == item.get(key))
                    ),
                    None,
                )
                item["id"] = previous["id"] if previous else str(uuid.uuid4())
                used.add(item["id"])
            if field == "items" and not item.get("generation_id"):
                previous = next(
                    (
                        old
                        for old in before[field]
                        if old.get("id") == item["id"] and old.get("shot_id") == item.get("shot_id")
                    ),
                    None,
                )
                if not previous or not previous.get("generation_id"):
                    raise Conflict(
                        msg("engineering.theOldBaselineCandidateMustSpecifyTheFootageFor")
                    )
                item["generation_id"] = previous["generation_id"]
    return TimelineDocumentIn.model_validate(raw)


def get_change(db, work_id, change_id):
    change = db.scalar(
        select(EngineeringChange).where(
            EngineeringChange.id == change_id,
            EngineeringChange.work_id == work_id,
        )
    )
    if not change:
        raise NotFound(msg('engineering.noModificationCandidatesExist'))
    return change


# Use literal keys in the indexed expressions, including on prepared statements.
_CHANGE = GenerationJob.input_snapshot.op("->>", return_type=String)(
    literal_column("'engineering_change_id'")
)
_OUTPUT = GenerationJob.input_snapshot.op("->>", return_type=String)(
    literal_column("'engineering_output_id'")
)


def _preview_query(ctx, work_id, change_id):
    return select(GenerationJob).where(
        GenerationJob.project_id == ctx.project.id,
        _CHANGE == change_id,
        GenerationJob.input_snapshot["engineering_work_id"].astext == str(work_id),
    )


def preview_query(ctx, change):
    return _preview_query(ctx, change.work_id, str(change.id))


def _stored_output(primary, requested):
    # The editor can name the primary timeline explicitly. Its durable job
    # predates named outputs and still uses SQL NULL for that exact selection.
    if primary and requested == "timeline:" + primary:
        return None
    return requested


def find_preview(db, ctx, change, output_id=None):
    output_id = _stored_output((change.timeline_update or {}).get("timeline_id"), output_id)
    return db.scalar(
        preview_query(ctx, change)
        .where(_OUTPUT == output_id)
        .order_by(GenerationJob.created_at.desc(), GenerationJob.id.desc())
        .limit(1)
    )


def preview_receipts(db, ctx, work_id, requests):
    """Recover the latest preview per fixed selection without loading render plans."""
    if not requests:
        return {}
    changes = {
        row.id: row
        for row in db.execute(
            select(
                EngineeringChange.id, EngineeringChange.fingerprint,
                EngineeringChange.timeline_update["timeline_id"].astext.label("primary_id"),
                EngineeringChange.snapshot["native_roots"].label("roots"),
            ).where(
                EngineeringChange.work_id == work_id,
                EngineeringChange.id.in_({r.change_id for r in requests.values()}),
            )
        )
    }
    wanted = {}
    for task_id, args in requests.items():
        change = changes.get(args.change_id)
        if not change or change.fingerprint != args.fingerprint:
            continue
        output = _stored_output(change.primary_id, args.output_id)
        if output is None and not change.primary_id:
            if len(change.roots or {}) != 1:
                continue
            output = next(iter(change.roots))
        wanted[task_id] = str(change.id), output
    if not wanted:
        return {}
    # Keep the limit inside the lookup, including for a failed retry. Filtering
    # on owner first could return an older job after a collaborator retried.
    keys = values(
        column("change_id", String), column("output_id", String), name="wanted"
    ).data(list(dict.fromkeys(wanted.values())))
    latest = (
        _preview_query(ctx, work_id, keys.c.change_id)
        .with_only_columns(GenerationJob.id, GenerationJob.created_by)
        .where(_OUTPUT.is_not_distinct_from(keys.c.output_id))
        .order_by(GenerationJob.created_at.desc(), GenerationJob.id.desc())
        .limit(1)
        .correlate(keys)
        .lateral()
    )
    jobs = {
        (row.change_id, row.output_id): row
        for row in db.execute(
            select(keys, latest).select_from(keys).join(latest, true())
        )
        if row.created_by == ctx.user.id
    }
    return {task_id: jobs[key] for task_id, key in wanted.items() if key in jobs}


def timeline_updates(change):
    primary = change.timeline_update
    return [primary, *primary.get("additional_updates", [])] if primary else []


def timeline_output_id(change, update):
    return (
        None
        if update["timeline_id"] == change.timeline_update["timeline_id"]
        else "timeline:" + update["timeline_id"]
    )


def latest_previews(db, ctx, change):
    """Select the latest attempt per output *before* checking for success.

    Do not load the render plans or duplicate one media query per preview.
    """
    query = (
        preview_query(ctx, change)
        .with_only_columns(
            GenerationJob.id, GenerationJob.status, GenerationJob.error,
            GenerationJob.routing_state, _OUTPUT.label("output_id"),
        )
        .order_by(_OUTPUT, GenerationJob.created_at.desc(), GenerationJob.id.desc())
    )
    latest = distinct_on(query, _OUTPUT).subquery()
    # Read both sides from one database snapshot. The lateral lookup can use
    # (job_id, created_at, id) and stops at the first non-adopted output.
    plan = Generation.input_refs["engineering_plan"]
    media = (
        select(
            Generation.id, Generation.job_id, Generation.output_blob_hash,
            Generation.output_type, plan["root"].label("root"),
            plan["executor"].label("executor"), Blob.hash.label("available"),
        )
        .outerjoin(Blob, Generation.output_blob_hash == Blob.hash)
        .where(
            Generation.job_id == latest.c.id, Generation.project_id == ctx.project.id,
            Generation.is_job_output(),
        )
        .order_by(Generation.created_at, Generation.id)
        .limit(1)
        .lateral()
    )
    pairs = (
        select(Bundle("job", *latest.c), Bundle("output", *media.c))
        .select_from(latest)
        .outerjoin(media, latest.c.status == "succeeded")
        .order_by(latest.c.output_id)
    )
    return {
        job.output_id: (job, output if output.id else None)
        for job, output in db.execute(pairs)
    }


def preview_info(job, output):
    return {
        "job_id": str(job.id),
        "status": job.status,
        "error": job_error_text(job),
        "blob_hash": output.output_blob_hash if output else None,
        "output_type": output.output_type if output else None,
        "output_id": job.output_id,
    }


def _previews(db, ctx, change, *, timeline):
    result = {"preview_job_id": str(change.preview_job_id) if change.preview_job_id else None}
    latest = latest_previews(db, ctx, change)
    previews = {key: preview_info(*pair) for key, pair in latest.items()}
    if timeline:
        primary = previews.get(None)
        result["preview_job_id"] = primary["job_id"] if primary else None
    else:
        primary = next(
            (p for p in previews.values() if p["job_id"] == result["preview_job_id"]), None
        )
    return {**result, "preview": primary, "previews": list(previews.values())}


def details(db, ctx, change):
    return {
        **service.change_out(change),
        **_previews(db, ctx, change, timeline=bool(change.timeline_update)),
    }


def preview_progress(db, ctx, work_id, change_id):
    """Frequently polled status; never load the candidate snapshot or command history."""
    service.work(db, ctx, work_id)
    change = db.execute(
        select(
            EngineeringChange.id, EngineeringChange.work_id, EngineeringChange.status,
            EngineeringChange.preview_job_id, EngineeringChange.fingerprint,
            EngineeringChange.timeline_update["timeline_id"].astext.label("timeline_id"),
        )
        .where(EngineeringChange.id == change_id, EngineeringChange.work_id == work_id)
    ).one_or_none()
    if not change:
        raise NotFound(msg("engineering.noModificationCandidatesExist"))
    return {
        "status": change.status, "fingerprint": change.fingerprint,
        **_previews(db, ctx, change, timeline=bool(change.timeline_id)),
    }


def review_summary(db, ctx, work_id, change_id):
    """A single review fetch for the editor and chat; no project-wide revision index."""
    from app.modules.engineering import executors, impact

    work = service.work(db, ctx, work_id)
    change = get_change(db, work_id, change_id)
    before = service.snapshot_at(db, work_id, change.base_revision)
    catalog = {}
    report = impact.compare(
        db, work_id, before.get("manifest_ref"), change.snapshot.get("manifest_ref"),
        change.snapshot.get("derived_documents", []), catalog=catalog,
    )
    available = {(e["kind"], e["schema_version"]) for e in executors.describe()}
    titles = {ident: row["title"] for (ident, _), row in catalog.items()}
    timelines = {
        row["timeline_id"]: row["title"] for row in catalog.values() if row["timeline_id"]
    }
    outputs = []
    for update in timeline_updates(change):
        tid = update["timeline_id"]
        outputs.append({
            "value": "timeline:" + tid, "label": timelines.get(tid),
            "summary": update.get("summary", []),
        })
    for key, ref in change.snapshot.get("native_roots", {}).items():
        doc = catalog.get((ref["id"], ref["revision"]))
        if doc and (doc["kind"], doc["schema_version"]) in available:
            outputs.append({"value": key, "label": doc["title"]})
    originals = {r["usage_id"]: r for r in before["resources"]}
    proposed = {r["usage_id"]: r for r in change.snapshot["resources"]}
    resources = []
    for key in dict.fromkeys([*originals, *proposed]):
        left, right = originals.get(key), proposed.get(key)
        if left != right:
            resources.append({
                "before": left.get("name") if left else None,
                "after": right.get("name") if right else None,
            })
    return {
        "fingerprint": change.fingerprint, "status": change.status,
        "decision_note": change.decision_note,
        "base_revision": change.base_revision, "current_revision": work.engineering_revision,
        "can_decide": can(ctx.role, "engineering.adopt"),
        "can_preview": can(ctx.role, "engineering.edit"),
        "outputs": outputs, "resources": resources,
        "primary_timeline": (change.timeline_update or {}).get("timeline_id"),
        "titles": titles, "impact": report,
        **_previews(db, ctx, change, timeline=bool(change.timeline_update)),
    }


def preview(db, ctx, work_id, change_id, data, *, execution_snapshot=None):
    require(ctx.role, "engineering.edit")
    service.work(db, ctx, work_id, lock=True)
    change = get_change(db, work_id, change_id)
    if change.fingerprint != data.fingerprint:
        raise Conflict(msg('engineering.reviewContentDoesNotMatch'))
    updates = timeline_updates(change)
    selected = next(
        (
            u
            for u in updates
            if data.output_id in (timeline_output_id(change, u), "timeline:" + u["timeline_id"])
        ),
        None,
    )
    if not selected:
        return preview_native(db, ctx, work_id, change, data, execution_snapshot=execution_snapshot)
    output_id = timeline_output_id(change, selected)
    prior = find_preview(db, ctx, change, output_id)
    if prior and (prior.status not in ("failed", "canceled") or data.retry_job_id != prior.id):
        change.preview_job_id = prior.id
        return service.change_out(change)
    if change.status != "proposed":
        raise Conflict(msg('engineering.theSelectedCandidatesCannotBeRegeneratedForPreview'))
    service.validate_sources(db, ctx, work_id, change.snapshot)
    if selected.get("document_ref"):
        from app.modules.engineering.documents import compile_sequence

        frozen, aspect = compile_sequence(db, work_id, selected["document_ref"])
    else:
        frozen = copy.deepcopy(selected["render_snapshot"])
        aspect = selected.get("aspect_ratio", "16:9")
    job = jobs.local_job(
        db,
        ctx,
        "timeline",
        uuid.UUID(selected["timeline_id"]),
        "render",
        {
            **(execution_snapshot or {}),
            "clips": frozen["clips"],
            "options": {
                "height": 720,
                "aspect_ratio": aspect,
                "subtitle_mode": "burn",
                "mute": False,
                **frozen["tracks"],
            },
            "engineering_change_id": str(change.id),
            "engineering_work_id": str(work_id),
            "engineering_output_id": output_id,
        },
        "video",
        defer=True,
    )
    # Persist the job and its candidate link together before dispatch commits/releases locks.
    change.preview_job_id = job.id
    db.flush()
    jobs.dispatch(db, job)
    return service.change_out(change)


def preview_native(db, ctx, work_id, change, data, *, execution_snapshot=None):
    from app.modules.engineering import executors

    if change.status != "proposed":
        raise Conflict(msg('engineering.theSelectedCandidatesCannotBeRegeneratedForPreview'))
    roots = change.snapshot.get("native_roots", {})
    output_id = data.output_id
    if output_id is None and len(roots) == 1:
        output_id = next(iter(roots))
    if output_id not in roots:
        raise CapabilityUnsupported(msg('engineering.selectTheProjectOutputForPreview'))
    prior = find_preview(db, ctx, change, output_id)
    if prior:
        if prior.input_snapshot.get("engineering_output_id") != output_id:
            if prior.status in jobs.ACTIVE:
                raise Conflict(
                    msg("engineering.anotherOutputIsStillInPreviewCompleteOrCancelBefore")
                )
        elif prior.status not in ("failed", "canceled") or data.retry_job_id != prior.id:
            change.preview_job_id = prior.id
            return service.change_out(change)
    service.validate_sources(db, ctx, work_id, change.snapshot)
    plan, output_type = executors.compile_plan(db, work_id, roots[output_id])
    job = jobs.local_job(
        db,
        ctx,
        "work",
        work_id,
        "engineering_render",
        {
            **(execution_snapshot or {}),
            "engineering_plan": plan,
            "engineering_output_id": output_id,
            "engineering_change_id": str(change.id),
            "engineering_work_id": str(work_id),
        },
        output_type,
        defer=True,
    )
    change.preview_job_id = job.id
    db.flush()
    jobs.dispatch(db, job)
    return service.change_out(change)


def adopt_timeline(db, ctx, change, committed_snapshot, previews):
    require(ctx.role, "timeline.edit")
    for update in sorted(timeline_updates(change), key=lambda u: u["timeline_id"]):
        pair = previews.get(timeline_output_id(change, update))
        if not pair or pair[0].status != "succeeded":
            raise Conflict(
                msg("engineering.completeTheCandidatePreviewFirstThenConfirmTheAdoption")
            )
        adopt_one_timeline(db, ctx, change, committed_snapshot, update, pair[1])


def adopt_one_timeline(db, ctx, change, committed_snapshot, update, output):
    if not output or output.output_type != "video" or not output.available:
        raise Conflict(msg('engineering.theCandidatePreviewResultIsNotAvailablePleaseRegenerate'))
    tid = uuid.UUID(update["timeline_id"])
    t = editing.lock(db, ctx.project.id, tid)
    if t.revision != update["expected_revision"]:
        raise Conflict(msg('engineering.afterPreviewingTheTimelineHasBeenModifiedRetainThe'))
    editor = update["document"]
    if update.get("document_ref"):
        from app.modules.engineering.documents import compile_sequence, read_revision

        compile_sequence(db, change.work_id, update["document_ref"])
        _, fixed = read_revision(
            db,
            change.work_id,
            uuid.UUID(update["document_ref"]["id"]),
            update["document_ref"]["revision"],
        )
        editor = {**fixed.payload["editor"], "revision": update["expected_revision"]}
    result = editing.save_document(
        db,
        ctx,
        tid,
        TimelineDocumentIn.model_validate(editor),
        label="采用工程候选",
    )
    if update.get("document_ref"):
        from app.models.work import WorkTimeline

        link = db.get(WorkTimeline, (change.work_id, tid))
        if not link:
            link = WorkTimeline(work_id=change.work_id, timeline_id=tid)
            db.add(link)
        link.document_revision = update["document_ref"]["revision"]
    capture = committed_snapshot["timeline_captures"][str(tid)]
    capture["source_revision"] = result["revision"]
    capture["document"] = result


def pin_native_artifacts(snapshot, previews):
    """Freeze adopted render identities; later previews cannot change a saved work."""
    previous = snapshot.get("native_artifacts", {})
    pinned = {}
    for key, ref in snapshot.get("native_roots", {}).items():
        old = previous.get(key)
        if old and old.get("document_ref") == ref:
            pinned[key] = old
        pair = previews.get(key)
        output = pair[1] if pair else None
        if output and output.available and output.root == ref and output.executor:
            pinned[key] = {
                "document_ref": ref,
                "generation_id": str(output.id),
                "blob_hash": output.output_blob_hash,
                "output_type": output.output_type,
                "executor": output.executor,
            }
    if pinned:
        snapshot["native_artifacts"] = pinned
    else:
        snapshot.pop("native_artifacts", None)
