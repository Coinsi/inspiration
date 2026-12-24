"""Production tools backed by existing business jobs, quotas and immutable media.

Only trusted application code populates ToolContext.input_context.execution.
Model arguments cannot supply a request key, budget, or authorization. Generated
media remains an unselected candidate; success requires materialized CAS output.
"""

import copy
import uuid
from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import case, select

from app.core.errors import CapabilityUnsupported, Conflict, Forbidden, QuotaExceeded
from app.core.localization import msg
from app.core.media_limits import GENERATION_REFERENCE_LIMIT
from app.core.permissions import require
from app.models.creation import Creation
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.models.storage import Blob
from app.modules.generation import jobs, workbench
from app.modules.generation.error_copy import job_error_text
from app.modules.harness.context import ContextReference, revalidate_context
from app.modules.harness.media_context import describe_media, inspect_media
from app.modules.skill.schemas import SkillUse
from app.modules.tools import capabilities, registry
from app.modules.tools.capabilities import ToolPolicy
from app.storage import cas


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class GenerateArgs(Strict):
    provider: str = Field(min_length=1, max_length=120)
    prompt: str = Field(min_length=1, max_length=6000)
    request_type: Literal["image", "video", "audio"] = "image"
    count: int = Field(default=1, ge=1, le=8)
    params: dict = Field(default_factory=dict)
    provider_params: dict = Field(default_factory=dict)
    references: list[workbench.Reference] = Field(
        default_factory=list, max_length=GENERATION_REFERENCE_LIMIT
    )
    skills: list[SkillUse] = Field(default_factory=list, max_length=4)
    work_id: uuid.UUID | None = None


class JobArgs(Strict):
    job_id: uuid.UUID


class InspectArgs(Strict):
    reference: ContextReference
    metadata_only: bool = False
    frame_times_ms: list[Annotated[int, Field(ge=0, strict=True)]] = Field(
        default_factory=list, max_length=4
    )
    include_transcript: bool = True
    include_audio: bool = False


class PreviewStatusArgs(Strict):
    work_id: uuid.UUID
    change_id: uuid.UUID
    output_id: str | None = Field(default=None, max_length=200)


def _points(value):
    try:
        result = Decimal(str(value))
    except (ValueError, InvalidOperation) as exc:
        raise CapabilityUnsupported(msg('harness.theFeeMustBeAValidNonNegativeValue')) from exc
    if not result.is_finite() or result < 0:
        raise CapabilityUnsupported(msg('harness.theFeeMustBeAValidNonNegativeValue'))
    return result


def _create_request(context, args, request_key):
    from app.modules.harness import video_timing

    if args.request_type == "video" and (
        "duration" in args.params
        or ("duration" in args.provider_params and not video_timing.seconds(
            args.provider_params["duration"]
        ))
    ):
        raise CapabilityUnsupported(msg("harness.videoDuration"))
    work_id = args.work_id or context.work_id
    if args.work_id and str(args.work_id) != str(context.work_id):
        raise Forbidden(msg('harness.generateTargetThatDoesNotBelongToTheCurrent'))
    # A suggested reading is not a grant to attach that document directly to
    # a provider request. Only user-selected, version-pinned documents qualify.
    selected = {
        (str(s["id"]), s["revision"]) for s in context.skill_snapshot if not s.get("optional")
    }
    if any((str(s.id), s.revision) not in selected for s in args.skills):
        raise Forbidden(msg('harness.generateOnlyTheFixedSkillVersionSelectedInThis'))
    raw = args.model_dump(exclude={"prompt"})
    raw.update(prompt_override=args.prompt, request_key=request_key, work_id=work_id)
    return workbench.Create.model_validate(raw)


def estimate(db, ctx, context, args):
    return estimate_batch(db, ctx, [(context, args)])[0]


def estimate_batch(db, ctx, items, *, pin=False, outline=None):
    ctx = revalidate_context(db, ctx)
    require(ctx.role, "generation.trigger")
    requests = [_create_request(context, args, uuid.UUID(int=0)) for context, args in items]
    from app.modules.generation import shot_references
    from app.modules.harness import plan_quotes, story_inputs

    if outline and outline.get("shots"):
        story_inputs.attach(db, ctx, requests, outline["shots"], outline.get("studio"))
    captured = []
    costs = workbench.estimate_many(
        db, ctx, requests, on_prepared=plan_quotes.collect(captured) if pin else None
    )
    estimates = [_estimate_result(args, cost) for (_, args), cost in zip(items, costs, strict=True)]
    if pin:
        for request, estimate, (binding, inputs) in zip(requests, estimates, captured, strict=True):
            if request._continuity:
                estimate.update(
                    story=story_inputs.pin(request), continuity=shot_references.summary(request),
                    reference_count=len(inputs),
                )
            estimate["approval"] = binding
            estimate["media_inputs"] = inputs
    return estimates


