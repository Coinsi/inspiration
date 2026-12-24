"""Read-only plan preflight and immutable executable capability snapshots.

Call after execution authorization (including budget changes), before scheduling
an approved plan. Draft plans may be stored before these execution prerequisites
are satisfied. Preflight never invokes a tool handler or starts a provider job.
"""

import copy
import hashlib
import json
from decimal import ROUND_CEILING, Decimal

from pydantic import ValidationError

from app.core.errors import (
    AppError,
    CapabilityUnsupported,
    Conflict,
    Forbidden,
    NotFound,
    QuotaExceeded,
)
from app.core.localization import msg
from app.core.permissions import require
from app.modules.harness.compiled_plans import KINDS
from app.modules.harness.context import resolve_references, revalidate_context
from app.modules.tools import capabilities, registry
from app.modules.tools.contracts import ToolContext

CONTRACT_VERSION = 1
_PREFLIGHTS = {}


def register_preflight(name, validator):
    """Trusted plugins can add pure input checks without coupling to an agent kernel."""
    if name not in registry.CATALOG or name in _PREFLIGHTS or not callable(validator):
        raise ValueError("register a tool before its unique read-only preflight")
    _PREFLIGHTS[name] = validator


def _digest(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()


def snapshot(capability):
    policy = capability.policy.model_dump(mode="json") if capability.policy else None
    return {
        "version": capability.version,
        "contract_version": capability.contract_version,
        "input_schema_hash": _digest(capability.input_schema),
        "output_schema_hash": _digest(capability.output_schema),
        "effect": capability.effect,
        "policy": policy,
        "requires_review": capability.requires_review,
    }


def _prior_video_contract(capability, expected, live):
    """Only the two advisory schemas gained optional timing limits.

    Reconstruct the precise old hash for an in-flight chat. This never applies
    to a job, a paid call, a changed policy, or a new tool version.
    """
    if (
        capability.name not in {"media.quote", "media.plan"} or capability.version != 1
        or capability.effect != "read" or capability.requires_review
        or not capability.policy or capability.policy.charges_on_invoke
        or capability.policy.starts_job
    ):
        return False
    prior = copy.deepcopy(capability.input_schema)
    item = prior.get("$defs", {}).get("Item", {})
    for field in ("min_duration_ms", "max_duration_ms"):
        if field in item.get("required", []) or not item.get("properties", {}).pop(field, None):
            return False
    return {**live, "input_schema_hash": _digest(prior)} == expected


def assert_frozen_tool(name, frozen, *, ctx=None, context=None):
    """Reject version *and* undeclared schema/effect drift before executing an action."""
    if frozen.get("contract_version") != CONTRACT_VERSION:
        raise Conflict(msg('harness.taskToolContractVersionIsIncompatiblePleaseRecheckThe'))
    expected = frozen.get("tool_contracts", {}).get(name)
    if not expected:
        raise Conflict(msg('harness.theToolHasNotYetReadAndFixedTheContract'))
    capability = capabilities.get_capability(name, ctx=ctx, context=context)
    live = snapshot(capability)
    if live != expected and not _prior_video_contract(capability, expected, live):
        raise Conflict(
            msg("harness.theToolVersionOrExecutionContractHasChangedConfirm"), {"tool": name}
        )
    if not capability.available:
        raise CapabilityUnsupported(capability.unavailable_reason)
    return capability


def task_grants(run, task, parent=None):
    """Omission inherits; explicit lists only narrow the application grant."""
    spec = task.model_dump(mode="json") if hasattr(task, "model_dump") else task
    inherited = parent.specification if parent is not None else {}
    scope = inherited.get("scope")
    if scope is None:
        scope = run.context.get("scope", [])
    allowed = inherited.get("allowed_tools")
    selected = spec.get("scope") if spec.get("scope") is not None else scope

    def key(item):
        return item["target_type"], str(item["target_id"])

    if not {key(s) for s in selected} <= {key(s) for s in scope}:
        raise Forbidden(msg('harness.subtasksCannotExpandTheScopeOfCreativeObjects'))
    tools = spec.get("allowed_tools") if spec.get("allowed_tools") is not None else allowed
    if allowed is not None and not set(tools or []) <= set(allowed):
        raise Forbidden(msg('harness.theSubTaskCannotExpandTheToolSScope'))
    requested = [*spec.get("tools", []), *([spec["tool"]] if spec.get("tool") else [])]
    if tools is not None and not set(requested) <= set(tools):
        raise Forbidden(msg('harness.theTaskInvolvesToolsThatAreNotWithinOur'))
    return {"scope": selected, "allowed_tools": tools}


def generation_allowed(run, task):
    """A conversation budget caps cost. Only an approved branch can spend it."""
    if "generate" not in run.policy.get("effects", []) or run.policy.get("budget_points", 0) <= 0:
        return False
    if not run.context.get("task_generation_grants"):
        return True  # Preserve non-chat and already running legacy plans.
    if task is None:
        return False
    grant = task.state.get("generation_grant")
    return bool(grant and grant in run.context.get("plan_grants", []))


def authorize_generation(run, pending, accepted, grant):
    if not run.context.get("task_generation_grants"):
        return
    for task in accepted:
        if task.kind == "agent" or task.specification.get("tool") == "media.generate":
            if "generate" in run.policy["effects"] and run.policy["budget_points"] > 0:
                task.state = {**task.state, "generation_grant": grant}
    if pending and all(task.kind == "tool" for task in accepted):
        # The user confirmed concrete steps, including the price of generation.
        # A previously delegated coordinator cannot use the new ceiling to
        # charge for an unrelated extra step or grant one to another agent.
        pending.state = {k: v for k, v in pending.state.items() if k != "generation_grant"}


def tool_context(run, grants=None, *, task=None):
    from app.core.config import settings
    from app.modules.harness import connected_apps, file_pins

    root_scope = run.context.get("scope") or []
    selected = (grants or {}).get("scope")
    effective = root_scope if selected is None else selected
    files = file_pins.effective(run, task)
    if sources := (getattr(task, "state", None) or {}).get("outline", {}).get("sources"):
        files = [*files, *sources]
    return ToolContext(
        scope=effective,
        skill_snapshot=run.context.get("skills", []) or run.context.get("optional_skills", []),
        work_id=run.work_id,
        input_context={
            "conversation_id": str(run.conversation_id) if run.conversation_id else None,
            "project_files": files,
            "studio": (getattr(task, "state", None) or {}).get("outline", {}).get("studio", {}),
            file_pins.READS: (getattr(task, "state", None) or {}).get(file_pins.READS, {}),
            "narrowed_scope": bool(root_scope and effective != root_scope),
            "use_memory": bool(run.conversation_id and run.context.get("use_memory")),
            "drive_access": connected_apps.scope(run, task),
            "allow_web": bool(
                run.conversation_id and not run.context.get("private_drive")
                and (run.context.get("allow_web") or run.context.get("web_references"))
                and settings.web_research_enabled
            ),
            "cloud_documents": (
                run.context.get("cloud_documents", []) if run.conversation_id else []
            ),
            "web_references_only": bool(
                run.context.get("web_references") and not run.context.get("allow_web")
            ),
            "allow_sandbox": bool(run.conversation_id and run.context.get("allow_sandbox")),
        },
    )


def task_context(run, task):
    """Use identical grants and chat pins during execution and delayed approval."""
    scope = task.specification.get("scope") if task else None
    context = tool_context(run, {"scope": scope} if scope is not None else None, task=task)
    if run.conversation_id and run.context.get("current_attachments"):
        from app.modules.harness.attachment_context import current_references

        selected = task.specification.get("references") if task else None
        # Restrict sharing to complete, current-turn files explicitly available
        # in this task. A range, crop, history entry or raw hash grants nothing.
        pins = current_references(
            run.context["current_attachments"],
            available=selected or run.context.get("references", []),
        )
        context.input_context["shareable_attachments"] = {
            ref["id"]: ref["expected_blob_hash"] for ref in pins
            if ref["kind"] == "attachment"
            and all(ref.get(field) is None for field in ("region", "start_ms", "end_ms"))
        }
    if cut := (getattr(task, "state", None) or {}).get("outline", {}).get("assembly"):
        context.input_context["assembly"] = cut
    # Worker packets and persisted proposal arguments use serialized work IDs.
    context.work_id = str(run.work_id) if run.work_id else None
    return context


def _capability(ctx, context, run, name):
    capability = capabilities.get_capability(name, ctx=ctx, context=context)
    policy = capability.policy
    if policy:
        for permission in policy.permissions:
            require(ctx.role, permission)
    if not capability.available:
        raise CapabilityUnsupported(capability.unavailable_reason)
    if capability.effect not in run.policy.get("effects", []) or capability.effect == "adopt":
        raise Forbidden(msg('harness.theProductionPlanIncludesUnauthorizedActions'), {"tool": name})
    if policy.charges_on_invoke and Decimal(str(run.policy.get("budget_points", 0))) <= 0:
        raise QuotaExceeded(
            msg("harness.theProductionPlanIncludesBillingOperationsPleaseSetTheExecution")
        )
    return capability


def _scoped_arguments(ctx, context, capability, parsed):
    policy = capability.policy
    if policy.scope == "target":
        registry.scoped(context, parsed)
        from app.modules.assist.targets import get_adapter

        if capability.effect == "candidate":
            require(ctx.role, get_adapter(parsed.target_type).edit_action)
    if policy.scope == "work":
        if str(parsed.work_id) != str(context.work_id):
            raise Forbidden(msg('harness.theModificationTargetsOfThePlanDoNotBelong'))
    if policy.scope == "selected_skill":
        selected = next((s for s in context.skill_snapshot if s["id"] == str(parsed.id)), None)
        if not selected:
            raise Forbidden(msg('harness.theSkillsPlannedToBeReferencedWereNotSelected'))
    if policy.idempotency == "request_key" and not getattr(parsed, "request_key", None):
        raise CapabilityUnsupported(msg('harness.writingCandidateRequiresAFixedRequestIdentifier'))


def _preview(db, ctx, context, args):
    from app.modules.engineering import executors, review
    from app.modules.engineering import service as engineering

    change = review.get_change(db, args.work_id, args.change_id)
    if change.fingerprint != args.fingerprint:
        raise Conflict(msg('harness.candidateHasChangedPleaseReadThePreviewTargetAgain'))
    if change.status != "proposed":
        raise Conflict(msg('harness.thePreviewPlanMustReferenceTheCandidateToBe'))
    engineering.validate_sources(db, ctx, args.work_id, change.snapshot)
    updates = review.timeline_updates(change)
    selected = next(
        (
            u
            for u in updates
            if args.output_id
            in (review.timeline_output_id(change, u), "timeline:" + u["timeline_id"])
        ),
        None,
    )
    if selected:
        if selected.get("document_ref"):
            from app.modules.engineering.documents import compile_sequence

            compile_sequence(db, args.work_id, selected["document_ref"])
        return {
            "change_id": str(change.id),
            "output_id": review.timeline_output_id(change, selected),
        }
    roots = change.snapshot.get("native_roots", {})
    output = args.output_id or (next(iter(roots)) if len(roots) == 1 else None)
    if output not in roots:
        raise CapabilityUnsupported(msg('harness.selectTheProjectOutputForPreview'))
    plan, output_type = executors.compile_plan(db, args.work_id, roots[output])
    return {
        "change_id": str(change.id),
        "output_id": output,
        "output_type": output_type,
        "executor": plan.get("executor"),
    }


def _preflight(db, ctx, context, name, parsed):
    if name in _PREFLIGHTS:
        return _PREFLIGHTS[name](db, ctx, context, parsed)
    if name == "media.inspect":
        from app.modules.harness.media_context import describe_media

        if parsed.metadata_only and (parsed.frame_times_ms or parsed.include_audio):
            raise CapabilityUnsupported(
                msg("harness.onlyMetadataChecksCannotIncludeFrameExtractionOrTrialListening")
            )
        return {"reference": describe_media(db, ctx, parsed.reference)["reference"]}
    if name in {"media.job_observe", "job.read"}:
        from app.modules.generation.service import get_job

        get_job(db, ctx.project.id, getattr(parsed, "job_id", None) or parsed.id)
    if name == "engineering.preview":
        return _preview(db, ctx, context, parsed)
    if name == "engineering.compose":
        from app.modules.harness import editing_tools

        check = getattr(editing_tools, "preflight", None)
        if check:
            return check(db, ctx, context, parsed)
        return _compose(db, ctx, parsed)
    return {}


def _compose(db, ctx, args):
    """Resolve recipe media without allocating a timeline, link, or candidate."""
    from app.modules.engineering import service as engineering
    from app.modules.harness.media_context import describe_media

    base = engineering.snapshot_at(db, args.work_id, args.base_revision)
    if args.document_id:
        root = base.get("native_roots", {}).get(str(args.document_id))
        if (root["revision"] if root else 0) != args.document_revision:
            raise Conflict(msg('harness.theTargetDocumentOfTheRecipeDoesNotMatch'))
    recipe = args.recipe
    if recipe.mode == "sequence":
        require(ctx.role, "timeline.edit")
        if recipe.timeline_id:
            from app.models.timeline import Timeline
            from app.modules.conversation.works import timeline_ids

            if recipe.timeline_id not in timeline_ids(db, args.work_id):
                raise Forbidden(msg('harness.thePlannedTargetEditingDoesNotBelongToRelated'))
            row = db.get(Timeline, recipe.timeline_id)
            if not row or row.revision != recipe.timeline_revision:
                raise Conflict(msg('harness.thePlannedEditingBaselineHasChanged'))
    refs = []

    def source(item, allowed, *, start=0, duration=None):
        info = describe_media(db, ctx, item.model_dump(mode="json"))
        if info["media_type"] not in allowed:
            raise CapabilityUnsupported(msg('harness.theMaterialTypeInTheRecipeIsNotSuitableFor'))
        if info["media_type"] == "image":
            if start:
                raise CapabilityUnsupported(msg('harness.theSourcePointOfTheStaticImageMustBe'))
        elif duration is not None:
            length = info["metadata"].get("duration_ms")
            if length is None or start + duration > length:
                raise CapabilityUnsupported(
                    msg("harness.theRecipeLacksValidSourceDurationOrExceedsTheFixed")
                )
        refs.append(info["reference"])

    if recipe.mode == "image":
        for layer in recipe.layers:
            source(layer.source, {"image"})
            if layer.mask:
                source(layer.mask, {"image"})
    elif recipe.mode == "audio":
        for track in recipe.tracks:
            for clip in track.clips:
                source(
                    clip.source, {"audio"}, start=clip.source_start_ms, duration=clip.duration_ms
                )
    else:
        for clip in [*recipe.clips, *recipe.overlays]:
            source(
                clip.source,
                {"image", "video"},
                start=clip.source_start_ms,
                duration=clip.duration_ms,
            )
        for clip in recipe.audio:
            source(clip.source, {"audio"}, start=clip.source_start_ms, duration=clip.duration_ms)
    return {
        "references": refs,
        "base_revision": args.base_revision,
        "deep_recipe_preflight": "execution_time",
        "note": "固定素材、类型、区间和目标基线已检查；完整配方与执行器兼容性在候选执行前再次校验",
    }


def initial_output(goal):
    """Legacy standalone automation only. Conversation goals are interpreted in context."""
    if goal is None:
        return {}

    import re

    from app.modules.harness.media_quote import enquiry, instruction

    if enquiry(goal):
        return {}
    goal = instruction(goal).lower()
    if re.search(
        r"(?:不要|不需要|不用|先别|暂不|禁止|别)(?:真的|实际|直接|帮我|给我|去|再|先)*"
        r"(?:生[成图]|出图|画|渲染|制作|提交|执行|做(?:成|图|视频))|"
        r"\b(?:do not|don't|never)\s+(?:actually\s+)?(?:generate|draw|make|create|render|submit)\b",
        goal,
    ):
        return {}
    for clause in re.split(r"[，,。！？\n;；]|(?<=[.!?])\s+", goal):
        if re.search(
            r"如何|怎么|怎样|为什么|为何|多久|多长时间|多长的时间|多慢|"
            r"不要|不用|不需要|先别|能否|能不能|能[做画生].{0,50}吗|是否|"
            r"支持.{0,12}(?:吗|么)|可以.{0,30}吗|假如|如果|能做什么|"
            r"(?:生成|画|制作|导出)(?:了|过|失败)|(?:生图|出图|视频)(?:好慢|太慢|失败|报错)|"
            r"\b(?:how (?:do|to|can|would|long)|why|can (?:i|you)|is it possible|if i|"
            r"do not|don't|already|failed to)\b",
            clause,
        ):
            continue
        action = (
            r"(?:交付|制作|做出|做成|做(?=[一两二三四五六七八九十\d个张段条])|生成|"
            r"(?:给我|来|生|出)(?=[一两二三四五六七八九十\d]?[张幅段条])|"
            r"导出|渲染|输出|合成|转成|变成|改成|画成|绘制|画(?=[一两二三四五六七八九十\d张幅个])|"
            r"\b(?:create|make|generate|draw|deliver|produce|render|export|turn\b.{0,40}?\binto)\b)"
        )
        medium = (
            r"(?:mp4|视频|短片|成片|影片|video|movie|png|jpe?g|图片|图像|海报|"
            r"插画|立绘|肖像|封面图|壁纸|幅画|张图(?!表|纸|标|谱|解|例|层|片集)|"
            r"张.{1,40}?的图(?=吧|呀|啊|试试|看看|[.!?]|$)|"
            r"\b(?:image|poster|picture|portrait|illustration)s?\b|音频|配乐|mp3|wav|audio)"
        )
        match = re.search(action + r"[^，,。！？;；]{0,60}?" + "(" + medium + ")", clause)
        if not match:
            # A conversational follow-up can omit the noun entirely. Avoid
            # turning mentions of a tool, a workflow, or a tutorial into orders.
            match = re.search(
                r"(?:^|帮我|给我|直接|就|再|请|那你|给[她他它]|按.{1,24})(?:来|生|出|画|做)"
                r"(?:一|两|[二三四五六七八九十\d])?(张图(?!表|纸|标|谱|解)|图(?!生|表|标|纸|谱|解)|"
                r"张(?:吧|就好|试试|看看|$)|段视频|个视频|条视频|视频)"
                r"(?!功能|工具|模型|流程|接口|能力|的(?:方法|步骤|技巧))",
                clause,
            )
            if not match:
                continue
        if re.search(
            r"脚本|提示词|方案|教程|思路|分镜表|文案|关键词|示例|说明|prompt|tutorial|"
            r"\b(?:scripts?|storyboards?|plans?)\b",
            clause,
        ):
            continue
        kind = match.group(1)
        medium = "image"
        if kind.endswith("视频") or kind in {"mp4", "短片", "成片", "影片", "video", "movie"}:
            medium = "video"
        elif kind in {"音频", "配乐", "mp3", "wav", "audio"}:
            medium = "audio"
        requirements = {"media_type": medium}
        if medium in {"video", "audio"}:
            requirements["has_" + medium] = True
        return {"expected_output": "artifact", "output_requirements": requirements}
    return {}


def _reserved(db, run):
    from app.modules.harness.media_tools import reservation_costs

    total = Decimal(0)
    ledger = run.context.get("budget_reservations", {})
    costs = reservation_costs(db, run, ledger)
    for reservation in ledger.values():
        if reservation["job_id"] not in costs:
            raise Conflict(msg('harness.runningBudgetRecordsCannotBeVerifiedPleaseCheckThe'))
        cost = costs[reservation["job_id"]]
        total += Decimal(str(cost if cost is not None else reservation["estimated_points"]))
    return total


def proposal_estimate(
    db, ctx, run, plan, parent=None, *, compiled_quotes=None, collect=None
):
    """Read-only estimate of explicit generation steps, without granting any effects.

    The proposal can be waiting for days. Approval always runs fresh full preflight,
    and dispatch checks individual prices and the shared budget once more.
    """
    from app.modules.harness.media_tools import estimate_batch

    steps = [task for task in plan.tasks if task.tool == "media.generate"]
    if not steps:
        return None
    if (
        run.project_id != ctx.project.id or run.created_by != ctx.user.id
        or (parent and parent.run_id != run.id)
    ):
        raise NotFound(msg("harness.productionPlanDoesNotBelongToTheCurrentUser"))
    outline = (getattr(parent, "state", None) or {}).get("outline") or {}
    try:
        requests = []
        for task in steps:
            context = tool_context(run, task_grants(run, task, parent), task=parent)
            _, args = registry.parse(task.tool, task.arguments)
            requests.append((context, args))
        quotes = (
            [compiled_quotes[t.key] for t in steps] if compiled_quotes
            else estimate_batch(
                db, ctx, requests, pin=collect is not None,
                outline=outline or None,
            )
        )
        reserved = _reserved(db, run)
    except (AppError, ValidationError) as exc:
        # Only return our own actionable checks, never raw provider responses.
        if getattr(getattr(exc, "message", None), "key", None) in {
            "harness.storyChanged", "harness.storyPrompt", "harness.frameMismatch",
            "harness.unboundCast",
        }:
            raise
        # A missing model or stale reference must not imply a zero-cost plan.
        # Keep the proposal editable, without exposing provider error details.
        return {"status": "unavailable", "count": len(steps)}
    if collect is not None and not compiled_quotes:
        collect.update((step.key, quote) for step, quote in zip(steps, quotes, strict=True))
    costs = [Decimal(str(q["estimated_points"])) for q in quotes]
    total = sum(costs, Decimal(0))
    window = outline.get("window")
    return {
        "status": "estimated",
        **({"window": window} if window else {}),
        "count": len(steps),
        "points": format(total, "f"),
        "existing_points": format(reserved, "f"),
        "minimum_budget": max(1, int((total + reserved).to_integral_value(rounding=ROUND_CEILING))),
        "items": [
            {
                "key": task.key, "points": format(amount, "f"),
                **({"media_inputs": quote["media_inputs"]} if "media_inputs" in quote else {}),
                **({"continuity": quote["continuity"]} if quote.get("continuity") else {}),
                **({
                    field: compiled_quotes[task.key][field] for field in KINDS.values()
                    if field in compiled_quotes[task.key]
                } if compiled_quotes else {}),
            }
            for task, amount, quote in zip(steps, costs, quotes, strict=True)
        ],
    }


def validate_plan(db, ctx, run, plan, parent=None):
    """Return contracts by task key; mutate neither the run nor domain objects."""
    return validate_tasks(db, ctx, run, [(task, parent) for task in plan.tasks])


def _prepare_task(ctx, run, task, parent):
    grants = task_grants(run, task, parent)
    context = tool_context(run, grants, task=parent)
    names = list(dict.fromkeys([*task.tools, *([task.tool] if task.tool else [])]))
    available = {name: _capability(ctx, context, run, name) for name in names}
    parsed = None
    if task.kind == "tool":
        _, parsed = registry.parse(task.tool, task.arguments)
        if available[task.tool].requires_review and task.expected_output != "reply":
            edit_candidate = task.expected_output == "candidate" and task.tool != "sandbox.run"
            if not edit_candidate and not (
                task.tool == "sandbox.run"
                and parsed.output == "image"
                and task.expected_output == "artifact"
                and task.output_requirements.get("media_type", "image") == "image"
            ):
                raise CapabilityUnsupported(msg("harness.reviewIsNotAnArtifact"))
        _scoped_arguments(ctx, context, available[task.tool], parsed)
        if task.tool == "media.generate":
            from app.modules.harness import video_timing

            video_timing.acceptance(
                parsed.request_type, parsed.provider_params, task.output_requirements
            )
    return grants, context, available, parsed


def validate_tasks(db, ctx, run, requests, *, compiled_quotes=None):
    """One authorization and source snapshot for all nodes in this transaction."""
    from app.modules.assist.targets import verify_targets
    from app.modules.engineering.service import work
    from app.modules.harness.media_tools import estimate_batch

    ctx = revalidate_context(db, ctx)
    if run.project_id != ctx.project.id or run.created_by != ctx.user.id:
        raise NotFound(msg('harness.productionPlanDoesNotBelongToTheCurrentUser'))
    if any(parent is not None and parent.run_id != run.id for _, parent in requests):
        raise NotFound(msg("harness.theParentTaskIsNotPartOfTheCurrent"))
    prepared, targets, work_ids, quotes = {}, [], set(), {}
    sources, keys = {}, {}
    for task, parent in requests:
        if task.key in prepared:
            raise Conflict(msg("harness.theSelectedStepDoesNotBelongToThisTask"))
        prepared[task.key] = _prepare_task(ctx, run, task, parent)
        _, context, available, parsed = prepared[task.key]
        refs = list(task.references or run.context.get("references", []))
        if task.kind == "tool":
            scope = available[task.tool].policy.scope
            if scope == "target":
                targets.append(parsed)
            if scope == "work":
                work_ids.add(parsed.work_id)
            if task.tool in {"media.generate", "media.estimate"}:
                if task.key not in (compiled_quotes or {}) and task.tool not in _PREFLIGHTS:
                    quotes[task.key] = context, parsed
                if not task.references and run.conversation_id:
                    # Prior chat pictures are candidates, not dependencies of
                    # every child job. Retain pins for actual inputs and all
                    # required sources so a changed original still fails closed.
                    inputs = {(ref.source_type, str(ref.source_id)) for ref in parsed.references}
                    refs = [
                        ref for ref in refs if ref.get("required") or ref["kind"] == "document"
                        or (ref["kind"], str(ref["id"])) in inputs
                    ]
                refs.extend(
                    {
                        "kind": ref.source_type, "id": str(ref.source_id),
                        "purpose": ref.role, "required": True,
                    }
                    for ref in parsed.references
                )
        keys[task.key] = []
        # Equal source IDs may have different purpose, role or version pins.
        for ref in refs:
            key = _digest(ref.model_dump(mode="json") if hasattr(ref, "model_dump") else ref)
            sources[key] = ref
            keys[task.key].append(key)
    verify_targets(db, ctx.project.id, targets)
    for work_id in work_ids:
        work(db, ctx, work_id)
    current = resolve_references(db, ctx, list(sources.values())) if sources else []
    pinned = dict(zip(sources, current, strict=True))
    costs = estimate_batch(db, ctx, list(quotes.values())) if quotes else []
    estimates = {**(compiled_quotes or {}), **dict(zip(quotes, costs, strict=True))}
    contracts, estimated_total = {}, Decimal(0)
    for task, _ in requests:
        grants, context, available, parsed = prepared[task.key]
        references = [copy.deepcopy(pinned[k]["reference"]) for k in keys[task.key]]
        arguments, details = None, {}
        if task.kind == "tool":
            arguments = parsed.model_dump(mode="json")
            if task.key in estimates:
                details = estimates[task.key]
            else:
                details = _preflight(db, ctx, context, task.tool, parsed)
            if available[task.tool].policy.charges_on_invoke:
                if "estimated_points" not in details:
                    raise CapabilityUnsupported(
                        msg("harness.theBillingToolLacksAReadOnlyEstimationPreview")
                    )
                amount = Decimal(str(details["estimated_points"]))
                if not amount.is_finite() or amount < 0:
                    raise CapabilityUnsupported(
                        msg("harness.theEstimatedCostReturnedByTheToolIsInvalid")
                    )
                estimated_total += amount
            if task.tool == "media.inspect":
                references.append(details["reference"])
            if task.tool == "engineering.compose":
                references.extend(details.get("references", []))
        frozen = {
            "grants": grants,
            "contract_version": CONTRACT_VERSION,
            "tool_versions": {name: cap.version for name, cap in available.items()},
            "tool_contracts": {name: snapshot(cap) for name, cap in available.items()},
            "references": list({_digest(ref): ref for ref in references}.values()),
            "arguments": arguments,
            "preflight": details,
        }
        frozen["fingerprint"] = _digest(frozen)
        contracts[task.key] = frozen
    if estimated_total and _reserved(db, run) + estimated_total > Decimal(
        str(run.policy.get("budget_points", 0))
    ):
        raise QuotaExceeded(msg('harness.theTotalPlannedEstimateAndExistingTaskReservationFees'))
    return contracts