def _estimate_result(args, cost):
    return {
        "estimated_points": float(_points(cost.points)),
        "detail": cost.detail,
        "request_type": args.request_type,
        "reference_count": len(args.references),
        "is_mock": args.provider == "mock",
        "requires_execution_authorization": True,
        "submitted": False,
    }


def _execution(db, ctx, context):
    grant = context.input_context.get("execution", {})
    if grant.get("generation_authorized") is not True:
        raise Forbidden(msg('harness.notYetAuthorizedForExecution'))
    try:
        run_id, task_id, request_key = (
            uuid.UUID(str(grant[k])) for k in ("run_id", "task_id", "request_key")
        )
    except (KeyError, ValueError, TypeError) as exc:
        raise Forbidden(
            msg("harness.pleaseGenerateTaskIdentifiersAndRequestIdentifiersThatRequire")
        ) from exc
    run = db.scalar(
        select(ProductionRun)
        .where(ProductionRun.id == run_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    task = db.get(ProductionTask, task_id, populate_existing=True)
    if (
        not run
        or run.project_id != ctx.project.id
        or run.created_by != ctx.user.id
        or not task
        or task.run_id != run.id
    ):
        raise Forbidden(msg('harness.thisExecutionAuthorizationDoesNotBelongToTheCurrent'))
    if run.status not in {"queued", "running"} or task.status != "running":
        raise Conflict(msg('harness.productionStepsHaveBeenPausedEndedOrAreWaiting'))
    if run.context.get("guidance_pending"):
        raise Conflict(msg('harness.evaluatingTheUserSNewGuidanceNoNewGeneration'))
    if (
        str(task.lease_token) != str(grant.get("lease_token"))
        or not task.lease_expires_at
        or task.lease_expires_at <= datetime.now(UTC)
    ):
        raise Conflict(msg('harness.theLeaseForTheProductionStepsHasExpiredAnd'))
    from app.modules.harness.plan_contracts import generation_allowed

    if not generation_allowed(run, task):
        raise Forbidden(msg('harness.theProductionTaskHasNoGeneratedAuthorizationAndAvailable'))
    if str(run.work_id or "") != str(context.work_id or ""):
        raise Forbidden(msg('harness.theAssociatedWorksOfTheTaskHaveChanged'))
    return run, task, request_key, grant


def input_counts(references):
    """A known empty list means text only. Legacy missing snapshots are unknown."""
    if not isinstance(references, list):
        return None
    counts = {}
    for ref in references:
        if not isinstance(ref, dict) or ref.get("kind") not in {"image", "video", "audio"}:
            return None
        kind = ref["role"] if ref.get("role") in ("first_frame", "last_frame") else ref["kind"]
        counts[kind] = counts.get(kind, 0) + 1
    return counts


def reservation_costs(db, run, ledger, *, receipts=None):
    ids = {uuid.UUID(entry["job_id"]) for entry in ledger.values()}
    if not ids:
        return {}
    query = select(GenerationJob.id, GenerationJob.actual_cost).where(
        GenerationJob.project_id == run.project_id, GenerationJob.id.in_(ids)
    )
    if receipts is not None:
        query = query.add_columns(
            GenerationJob.created_by, GenerationJob.request_type, GenerationJob.status,
            GenerationJob.input_snapshot["references"].label("refs"),
        ).order_by(GenerationJob.created_at, GenerationJob.id)
    costs = {}
    for row in db.execute(query):
        costs[str(row.id)] = row.actual_cost
        if receipts is not None and row.created_by == run.created_by:
            receipts.append({
                "type": row.request_type, "status": row.status,
                "references": input_counts(row.refs),
            })
    return costs


def reserve_run_budget(db, run, request_key, estimated_points, job, *, limit=None):
    """Caller holds the freshly loaded run row lock and hasn't dispatched the job.

    Failed/canceled jobs without confirmed actual cost keep their reservation;
    an uncertain provider response never releases money for another submission.
    """
    requested = _points(estimated_points)
    limit_points = _points(run.policy.get("budget_points", 0))
    if limit is not None and requested > _points(limit):
        raise QuotaExceeded(msg('harness.thisGenerationExceedsTheAuthorizedLimitForTheEvaluation'))
    ledger = copy.deepcopy(run.context.get("budget_reservations", {}))
    key = str(request_key)
    prior = ledger.get(key)
    if prior:
        if prior.get("job_id") != str(job.id):
            raise Conflict(msg('harness.theSameRequestHasBeenReservedForAnotherGeneration'))
        return
    actual = reservation_costs(db, run, ledger)
    held = Decimal(0)
    for entry in ledger.values():
        cost = actual.get(entry["job_id"])
        held += _points(cost if cost is not None else entry["estimated_points"])
    if held + requested > limit_points:
        raise QuotaExceeded(
            msg("harness.insufficientProductionBudgetIncludingReservationsForOtherParallelSteps")
        )
    ledger[key] = {"job_id": str(job.id), "estimated_points": str(requested)}
    run.context = {**run.context, "budget_reservations": ledger}
    db.flush()


def _prior_job(db, ctx, data):
    prior = db.scalar(
        select(Creation).where(
            Creation.project_id == ctx.project.id,
            Creation.created_by == ctx.user.id,
            Creation.request_key == data.request_key,
        )
    )
    if not prior:
        return None
    payload = data.model_dump(mode="json", exclude={"request_key"})
    if payload.get("work_id") is None:
        payload.pop("work_id", None)
    if prior.request != payload:
        raise Conflict(msg('harness.theSystemRequestIdentifierHasBeenUsedForDifferentGeneration'))
    job = db.scalar(
        select(GenerationJob)
        .where(
            GenerationJob.project_id == ctx.project.id,
            GenerationJob.target_type == "creation",
            GenerationJob.target_id == prior.id,
        )
        .order_by(GenerationJob.created_at, GenerationJob.id)
    )
    if not job:
        raise Conflict(msg('harness.thereAreMissingTaskRecordsForExistingCreationsPlease'))
    return job


def _bound_job(db, run, task, request_key):
    record = run.context.get("budget_reservations", {}).get(str(request_key))
    if not record:
        return None
    job = db.get(GenerationJob, uuid.UUID(record["job_id"]))
    if not job or (
        job.project_id != run.project_id or job.created_by != run.created_by
        or job.input_snapshot.get("harness_origin", {}).get("request_key") != str(request_key)
    ):
        raise Conflict(msg("harness.theSystemRequestIdentifierBelongsToAnotherExecutionStep"))
    return job


def generate(db, ctx, context, args):
    ctx = revalidate_context(db, ctx)
    require(ctx.role, "generation.trigger")
    run, task, request_key, grant = _execution(db, ctx, context)
    data = _create_request(context, args, request_key)
    from app.modules.harness import compiled_plans, video_timing

    kind, binding = compiled_plans.binding(task)
    story = task.specification.get("contract", {}).get("preflight", {}).get("story")
    if kind or story:
        previous = _bound_job(db, run, task, request_key)
    else:
        previous = _prior_job(db, ctx, data)
    if previous:
        origin = (previous.input_snapshot or {}).get("harness_origin", {})
        if origin.get("run_id") != str(run.id) or origin.get("task_id") != str(task.id):
            raise Conflict(msg('harness.theSystemRequestIdentifierBelongsToAnotherExecutionStep'))
        # The receipt may have been lost after dispatch. Observe the saved job only.
        return observe_job(db, ctx, previous)
    video_timing.acceptance(
        args.request_type, args.provider_params, task.specification.get("output_requirements", {})
    )
    preflight = task.specification.get("contract", {}).get("preflight", {})
    quoted = (
        _points(preflight["estimated_points"])
        if kind or preflight.get("approval")
        else _points(workbench.estimate(data, ctx, db).points)
    )
    # Creation and reservation roll back together if quotas/config changed.
    with db.begin_nested():
        if kind:
            job = compiled_plans.submit(db, ctx, run, task, args, data, kind, binding)
        else:
            from app.modules.harness import plan_quotes

            if story:
                from app.modules.harness import story_inputs

                compiled_plans.check_destination(run, task, "shot", story["id"])
                story_inputs.restore(db, ctx, story, data)
                _, gen, refs = workbench.prepare(db, ctx, data)
                job = workbench._persist_job(
                    db, ctx, data, gen, refs, None, target=("shot", story["id"])
                )
            else:
                job = workbench.create_job(db, ctx, data)
            plan_quotes.validate_job(task, job, job.input_snapshot)
        reserve_run_budget(
            db,
            run,
            request_key,
            max(quoted, _points(job.estimated_cost)),
            job,
            limit=grant.get("budget_limit_points"),
        )
        from app.modules.harness.resources import reserve_units

        reservations = run.context.get("resource_reservations", {}).values()
        outstanding = [e["job_id"] for e in reservations if e.get("job_id") and not e.get("actual")]
        pending_jobs = (
            {
                str(jid)
                for jid in db.scalars(
                    select(GenerationJob.id).where(
                        GenerationJob.id.in_(outstanding),
                        GenerationJob.status.in_((*jobs.ACTIVE, "succeeded")),
                    )
                )
            }
            if outstanding
            else set()
        )
        reserve_units(
            run,
            "generate:" + str(request_key),
            {
                "output_storage_bytes": args.count * 256 * 1024 * 1024,
                "media_transfer_bytes": args.count * 256 * 1024 * 1024,
            },
            job_id=job.id,
            pending_jobs=pending_jobs,
        )
        job.input_snapshot = {
            **job.input_snapshot,
            "harness_resource_limits": {
                "output_bytes": args.count * 256 * 1024 * 1024,
                "reservation_key": "generate:" + str(request_key),
            },
            "harness_origin": {
                "run_id": str(run.id),
                "task_id": str(task.id),
                "request_key": str(request_key),
                "plan_revision": task.revision,
                "extended_reads": run.context.get("profile") == "extended",
            },
        }
        db.flush()
    # Existing dispatcher commits job + budget before contacting the executor.
    jobs.dispatch(db, job)
    return observe_job(db, ctx, job)


def output_records(db, project_id, job_ids, *, check_storage=False, thumbnails=False):
    """Read only the metadata needed for observation. Physical probes are explicit."""
    if not job_ids:
        return {}
    query = (
        select(
            Generation.job_id,
            Generation.id,
            Generation.output_type,
            Generation.output_blob_hash,
            Generation.is_selected,
            Generation.thumbnail_hash,
            Blob.size_bytes,
        )
        .outerjoin(Blob, Blob.hash == Generation.output_blob_hash)
        .where(Generation.project_id == project_id, Generation.job_id.in_(job_ids))
        .where(Generation.is_job_output())
        .order_by(Generation.job_id, Generation.created_at, Generation.id)
    )
    if thumbnails:
        from app.modules.harness.technical_validation import CACHE_KEY

        # Poster generation and validation run independently. Only load the
        # measured fields from a passed receipt for this exact output hash.
        check = GenerationJob.cost_raw[CACHE_KEY].op("->")(Generation.output_blob_hash)
        missing = (Blob.width.is_(None) | Blob.height.is_(None)) | (
            (Generation.output_type != "image") & Blob.duration_ms.is_(None)
        )
        query = query.outerjoin(
            GenerationJob,
            (GenerationJob.id == Generation.job_id) & (GenerationJob.project_id == project_id),
        ).add_columns(
            Blob.width, Blob.height, Blob.duration_ms,
            case(
                (missing, case((check["status"].astext == "passed", check["metadata"])))
            ).label("validated"),
        )
    if check_storage:
        query = query.add_columns(Blob)
    outputs = {}
    for generation in db.execute(query):
        size = generation.size_bytes
        accessible = False
        if size and size > 0:
            if check_storage:
                try:
                    with cas.open_range(generation.Blob, 0, 1) as stream:
                        accessible = bool(stream.read(1))
                except (OSError, ValueError):
                    pass
        outputs.setdefault(generation.job_id, []).append(
            {
                "id": str(generation.id),
                "kind": generation.output_type,
                "blob_hash": generation.output_blob_hash,
                "storage_accessible": accessible if check_storage else None,
                "record_ready": bool(size and size > 0),
                "size_bytes": size,
                "reference": {
                    "kind": "generation",
                    "id": str(generation.id),
                    "expected_blob_hash": generation.output_blob_hash,
                },
                "is_selected": generation.is_selected,
                "checks": (["blob_record", "readable_prefix"] if accessible else ["blob_record"])
                if size and size > 0
                else [],
            }
        )
        if thumbnails:
            metadata = {}
            for name in ("width", "height", "duration_ms"):
                value = getattr(generation, name) or (generation.validated or {}).get(name)
                if type(value) is int and value > 0:
                    metadata[name] = value
            outputs[generation.job_id][-1].update(
                thumbnail_hash=generation.thumbnail_hash, metadata=metadata
            )
    return outputs


def observe_job(db, ctx, job, *, check_storage=True):
    jobs.validate_target(db, ctx.project.id, job.target_type, job.target_id)
    outputs = output_records(db, ctx.project.id, [job.id], check_storage=check_storage)
    return job_observation(job, outputs.get(job.id, []))


def job_observation(job, outputs):
    return {
        "job_id": str(job.id),
        "status": job.status,
        "estimated_points": float(job.estimated_cost or 0),
        "actual_points": float(job.actual_cost) if job.actual_cost is not None else None,
        "error": job_error_text(job),
        "outputs": outputs,
        "records_ready": job.status == "succeeded"
        and bool(outputs)
        and all(g["record_ready"] for g in outputs),
        "materialized": job.status == "succeeded"
        and bool(outputs)
        and all(g["storage_accessible"] for g in outputs),
        "is_mock": job.provider == "mock",
        "adopted": False,
        "unverified": ["full_decode", "creative_quality"],
    }


def job_observe(db, ctx, context, args):
    from app.modules.generation.service import get_job

    ctx = revalidate_context(db, ctx)
    return observe_job(db, ctx, get_job(db, ctx.project.id, args.job_id))


def inspect(db, ctx, context, args):
    if args.metadata_only:
        if args.frame_times_ms or args.include_audio:
            raise CapabilityUnsupported(msg('harness.inMetadataModeItIsNotPossibleToBoth'))
        return describe_media(db, ctx, args.reference)
    return inspect_media(
        db,
        ctx,
        args.reference,
        frame_times_ms=args.frame_times_ms,
        include_transcript=args.include_transcript,
        include_audio=args.include_audio,
    )


def preview_status(db, ctx, context, args):
    from app.modules.engineering import review, service

    ctx = revalidate_context(db, ctx)
    service.work(db, ctx, args.work_id)
    change = review.get_change(db, args.work_id, args.change_id)
    if args.output_id is None and change.preview_job_id:
        job = db.scalar(
            review.preview_query(ctx, change).where(GenerationJob.id == change.preview_job_id)
        )
    else:
        job = review.find_preview(db, ctx, change, args.output_id)
    if not job:
        return {
            "change_id": str(change.id),
            "status": "not_started",
            "job_id": None,
            "materialized": False,
            "outputs": [],
            "adopted": False,
        }
    return {"change_id": str(change.id), **observe_job(db, ctx, job)}


def register_tools():
    """Called by application composition, never by a model-supplied plugin path."""
    from app.modules.harness import (
        canvas_plan,
        inpaint_plan,
        media_plan,
        media_quote,
        target_plan,
    )

    definitions = [
        (
            media_quote.TOOL,
            "仅询价或比较多项制作成本。先查 media.models。每项指定 provider、"
            "request_type、prompt 和可选 provider_params。视频秒数填 provider_params.duration。"
            "多次独立请求用 copies，单请求内多份用 count。"
            "不会提请审批、预扣积分或生成。",
            media_quote.Request,
            media_quote.quote,
            ToolPolicy(
                effect="read",
                permissions=("agent.run", "generation.trigger"),
                idempotency="read_only",
                cancellation="not_applicable",
                recovery="repeat_read",
                output_kind="media_estimate",
            ),
        ),
        (
            media_plan.TOOL,
            "为独立创作提交一批生成提案，自动估价，等待用户确认后才执行。"
            "先查 media.models。每项填写实际 provider、request_type 和 prompt。"
            "视频秒数按模型声明的枚举填写 provider_params.duration。"
            "多次独立请求用 copies，单请求内多份用 count，不重复列出。"
            "镜头或资产候选改用 media.target_plan。",
            media_plan.Request,
            media_plan.propose,
            ToolPolicy(
                effect="read",
                permissions=("agent.run", "generation.trigger"),
                scope="conversation",
                idempotency="read_only",
                cancellation="not_applicable",
                recovery="repeat_read",
                output_kind="generation_batch_proposal",
            ),
        ),
        (
            "media.target_plan",
            "将一批独立图片、视频或音频候选生成到指定镜头或资产，请用户先审批目标和总价。"
            "先用 project.browse 或 project.read 读取目标。每项 target 填 kind、id、"
            "expected_updated_at，generation 使用 media.generate 参数与明确的参考。"
            "多份相同输入用 count，需要依赖已生成结果时分批提议。不会自动采用。",
            target_plan.Request,
            target_plan.propose,
            ToolPolicy(
                effect="read",
                permissions=("agent.run", "generation.trigger"),
                scope="conversation",
                idempotency="read_only",
                cancellation="not_applicable",
                recovery="repeat_read",
                output_kind="targeted_generation_proposal",
            ),
        ),
        (
            "media.inpaint_plan",
            "提议对一张图片局部重绘，先估价和预览，确认后只生成一张候选。"
            "先用 media.inspect 核实 reference 的原件哈希和画面，选择支持 inpaint 的模型。"
            "笔画点是左上角为原点的 [x,y] 比例，范围 0 到 1，半径为短边比例。"
            "erase=true 从选区减去笔画。用户未指定要修改的区域时先询问。",
            inpaint_plan.MaskPlan,
            inpaint_plan.propose,
            ToolPolicy(
                effect="read",
                permissions=("agent.run", "generation.trigger"),
                scope="conversation",
                idempotency="read_only",
                cancellation="not_applicable",
                recovery="repeat_read",
                output_kind="masked_edit_proposal",
            ),
        ),
        (
            "canvas.plan",
            "读取已保存画布并向对话用户提交批次审批，不会生成。请先用 project.read 确认 "
            "canvas_id 和 revision。可指定 target_node_id 只执行该节点及上游，"
            "reuse_unchanged 可复用不变的上游。用户确认后自动按依赖执行并在画布同步候选。",
            canvas_plan.CanvasPlan,
            canvas_plan.propose,
            ToolPolicy(
                effect="read",
                permissions=("agent.run", "generation.trigger"),
                scope="conversation",
                idempotency="read_only",
                cancellation="not_applicable",
                recovery="repeat_read",
                output_kind="canvas_proposal",
            ),
        ),
        (
            "media.estimate",
            "校验图片或视频生成输入与参考，返回估价；不会提交生成。",
            GenerateArgs,
            estimate,
            ToolPolicy(
                effect="read",
                permissions=("generation.trigger",),
                idempotency="read_only",
                cancellation="not_applicable",
                recovery="repeat_read",
                output_kind="media_estimate",
            ),
        ),
        (
            "media.generate",
            "在系统明确授权和预留预算内生成图片或视频候选；支持模型实际声明的参考输入。"
            "请求标识由系统注入，不能自行传入。返回 job_id 后须观察任务及入库结果，不自动采用。",
            GenerateArgs,
            generate,
            ToolPolicy(
                effect="generate",
                permissions=("generation.trigger",),
                idempotency="business_key",
                cancellation="job_cooperative",
                recovery="query_job",
                charges_on_invoke=True,
                starts_job=True,
                output_kind="media_generation_job",
                output_schema={"type": "object", "required": ["job_id", "status", "materialized"]},
            ),
        ),
        (
            "media.job_observe",
            "查询实际任务与持久素材可用性，区分上游成功与成果可读取。",
            JobArgs,
            job_observe,
            ToolPolicy(
                effect="read",
                idempotency="read_only",
                cancellation="not_applicable",
                recovery="repeat_read",
                output_kind="materialized_job",
            ),
        ),
        (
            "media.inspect",
            "检查固定图片、最多4个视频帧或最多15秒声音，明确检查范围与未覆盖内容；"
            "抽样不能证明整段视频质量。",
            InspectArgs,
            inspect,
            ToolPolicy(
                effect="read",
                idempotency="read_only",
                cancellation="not_applicable",
                recovery="repeat_read",
                output_kind="bounded_media_observation",
            ),
        ),
        (
            "engineering.preview_status",
            "查询指定候选的实际预览任务及持久结果，不启动预览或采用。",
            PreviewStatusArgs,
            preview_status,
            ToolPolicy(
                effect="read",
                idempotency="read_only",
                cancellation="not_applicable",
                recovery="repeat_read",
                output_kind="preview_status",
            ),
        ),
    ]
    for name, description, schema, handler, policy in definitions:
        if name not in registry.CATALOG:
            registry.register(
                registry.Tool(
                    name,
                    description,
                    schema,
                    group="engineering" if name.startswith("engineering.") else "media",
                ),
                handler,
            )
            capabilities.register_contract(name, policy)
