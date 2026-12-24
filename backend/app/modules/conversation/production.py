"""Translate durable production runs into the existing conversation contract.

The conversation owns its history. A run can have several guidance turns, but
only its newest assistant message is a live progress projection. Earlier turns
stay as snapshots rather than being rewritten when a production is replanned.
"""

import copy
import math
import uuid
from collections import Counter, defaultdict

from sqlalchemy import func, literal_column, select

from app.core.config import settings
from app.core.errors import Conflict, NotFound
from app.core.localization import command_intent, command_question, display, label_ref, msg
from app.models.conversation import Conversation, ConversationMessage
from app.models.harness import ProductionAttempt, ProductionEvent, ProductionRun, ProductionTask
from app.modules.conversation import production_view
from app.modules.conversation.reply_copy import assemble, media_reply
from app.modules.harness import schemas, service
from app.modules.harness.error_copy import error_metadata, error_reference
from app.modules.tools.contracts import ToolContext

KIND = "production"
STATES = {
    "queued": "queued",
    "running": "running",
    "needs_plan_approval": "needs_review",
    "needs_attention": "needs_review",
    "paused": "paused",
    "succeeded": "completed",
    "failed": "failed",
    "canceled": "cancelled",
}


def _owned_run(db, ctx, conversation_id, run_id, *, lock=False):
    run = service.get_run(db, ctx, run_id, lock)
    if run.conversation_id != conversation_id or run.created_by != ctx.user.id:
        raise NotFound(msg('conversation.theProductionTaskIsNotPartOfThisConversation'))
    return run


def _history_references(db, ctx, history):
    """Promote application-owned output IDs to references, never visual evidence."""
    from app.modules.harness.context import resolve_references

    references, omitted, seen, candidates = [], [], set(), []
    for message in reversed(history.get("messages", [])):
        items = [
            *message.get("media_outputs", []),
            *message.get("draft_sources", []),
            *message.get("attachments", []),
            *message.get("references", []),
        ]
        for output in reversed(items):
            raw_id = output.get("id")
            kind = output.get("source_type", "generation")
            if not raw_id or (kind, raw_id) in seen:
                continue
            seen.add((kind, raw_id))
            ref = {
                "kind": kind,
                "id": str(raw_id),
                "purpose": "先前对话中的成果；需要查看内容时先检查素材",
            }
            if output.get("blob_hash"):
                ref["expected_blob_hash"] = output["blob_hash"]
            candidates.append(ref)
    # Optional historic inputs can be gone. Fill their places with older
    # accessible results, without fetching every input in a long conversation.
    for index in range(0, len(candidates), 12):
        batch = candidates[index : index + 12]
        if len(references) >= 12:
            omitted.extend({"id": ref["id"], "reason": "history_reference_window"} for ref in batch)
            continue
        results = resolve_references(db, ctx, batch, skip_unavailable=True)
        for ref, item in zip(batch, results, strict=True):
            if len(references) >= 12:
                omitted.append({"id": ref["id"], "reason": "history_reference_window"})
            elif item is None:
                omitted.append({"id": ref["id"], "reason": "historical_media_unavailable"})
            else:
                references.append(item["reference"])
    return references, omitted


def _direct_plan(db, ctx, conversation, data):
    from app.modules.harness import video_timing
    from app.modules.harness.media_tools import GenerateArgs, estimate
    from app.modules.skill.service import selected_versions

    args = GenerateArgs(
        **data.media.model_dump(),
        prompt=data.content,
        work_id=conversation.work_id,
        skills=data.skills,
        count=1,
    )
    quote = estimate(
        db,
        ctx,
        ToolContext(
            work_id=conversation.work_id,
            skill_snapshot=selected_versions(db, ctx.project.id, data.skills, actor_id=ctx.user.id),
        ),
        args,
    )
    budget = max(1, math.ceil(quote["estimated_points"]))
    if budget > 1000000:
        raise Conflict(
            msg("conversation.thisGenerationExceedsTheSingleProductionBudgetLimitPlease")
        )
    kind_keys = {
        "image": "conversation.kindImage",
        "video": "conversation.kindVideo",
        "audio": "conversation.kindAudio",
    }
    label = label_ref(kind_keys.get(data.media.request_type, "conversation.kindMedia"))
    plan = schemas.Plan(
        summary=display("conversation.generateCandidates", kind=label),
        tasks=[
            schemas.TaskSpec(
                key="generate",
                goal=data.content,
                kind="tool",
                tool="media.generate",
                arguments=args.model_dump(mode="json"),
                expected_output="artifact",
                output_requirements=(
                    video_timing.bounds(data.content) if args.request_type == "video" else {}
                ),
            )
        ],
    )
    policy = schemas.Policy(effects=["read", "generate"], budget_points=budget, max_parallel=1)
    return plan, policy, quote


def _archive_projection(db, run):
    """Finish the old guidance bubble before attaching a new live projection."""
    publish(db, run)
    for message in db.scalars(
        select(ConversationMessage).where(
            ConversationMessage.conversation_id == run.conversation_id,
            ConversationMessage.execution_kind == KIND,
            ConversationMessage.execution_id == run.id,
            ConversationMessage.role == "assistant",
            ConversationMessage.context["production"]["is_current"].astext.is_distinct_from(
                "false"
            ),
        )
    ):
        if message.context.get("production", {}).get("is_current") is False:
            continue
        if message.status in {"queued", "running", "needs_review", "paused"}:
            message.status = "completed"
            if not message.content:
                message.content = "已收到新的指导，制作进度将在后续消息中继续。"
        # A follow-up bubble contains the live controls. Strip only the obsolete
        # invitation, preserving both the original proposal and the actual decision.
        spans = list(message.context.get("system_copy", []))
        while spans and spans[-1]["key"] in {
            "conversation.reviewActions", "conversation.reviewDecision",
            "conversation.confirmPlan", "conversation.requestBudget",
            "conversation.budget", "conversation.noBudget",
        }:
            span = spans.pop()
            message.content = message.content[:span["start"]].rstrip()
        message.context = {
            **message.context,
            "system_copy": spans,
            # A frozen history bubble must not retain a live loading state.
            # Results and the original request remain available in its snapshot.
            "media_progress": None,
            "production": {
                **message.context.get("production", {}), "is_current": False, "reviews": [],
                "candidates": [],
            },
        }


def _frozen_skills(run):
    return [
        {k: skill[k] for k in ("id", "revision", "name") if k in skill}
        for skill in run.context.get("skills", [])
    ]


def _check_continuation(run, data, *, exact=False):
    """Do not silently drop a model change or expand the active task's grant."""
    from app.modules.conversation.schemas import AgentOptions

    original = AgentOptions(
        allow_web=bool(run.context.get("allow_web")),
        profile=run.context.get("profile", "standard"),
        use_memory=bool(run.context.get("use_memory")),
        use_history=bool(run.context.get("use_history", True)),
        auto_memory=bool(run.context.get("auto_memory")),
        allow_sandbox=bool(run.context.get("allow_sandbox")),
    )
    if data.agent_options and original != data.agent_options:
        raise Conflict(msg("conversation.optionsChanged"))
    if (
        ((exact or data.model_provider) and data.model_provider != run.model_provider)
        or (
            (exact or data.scope)
            and [s.model_dump(mode="json") for s in data.scope] != run.context.get("scope", [])
        )
        or (
            (exact or data.skills)
            and [(str(s.id), s.revision) for s in data.skills]
            != [(str(s["id"]), s["revision"]) for s in _frozen_skills(run)]
        )
    ):
        raise Conflict(msg("conversation.settingsChanged"))
    return original


def _starts_new_turn(db, run, message, data):
    """Resolve late composer input under the run and conversation locks.

    A completed run remains immutable for a normal reply. Explicit guidance
    still has its own flow. A command or stale decision must never turn into
    another generation request or approve an unseen review.
    """
    reply = data.production
    if reply.action not in {"respond", "interact"}:
        return False
    conflict = msg("conversation.productionProgressHasBeenUpdatedPleaseCheckTheLatest")
    if run.revision != reply.expected_revision or run.status == "canceled":
        raise Conflict(conflict)
    intent = command_intent(data.content)
    if (
        reply.expected_event_sequence is not None
        and reply.expected_event_sequence != run.event_sequence
        and (intent or run.status in {"needs_attention", "needs_plan_approval"})
    ):
        raise Conflict(conflict)
    if run.status != "succeeded":
        return False
    if (
        not reply.start_if_completed or intent or reply.task_ids or reply.guidance_id
        or reply.budget_points is not None or not data.agent_options
        or (run.engine == "mock") != (data.mode == "test")
    ):
        raise Conflict(conflict)
    previous = db.scalar(
        select(ConversationMessage.execution_id)
        .where(
            ConversationMessage.conversation_id == run.conversation_id,
            ConversationMessage.role == "assistant",
            ConversationMessage.ordinal < message.ordinal,
            ConversationMessage.context["progress_for"].astext.is_(None),
            ConversationMessage.context["production"]["side_for"].astext.is_(None),
        )
        .order_by(ConversationMessage.ordinal.desc())
        .limit(1)
    )
    if previous != run.id:
        raise Conflict(conflict)
    return True


def start(db, ctx, conversation, message, data, history):
    """Attach a new execution or a control turn; never dispatch external I/O here."""
    if (
        conversation.project_id != ctx.project.id
        or conversation.created_by != ctx.user.id
        or conversation.archived_at
    ):
        raise NotFound(msg('conversation.theDialogueDoesNotExistOrHasBeenArchived'))
    db.flush()
    key = uuid.uuid5(conversation.id, str(data.request_key))
    request = data.model_dump(mode="json")
    from app.modules.conversation.schemas import AgentOptions

    options = getattr(data, "agent_options", None) or AgentOptions()
    guidance = getattr(data, "production", None)
    from app.modules.conversation import during_run

    side = {}
    received_guidance = None
    omitted = []
    # Conversation sends hold the conversation lock. Resolve a pending production
    # before creating a new run, so ordinary feedback does not fork the work.
    continuation = prior = prior_event = None
    target = None
    if guidance:
        target = _owned_run(db, ctx, conversation.id, guidance.run_id, lock=True)
        if during_run.progress_requested(data):
            return during_run.receipt(db, target, message, data)
        if guidance.action == "revoke_automation":
            from app.modules.harness import autonomy

            return autonomy.revoke(db, ctx, target, message, data, key)
        asking = guidance.action in {"interact", "respond"} and command_question(data.content)
        if asking:
            # Never forward a question to the approval, reply or impact paths.
            guidance = guidance.model_copy(update={"action": "ask"})
        elif guidance.action == "interact" and command_intent(data.content) in {
            "pause", "resume", "cancel", "confirm", "reject",
        }:
            guidance = guidance.model_copy(update={"action": "respond"})
        fresh = not asking and _starts_new_turn(db, target, message, data)
        original = _check_continuation(target, data, exact=fresh)
        if not fresh and guidance.action in during_run.SIDE_ACTIONS:
            side = during_run.prepare_side(
                db, target, data.model_copy(update={"production": guidance})
            )
            # No implicit switch to a different model or memory policy for a
            # side question. The submitted request stays intact for replays.
            options = original.model_copy(update={"auto_memory": False, "allow_sandbox": False})
            guidance = None
        if fresh:
            # Preserve the submitted request exactly for idempotent retries.
            # Normal creation binds the selected settings and a fresh budget.
            guidance = None
    if not guidance:
        prior = db.scalar(
            select(ProductionRun).where(
                ProductionRun.project_id == ctx.project.id,
                ProductionRun.created_by == ctx.user.id,
                ProductionRun.request_key == key,
            )
        )
    if not prior and not guidance and not data.media and not side:
        scope = (
            ProductionRun.conversation_id == conversation.id,
            ProductionRun.created_by == ctx.user.id,
            ProductionRun.project_id == ctx.project.id,
            ProductionRun.context["side_for"].astext.is_(None),
        )
        prior_event = db.scalar(
            select(ProductionRun.id)
            .join(ProductionEvent)
            .where(
                *scope,
                ProductionEvent.request_key == key,
                ProductionEvent.kind == "user.guidance_received",
            )
        )
        if prior_event:
            continuation = _owned_run(db, ctx, conversation.id, prior_event, lock=True)
        else:
            active_state = ProductionRun.status.in_(service.ACTIVE)
            active = list(db.scalars(select(ProductionRun.id).where(*scope, active_state)))
            if len(active) > 1:
                raise Conflict(
                    msg(
                        "conversation.thisDialogueInvolvesMultipleOngoingProductionsPleaseChooseThe"
                    ),
                    {"run_ids": [str(ident) for ident in active]},
                )
            if active and target is not None:
                raise Conflict(
                    msg("conversation.productionProgressHasBeenUpdatedPleaseCheckTheLatest")
                )
            if active:
                # Fence worker changes before archiving the live turn or merging
                # attachments. A run that finished while waiting is no longer active.
                continuation = db.scalar(
                    select(ProductionRun)
                    .where(*scope, active_state, ProductionRun.id == active[0])
                    .with_for_update()
                    .execution_options(populate_existing=True)
                )
    if continuation and not prior_event and command_question(data.content):
        # An older client can omit the control envelope. Protect the same
        # question here, before archiving the main reply or merging its inputs.
        target = continuation
        original = _check_continuation(target, data)
        side = during_run.prepare_side(db, target, data)
        options = original.model_copy(update={"auto_memory": False, "allow_sandbox": False})
        continuation = None
    if continuation:
        if during_run.progress_requested(data):
            return during_run.receipt(db, continuation, message, data)
        from app.modules.conversation.inputs import merge_run_inputs
        from app.modules.harness import guidance as inbox

        run = continuation
        _check_continuation(run, data)
        _archive_projection(db, run)
        # The impact task freezes its sources when created. Persist this turn's
        # files first; adding them after receive would leave that task blind.
        merge_run_inputs(db, ctx, run, history)
        db.flush()
        received_guidance = inbox.receive_locked(db, ctx, run, key, data.content)[
            "guidance_id"
        ]
        run.context = {
            **run.context,
            "history": copy.deepcopy(history.get("messages", [])),
            "history_truncated": bool(history.get("history_truncated")),
        }
    elif guidance:
        from app.modules.conversation.inputs import merge_run_inputs

        run = target
        _archive_projection(db, run)
        # A review is bound to the files that were present at proposal time.
        # An empty approval message must not erase them before validation, and
        # its own new inputs may not retroactively authorize the proposal.
        reviewing = guidance.action in {
            "approve_tool", "reject_tool", "revise_cut", "restore_image", "approve_plan"
        }
        if not reviewing:
            merge_run_inputs(db, ctx, run, history)
        db.flush()
        if guidance.action == "append":
            if (guidance.expected_revision != run.revision or data.project_files or data.attachments
                    or data.references or data.cut_selection):
                raise Conflict(msg("during.mainOnly"))
            during_run.append(db, ctx, run, key, data.content)
        elif guidance.action == "respond":
            from app.modules.conversation.production_reply import respond_locked

            received_guidance = respond_locked(
                db, ctx, run, key, data.content, guidance.expected_revision
            )
        elif guidance.action in {"guidance", "confirm_guidance"}:
            from app.modules.harness import guidance as inbox

            if guidance.action == "guidance":
                if run.revision != guidance.expected_revision:
                    raise Conflict(
                        msg("conversation.productionStatusHasChangedPleaseRefreshThePageAnd")
                    )
                received_guidance = inbox.receive_locked(
                    db,
                    ctx,
                    run,
                    key,
                    data.content,
                    {"task_ids": [str(v) for v in guidance.task_ids]},
                )["guidance_id"]
            else:
                if not guidance.guidance_id:
                    raise Conflict(msg('conversation.selectTheGuidanceNeedsToBeConfirmed'))
                inbox.confirm_locked(
                    db, ctx, run, guidance.guidance_id, key, guidance.expected_revision
                )
                received_guidance = str(guidance.guidance_id)
        else:
            service.control_locked(
                db,
                ctx,
                run,
                schemas.Control(
                    request_key=key,
                    expected_revision=guidance.expected_revision,
                    action=guidance.action,
                    task_ids=guidance.task_ids,
                    message=data.content,
                    budget_points=getattr(guidance, "budget_points", None),
                    assembly=getattr(guidance, "assembly", None),
                    accept_input_change=getattr(guidance, "accept_input_change", False),
                    restore_role=getattr(guidance, "restore_role", None),
                    cut=getattr(guidance, "cut", None),
                    review_id=getattr(guidance, "review_id", None),
                    limits=getattr(guidance, "limits", {}),
                ),
            )
        if reviewing:
            merge_run_inputs(db, ctx, run, history)
        # The actual decision is preserved by harness.control; the conversation
        # history remains quoted supporting context, never an implicit override.
        run.context = {
            **run.context,
            "history": copy.deepcopy(history.get("messages", [])),
            "history_truncated": bool(history.get("history_truncated")),
        }
    else:
        if prior:
            if (
                prior.conversation_id != conversation.id
                or prior.context.get("conversation_request") != request
            ):
                raise Conflict(
                    msg("conversation.theSameMessageIdentifierCannotBeUsedForDifferentCreative")
                )
            run = prior
        else:
            references, omitted = _history_references(db, ctx, history)
            from app.modules.conversation.inputs import context_references

            current = context_references(history.get("current_attachments", []))
            seen = {(r["kind"], str(r["id"])) for r in current}
            references = [
                *current,
                *[r for r in references if (r["kind"], str(r["id"])) not in seen][
                    : 12 - len(current)
                ],
            ]
            if options.allow_sandbox:
                from app.adapters.e2b_runner import configured

                if data.media or not configured():
                    raise Conflict(msg("sandbox.unavailable"))
            plan, quote = None, None
            policy = schemas.Policy(
                max_parallel=settings.production_chat_parallel,
                **({} if data.media else {"max_actions": 96, "max_total_actions": 600}),
            )
            if options.profile in {"auto", "extended"} and not data.media:
                # More graph/time headroom, never a larger model or paid generation grant.
                policy = schemas.Policy(
                    max_parallel=settings.production_chat_parallel,
                    max_tasks=192, max_actions=192, max_total_actions=1800,
                    max_active_seconds=7 * 86400, max_model_service_retries=6,
                )
            from app.modules.harness.generation_context import needed as needs_generation_context

            contextual_media = bool(
                data.media
                and data.mode != "test"
                and needs_generation_context(
                    history, data.content, db=db, ctx=ctx, work_id=conversation.work_id,
                    use_memory=options.use_memory and data.media.request_type in {"image", "video"},
                )
            )
            if data.media:
                plan, policy, quote = _direct_plan(db, ctx, conversation, data)
                explicit = [
                    {
                        "kind": ref.source_type,
                        "id": str(ref.source_id),
                        "purpose": ref.role,
                        "required": True,
                    }
                    for ref in data.media.references
                ]
                explicit_keys = {(ref["kind"], ref["id"]) for ref in explicit}
                references = [
                    *explicit,
                    *(
                        [
                            ref
                            for ref in references
                            if (ref["kind"], ref["id"]) not in explicit_keys
                        ][: 12 - len(explicit)]
                        if contextual_media
                        else []
                    ),
                ]
            if side:
                policy = schemas.Policy(
                    max_tasks=1, max_parallel=1, max_actions=24, max_total_actions=24,
                    effects=["read"], max_active_seconds=600,
                )
            run = service.create_run(
                db,
                ctx,
                schemas.Create(
                    goal=data.content,
                    request_key=key,
                    work_id=conversation.work_id,
                    conversation_id=conversation.id,
                    engine=target.engine if side else (
                        "mock" if data.mode == "test" else "cloud_llm"
                    ),
                    model_provider=target.model_provider if side else (
                        None if data.mode == "test" else data.model_provider
                    ),
                    scope=data.scope,
                    skills=[s.id for s in data.skills],
                    skill_versions=data.skills,
                    references=references,
                    policy=policy,
                    plan=plan,
                ),
            )
            run.context = {
                **run.context,
                "conversation_request": request,
                **side,
                **({"automation": data.automation.model_dump()}
                   if data.automation and not (data.media or data.production or side) else {}),
                "task_generation_grants": True,
                "approved_media_count": 0,
                "use_memory": options.use_memory,
                "use_history": options.use_history,
                "auto_memory": options.auto_memory and options.use_memory and not side,
                "profile": options.profile if not data.media else "standard",
                "allow_web": bool(
                    not data.media and (
                        data.search_focus or (options.allow_web and not data.cloud_documents)
                    )
                ),
                **{key: history[key] for key in ("cloud_documents", "web_references")
                   if history.get(key)},
                **({"search_focus": data.search_focus} if data.search_focus and not side else {}),
                "allow_sandbox": bool(options.allow_sandbox and not data.media and not side),
                "history": copy.deepcopy(history.get("messages", [])),
                "history_truncated": bool(history.get("history_truncated")),
                "history_reference_omissions": omitted,
                "current_attachments": copy.deepcopy(history.get("current_attachments", [])),
                "direct_request": bool(data.media),
                "generation_context_version": 1 if contextual_media else None,
            }
            from app.modules.harness import research

            if not (side or data.media or data.production):
                from app.modules.cloud_drive.grants import assistant_clients

                clients, documents_only = assistant_clients(db, ctx.user.id)
                if clients:
                    run.context = {
                        **run.context,
                        "drive_access": clients,
                        "drive_documents_only": documents_only,
                    }
            if not side and (not data.media or contextual_media):
                from app.modules.harness.chat_inputs import remember

                remember(run)
            if not (data.media or data.skills or side):
                from app.modules.creative.queries import skill_versions

                options_by_version = skill_versions(db, ctx.user.id)
                if options_by_version:
                    run.context = {**run.context, "optional_skills": [
                        {
                            **choice.document, "id": str(ident), "revision": revision,
                            "optional": True,
                        }
                        for (ident, revision), choice in options_by_version.items()
                    ]}
            if not side:
                research.begin(run, data, history)
            if data.media:
                run.context = {**run.context, "estimate": quote}
                # This transaction inserted the run and already owns it. Flush
                # the pinned request and quote before evaluating the plan.
                db.flush()
                # The explicit generate submission is the user's authorization
                # for this exact one-step plan, not for later autonomous charges.
                service.control_locked(
                    db,
                    ctx,
                    run,
                    schemas.Control(
                        request_key=uuid.uuid5(key, "explicit-generation"),
                        expected_revision=run.revision,
                        action="approve_plan",
                        message="用户在对话中明确提交了本次生成请求。",
                    ),
                )
    if history.get("dialogue"):
        run.context = {**run.context, "dialogue": history["dialogue"]}
    if files := history.get("project_files"):
        # New versions replace the same locator. Keep earlier files for a follow-up
        # approval or question without growing the model context indefinitely.
        keys = {(f["kind"], f["id"]) for f in files}
        prior_files = [
            f for f in run.context.get("project_files", []) if (f["kind"], f["id"]) not in keys
        ]
        run.context = {**run.context, "project_files": [*prior_files, *files][-12:]}
    work_context = None
    if run.work_id:
        from app.modules.conversation.works import get as get_work

        work = get_work(db, ctx.project.id, run.work_id)
        work_context = {
            "id": str(work.id),
            "title": work.title,
            "script_id": str(work.script_id) if work.script_id else None,
            "engineering_revision": work.engineering_revision,
        }
    message.execution_kind = KIND
    message.execution_id = run.id
    message.context = {
        "work": work_context,
        "mode": data.mode,
        "model_provider": data.model_provider,
        "scope": [s.model_dump(mode="json") for s in data.scope],
        "skills": [s.model_dump(mode="json") for s in data.skills],
        **({"selected_skills": _frozen_skills(run)} if data.skills else {}),
        "media": data.media.model_dump(mode="json") if data.media else None,
        # Keep the submitted command separate from live production metadata for
        # message idempotency and safe retry behavior.
        "production_request": data.production.model_dump(mode="json") if data.production else None,
        "guidance_id": received_guidance,
        "history_truncated": bool(history.get("history_truncated")),
        "history_reference_omissions": omitted,
        "production": {"run_id": str(run.id), "is_current": True},
    }
    _project(db, message, run)
    return service.out(db, run, detail=False)


def _job_ids(task):
    from app.modules.harness import checkpoint

    return checkpoint.job_sources(task.state, checkpoint.direct_result(task))


def _projection_jobs(db, run, rows):
    from app.modules.harness import checkpoint

    receipt_ids = defaultdict(dict)
    observed = defaultdict(dict)
    task_jobs = {}
    # A parent may read its children's outputs in reverse order. Use the actual
    # producing task's plan position first and fill gaps from historical reads.
    for task in rows:
        ids = _job_ids(task)
        for ident, source in ids.items():
            index = receipt_ids if source in checkpoint.JOB_PRODUCERS else observed
            index[task.run_id].setdefault(ident, None)
        for key in ("waiting_job_id", "validation_job_id"):
            try:
                ids.setdefault(uuid.UUID(str(task.state[key])), None)
            except (KeyError, ValueError, TypeError):
                pass
        task_jobs[task.id] = list(ids)
    for run_id, linked in observed.items():
        receipt_ids[run_id].update(linked)
    all_ids = {ident for ids in task_jobs.values() for ident in ids}
    if not all_ids:
        return receipt_ids, task_jobs, {}
    return receipt_ids, task_jobs, production_view.jobs(db, run, all_ids)


def _outputs(db, run, receipt_ids, owned):
    from app.modules.generation.jobs import available_targets
    from app.modules.harness.media_tools import input_counts, output_records

    jobs = [
        owned[ident]
        for ident in receipt_ids
        if ident in owned and owned[ident].status == "succeeded"
    ]
    if not jobs:
        return []
    service.execution_context(db, run)
    targets = available_targets(db, run.project_id, jobs)
    ids = [j.id for j in jobs if (j.target_type, j.target_id) in targets]
    records = output_records(db, run.project_id, ids, thumbnails=True)
    result = []
    for ident in ids:
        outputs = records.get(ident, [])
        if all(o["record_ready"] for o in outputs):
            counts = input_counts(getattr(owned[ident], "input_references", None))
            result.extend(
                {
                    "id": o["id"],
                    "type": o["kind"],
                    "blob_hash": o["blob_hash"],
                    "thumbnail_hash": o["thumbnail_hash"],
                    **o["metadata"],
                    "job_id": str(ident),
                    **({"input_counts": counts} if counts is not None else {}),
                }
                for o in outputs
            )
    return result


def _media_progress(run, rows, outputs, task_jobs, jobs):
    from app.modules.conversation.media_progress import localized_progress, project
    from app.modules.harness.media_tools import input_counts

    counts = Counter(o["job_id"] for o in outputs)
    # A coordinator can read a child's receipt again in a different order.
    # Promote the actual producer or current waiter and count that job once.
    owners = {}
    for task in rows:
        linked = {
            task.state.get("waiting_job_id"), task.state.get("validation_job_id")
        }
        for ident in task_jobs[task.id]:
            if ident not in jobs:
                continue
            rank = (
                str(ident) in linked,
                task.specification.get("tool") in {
                    "media.generate", "media.process", "media.export_timeline"
                },
                bool(task.parent_id),
            )
            if ident not in owners or rank > owners[ident][0]:
                owners[ident] = (rank, task.id)

    candidates = []
    for task in rows:
        owned = [ident for ident in task_jobs[task.id] if ident in owners]
        for ident in owned:
            if owners[ident][1] != task.id:
                continue
            job = jobs[ident]
            candidate = project(
                job.request_type, job=job, task=task, run=run,
                completed_outputs=counts[str(ident)], localize=False,
            )
            inputs = input_counts(getattr(job, "input_references", None))
            if candidate and inputs is not None:
                candidate["input_counts"] = inputs
            candidates.append(candidate)
        if not owned and task.specification.get("tool") == "media.generate":
            candidates.append(
                project(
                    task.specification.get("arguments", {}).get("request_type"),
                    task=task, run=run, localize=False,
                )
            )
    candidates = [value for value in candidates if value]
    if not candidates:
        return None
    # Surface the earliest unfinished media operation while retaining already
    # readable outputs from independent jobs in the same run.
    order = {
        "generating": 0,
        "materializing": 1,
        "queued": 2,
        "failed": 3,
        "stopped": 4,
        "completed": 5,
    }
    result = min(candidates, key=lambda value: (order[value["phase"]], value["started_at"] or ""))
    result = {**result, "completed_outputs": len(outputs)}
    if len(candidates) > 1 and run.status in {"running", "queued"}:
        # Stable plan positions with a bounded sample. Do not copy task titles,
        # routing state or provider receipts into every streamed update.
        priority = sorted(range(len(candidates)), key=lambda i: order[candidates[i]["phase"]])
        indexes = sorted(priority[:8])
        # Include work outside the bounded sample. Timestamps were normalized
        # to UTC by media_progress.timestamp before selecting these extrema.
        result["started_at"] = min(
            (v["started_at"] for v in candidates if v["started_at"]), default=None
        )
        result["updated_at"] = max(
            (v["updated_at"] for v in candidates if v["updated_at"]), default=None
        )
        result["batch"] = {
            "total": len(candidates),
            "retrying_reads": sum(item["stage"] == "retrying_read" for item in candidates),
            "counts": dict(Counter(item["phase"] for item in candidates)),
            "items": [
                {
                    "position": i + 1,
                    **{key: candidates[i][key] for key in ("kind", "phase", "stage", "task_id")},
                }
                for i in indexes
            ],
        }
    return localized_progress(result, "zh")


def _ui_blocks_by_run(db, rows):
    from app.modules.tools.generative_ui import validate_tree

    result = defaultdict(list)
    if not rows:
        return result
    # Rank the small presentation index before reading the heavier tool arguments.
    # Partition within each run so one very long turn cannot hide another turn.
    rank = func.row_number().over(
        partition_by=ProductionTask.run_id,
        order_by=(ProductionAttempt.created_at.desc(), ProductionAttempt.id.desc()),
    )
    latest = (
        select(ProductionAttempt.id, ProductionTask.run_id, rank.label("position"))
        .join(ProductionTask, ProductionTask.id == ProductionAttempt.task_id)
        .where(
            ProductionAttempt.task_id.in_([task.id for task in rows]),
            ProductionAttempt.status == "succeeded",
            ProductionAttempt.result.op("->>")(literal_column("'tool'"))
            == literal_column("'present'"),
            ProductionAttempt.result["status"].astext == "succeeded",
            ProductionAttempt.result["data"]["presented"] == literal_column("'true'::jsonb"),
        )
        .subquery()
    )
    for attempt in db.execute(
        select(
            latest.c.id, latest.c.run_id,
            ProductionAttempt.operation["arguments"].label("arguments"),
        )
        .join(ProductionAttempt, ProductionAttempt.id == latest.c.id)
        .where(latest.c.position <= 20)
        .order_by(latest.c.run_id, latest.c.position.desc())
    ):
        try:
            tree = validate_tree(attempt.arguments)
        except (KeyError, ValueError, TypeError):
            continue
        result[attempt.run_id].append({"id": str(attempt.id), "version": 1, "tree": tree})
    return result


def _project(db, message, run):
    # Projections read columns, not unflushed ORM identities.
    db.flush()
    _project_many(db, [(message, run)])


def _project_many(db, pairs, *, watches=None):
    """Batch one conversation's current turns without mixing outputs across runs."""
    if not pairs:
        return
    from app.modules.harness import guidance as inbox
    from app.modules.harness.retry import control_error

    by_run = {run.id: (message, run) for message, run in pairs}
    grouped = defaultdict(list)
    rows = []
    for task in production_view.tasks(db, by_run.keys()):
        message, run = by_run[task.run_id]
        if inbox.is_impact(task) and task.state["guidance_id"] not in (
            (message.context or {}).get("guidance_id"),
            inbox.pending(run),
        ):
            continue
        if task.status == "failed":
            task.error = control_error(run, task)
        grouped[task.run_id].append(task)
        rows.append(task)

    # The owner is validated by sync or by the single-run caller.
    scope = pairs[0][1]
    receipt_ids, task_jobs, jobs = _projection_jobs(db, scope, rows)
    by_job = defaultdict(list)
    for output in _outputs(db, scope, set().union(*receipt_ids.values()), jobs):
        by_job[output["job_id"]].append(output)
    blocks = _ui_blocks_by_run(db, rows)
    for message, run in by_run.values():
        outputs = [
            output
            for ident in receipt_ids[run.id]
            for output in by_job.get(str(ident), ())
        ]
        _apply_projection(
            message, run, grouped[run.id], task_jobs, jobs, outputs, blocks[run.id][-20:]
        )
        if watches is not None:
            from app.modules.conversation.live_sources import observe

            observe(watches, message, run, grouped[run.id], task_jobs, jobs)


def _outline(rows):
    # A submitted generation plan has passed review. Mark it complete
    # only once the parent has verified the actual delivered files.
    for task in rows:
        if task.parent_id or task.status == "superseded":
            continue
        if outline := task.state.get("outline"):
            tools = outline["tools"]
            done = outline["index"]
            if tools[-1] in {"media.plan", "media.export_timeline"} and task.status != "succeeded":
                done = min(done, len(tools) - 1)
            return {"tools": tools, "completed": done}
    return None


def _activity(rows):
    """User-visible actions only. No prompts, tool arguments, or reasoning traces."""
    from app.modules.harness.checkpoint import snapshot

    total, recent = 0, []
    for task in rows:
        checkpoint = snapshot(task.state)
        total += sum(
            n for tool, n in checkpoint.get("counts", {}).items()
            if tool != "capabilities.discover"
        )
        recent.extend(
            {
                "id": item["attempt_id"], "tool": item["tool"], "outcome": item["outcome"],
                **({"invalid_arguments": True} if item.get("invalid_arguments") else {}),
                "started_at": item.get("started_at", ""),
                "target": task.goal[:100] if task.kind == "tool" and task.parent_id else None,
            }
            for item in checkpoint.get("recent", [])
            if item["tool"] != "capabilities.discover"
        )
    recent.sort(key=lambda entry: entry["started_at"])
    return {"count": total, "recent": recent[-16:]}


def _progress_job(task, task_jobs, published):
    if waiting := task.state.get("waiting_job_id"):
        return waiting
    # Keep the link after validation has consumed the wait state. An agent
    # can reread many other tasks' jobs. Only label an unambiguous producer.
    if task.kind == "tool" and task.specification.get("tool") == "media.generate":
        ids = [str(key) for key in task_jobs.get(task.id, ()) if str(key) in published]
        if len(ids) == 1:
            return ids[0]
    return None


def _apply_projection(message, run, rows, task_jobs, jobs, outputs, blocks):
    from app.modules.harness import (
        authoring,
        cloud_tools,
        search_contract,
        stage_control,
        web_tools,
    )
    from app.modules.harness import guidance as inbox
    from app.modules.harness.checkpoint import validation_progress

    current_guidance = (message.context or {}).get("guidance_id")
    guidance_entry = next(
        (
            g
            for g in run.context.get("guidance_inbox", [])
            if g["id"] == (inbox.pending(run) or current_guidance)
        ),
        None,
    )
    if run.status == "succeeded":
        selected = [
            o["reference"]
            for task in rows
            if not task.parent_id
            for o in task.result.get("verified_outputs", [])
            if o.get("reference")
        ]
        if selected:
            available = {(o["id"], o["blob_hash"]): o for o in outputs}
            keys = dict.fromkeys((ref.get("id"), ref.get("expected_blob_hash")) for ref in selected)
            outputs = [available[key] for key in keys if key in available]
    request_media = ((run.context or {}).get("conversation_request") or {}).get("media") or {}
    system_media_reply = False
    parts = []
    media_progress = _media_progress(run, rows, outputs, task_jobs, jobs)
    questions = [
        {
            "task_id": str(t.id),
            "message": t.state.get("question") or label_ref("conversation.moreInformation"),
            **({"image_choices": t.state["image_choices"]} if t.state.get("image_choices") else {}),
            **({"connection": t.state["connection_request"]}
               if t.state.get("connection_request") else {}),
            "guidance_id": t.state.get("guidance_id"),
            "requires_confirmation": bool(t.state.get("guidance_confirmation")),
        }
        for t in rows
        if t.status == "waiting_input"
    ]
    failures = [t for t in rows if t.status == "failed"]
    errors = [t.error for t in rows if t.error and t.status in {"failed", "uncertain", "blocked"}]
    error_record = run.error or next(iter(errors), {})
    error = error_record.get("message")
    error_ref = error_reference(error_record)
    roots = [t.result for t in rows if t.result.get("message") and not t.parent_id]
    replies = [result["message"] for result in roots]
    content = "\n\n".join(replies)
    active_preview = saved_preview = ""
    if not content and run.status in {
        "running", "queued", "paused", "failed", "canceled", "needs_attention",
    }:
        active_preview = "\n\n".join(
            t.state["model_preview"] for t in rows
            if not t.parent_id and t.status == "running" and t.state.get("model_preview")
        )
        saved_preview = "\n\n".join(
            t.state["interrupted_preview"] for t in rows
            if not t.parent_id and t.state.get("interrupted_preview")
        )
        content = active_preview or saved_preview
    estimate = None
    if run.status == "needs_plan_approval":
        waiting = run.context.get("pending_plan_task_id")
        estimate = next((
            task.state.get("pending_plan_estimate") for task in rows
            if task.status == "waiting_plan" and (not waiting or str(task.id) == waiting)
        ), None)
        parts.append(run.plan.get("summary") or label_ref("conversation.planReady"))
        steps = [t["goal"] for t in run.plan.get("tasks", []) if t.get("role") != "impact"]
        if steps:
            parts.append("\n\n" + "\n".join(f"{i + 1}. {goal}" for i, goal in enumerate(steps)))
        if estimate:
            if estimate.get("changes"):
                parts.extend(("\n\n", label_ref("conversation.planRequoted")))
            parts.extend((
                "\n\n",
                label_ref(
                    "conversation.planEstimate", n=estimate["count"], points=estimate["points"]
                )
                if estimate["status"] == "estimated"
                else label_ref("conversation.planEstimateUnavailable"),
            ))
        budget = run.policy.get("budget_points", 0)
        paid_steps = any(t.get("tool") == "media.generate" for t in run.plan["tasks"])
        parts.append("\n\n")
        if budget:
            parts.append(label_ref("conversation.budget", budget=budget))
        elif not paid_steps:
            parts.append(label_ref("conversation.noBudget"))
        parts.append(
            label_ref("conversation.requestBudget")
            if not budget and paid_steps else label_ref("conversation.confirmPlan")
        )
    elif questions:
        for question in questions:
            if parts:
                parts.append("\n\n")
            parts.append(question["message"])
    elif any(t.status == "waiting_review" for t in rows):
        reviews = [t for t in rows if t.status == "waiting_review"]
        for task in reviews:
            if parts:
                parts.append("\n\n")
            review = task.state.get("review", {}).get("review", {})
            if review.get("tool") == "project.create_timeline" and (
                cut := review["result"].get("assembly")
            ):
                from app.modules.harness.assembly import proposal_message

                parts.append(proposal_message(review, cut))
                continue
            if review.get("tool") == "story.update_shots":
                # A model summary can describe more shots than the actual proposal.
                # The confirmation surface only describes the checked, atomic batch.
                changes = review.get("result", {}).get("changes", [])
                total = sum(len(c["fields"]) + len(c["references"]) for c in changes)
                parts.append(label_ref(
                    "conversation.reviewStoryboard", shots=len(changes), changes=total,
                ))
                continue
            parts.append(
                review.get("arguments", {}).get("summary")
                or (
                    label_ref("conversation.reviewSandbox")
                    if task.state.get("review", {}).get("tool") == "sandbox.run"
                    else label_ref("conversation.reviewMemory")
                    if task.state.get("review", {}).get("tool") == "memory.propose"
                    else label_ref("conversation.reviewReady")
                )
            )
        simple_review = (
            len(reviews) == 1
            and reviews[0].state.get("review", {}).get("review", {}).get("tool")
            in {"object.propose_edit", "memory.propose"}
        )
        parts.extend(
            (
                "\n\n",
                label_ref("conversation.reviewDecision")
                if simple_review
                else label_ref("conversation.reviewActions"),
            )
        )
    elif run.context.get("side_for") and run.status == "succeeded" and (
        routed := next((t.result.get("route") for t in rows if t.result.get("route")), None)
    ):
        parts.append(label_ref(f"during.{routed}"))
    elif (
        run.status == "succeeded" and len(outputs) == 1 and len(replies) == 1
        and (film := next((
            t.state["outline"]["film"] for t in rows if not t.parent_id
            and t.status == "succeeded" and (t.state.get("outline") or {}).get("film")
            and any(
                v.get("reference", {}).get("id") == outputs[0]["id"]
                for v in t.result.get("verified_outputs", [])
            )
        ), None))
    ):
        from app.modules.harness.assembly import delivery_message

        parts = [delivery_message(film)]
    elif (
        run.status == "succeeded" and len(replies) == 1
        and (batch := next((
            summary for t in rows if not t.parent_id and t.status == "succeeded"
            and (summary := (
                t.state.get("delivered_batch") or (t.state.get("outline") or {}).get("batch")
            ))
        ), None))
    ):
        from app.modules.harness import batch_delivery

        parts = [batch_delivery.message(batch)] if len(outputs) == batch["count"] else [
            label_ref("harness.batchUnavailable")
        ]
    elif run.context.get("direct_request") and run.status == "succeeded" and outputs:
        system_media_reply = True
        kind = outputs[0]["type"]
        parts = media_reply(kind, "candidate", request_media.get("provider") == "mock")
        if kind == "video" and len(rows) == len(outputs) == 1:
            timing = rows[0].state.get("clip_timing")
            if timing and timing["job_id"] == outputs[0]["job_id"]:
                outputs = [{**outputs[0], "clip_timing": {
                    "target_ms": timing["target_ms"], "actual_ms": timing["actual_ms"],
                }}]
    elif message.context.get("media") and run.status in {"queued", "running"} and not content:
        system_media_reply = True
        kind = request_media.get("request_type") or "image"
        parts = media_reply(kind, "queued")
    content, system_spans = assemble(parts or [content])
    message.status = STATES.get(run.status, "failed")
    message.content = content
    message.error = error[:1000] if error else None
    published = {o["job_id"] for o in outputs}
    message.progress = [
        {
            "id": str(t.id),
            "tool": t.specification.get("tool") or t.role,
            "message": t.goal,
            "status": t.status,
            "job_id": _progress_job(t, task_jobs, published),
            **validation_progress(t.status, t.result),
            "parent_id": str(t.parent_id) if t.parent_id else None,
            "role": t.role,
            "error": {
                k: t.error[k]
                for k in (
                    "code", "retryable", "recovery", "model_retry", "retry_limit", "model_service"
                )
                if k in t.error
            } if t.error else None,
        }
        for t in rows
    ]
    message.context = {
        **(message.context or {}),
        "work": run.context.get("prepared_work") or (message.context or {}).get("work"),
        "outputs": outputs,
        "media_progress": media_progress,
        "simulated": request_media.get("provider") == "mock",
        "system_media_reply": system_media_reply,
        "system_copy": system_spans,
        "system_error": error_metadata(error_ref),
        "generation_brief": next(
            (
                {k: v for k, v in t.state["generation_brief"].items() if k != "arguments"}
                for t in rows
                if t.state.get("generation_brief")
            ),
            None,
        ),
        "ui_blocks": blocks,
        "production": {
            **(message.context or {}).get("production", {}),
            "run_id": str(run.id),
            "orchestrator": run.orchestrator,
            "model_provider": run.model_provider,
            "scope": run.context.get("scope", []),
            "skills": _frozen_skills(run),
            "profile": run.context.get("profile", "standard"),
            "activity": _activity(rows),
            "streaming_reply": bool(active_preview and not parts and run.status == "running"),
            "incomplete_reply": bool(
                not parts and (active_preview or saved_preview)
                and not (active_preview and run.status == "running")
            ),
            "previous_fragment": (
                saved_preview if active_preview and saved_preview and not parts
                and not active_preview.startswith(saved_preview) else None
            ),
            "draft_sources": next(
                (t.state["draft_sources"] for t in rows if not t.parent_id
                 and t.status == "succeeded" and t.state.get("draft_sources")), []
            ),
            "draft_reply": any(
                t.state.get("turn_intent") == "draft" for t in rows if not t.parent_id
            ),
            "outline": _outline(rows),
            "workflow": stage_control.progress(run, rows),
            "pause_code": run.error.get("code") if run.status == "paused" else None,
            "engine": run.engine,
            "event_sequence": run.event_sequence,
            "use_memory": bool(run.context.get("use_memory")),
            "use_history": bool(run.context.get("use_history", True)),
            "auto_memory": bool(run.context.get("auto_memory")),
            "allow_sandbox": bool(run.context.get("allow_sandbox")),
            "allow_web": bool(run.context.get("allow_web")),
            "automation": run.context.get("automation"),
            "automation_revoked": bool(run.context.get("automation_revoked")),
            "automation_version": run.context.get("automation_version", 0),
            "approved_media_count": run.context.get(
                "approved_media_count", (run.context.get("automation") or {}).get("used", 0)
            ),
            "side_for": run.context.get("side_for"),
            **({
                "followup_route": next(
                    (t.result["route"] for t in rows if t.result.get("route")), "answer"
                ),
                "main_revision": run.context.get("main_revision"),
                "main_event": run.context.get("main_event"),
            } if run.context.get("can_route") and run.status == "succeeded" else {}),
            "direct_request": bool(run.context.get("direct_request")),
            **({"library_draft": roots[0]["library_draft"]}
               if run.status == "succeeded" and len(roots) == 1
               and roots[0].get("library_draft") else {}),
            "goals": [
                g for task in rows if not task.parent_id for g in task.state.get("goals", [])
            ][:12],
            "matched_skills": [s for t in rows for s in t.state.get("matched_skills", [])][:8],
            "queued_goals": [t.goal[:180] for t in rows if t.state.get("appended")
                             and t.status in {"blocked", "queued"}],
            **cloud_tools.summary(run.context.get("cloud_documents"), rows),
            **({"connected_sources": sources} if (
                sources := [s for t in rows for s in t.state.get("connected_sources", [])]
            ) else {}),
            "web_sources": web_tools.summary(rows),
            **({"web_progress": search_progress} if (
                search_progress := search_contract.public_progress(run, rows)
            ) else {}),
            "revision": run.revision,
            "status": run.status,
            "is_current": True,
            "plan": run.plan if run.status == "needs_plan_approval" else None,
            "plan_estimate": estimate,
            "media_quote": next((
                t.state["media_quote"] for t in rows
                if t.status == "succeeded" and t.state.get("media_quote")
            ), None) if run.context.get("quote_only") else None,
            "questions": questions,
            "candidates": [
                {
                    "task_id": str(t.id), "work_id": str(run.work_id),
                    "change_id": target["change_id"], "fingerprint": target["fingerprint"],
                    "message": target.get("message", ""),
                }
                for t in rows
                if t.status == "waiting_candidate" and run.work_id
                and (target := t.state.get("waiting_candidate"))
                and target.get("work_id") == str(run.work_id)
                and target.get("change_id") and target.get("fingerprint")
            ],
            "reviews": [
                {
                    "task_id": str(t.id), "review_id": t.state.get("review_id"),
                    "tool": review["tool"], "arguments": review["arguments"],
                    "sandbox": review["result"] if review["tool"] == "sandbox.run" else None,
                    "edit": review["result"] if review["tool"] == "object.propose_edit" else None,
                    "proposal": review["result"] if review["tool"] in authoring.tools() else None,
                }
                for t in rows
                if t.status == "waiting_review"
                and (review := t.state.get("review", {}).get("review"))
                and review.get("tool") in authoring.chat_reviews()
            ],
            "saved_resources": [
                item for t in rows for item in t.state.get("saved_resources", [])
            ][-64:],
            "reading": next((
                t.state["reading_view"] for t in rows if not t.parent_id
                and t.status != "superseded" and t.state.get("reading_view")
            ), None),
            "book_reading": [
                item for t in rows if t.status != "superseded"
                for item in t.state.get("book_reading", [])
            ][:12],
            "limits": {
                "actions": (
                    rows[0].total_actions if rows and hasattr(rows[0], "total_actions")
                    else sum(t.attempts for t in rows)
                ),
                "max_total_actions": run.policy.get("max_total_actions", 240),
                "max_active_seconds": run.policy.get("max_active_seconds", 7200),
                "max_tasks": run.policy.get("max_tasks", 64),
                "budget_points": run.policy.get("budget_points", 0),
            },
            "guidance": {
                "id": guidance_entry["id"],
                "status": guidance_entry["status"],
                "decision": guidance_entry.get("decision"),
                "confirmation": {"expected_revision": run.revision}
                if guidance_entry["status"] == "awaiting_confirmation"
                else None,
            }
            if guidance_entry
            else None,
            # A legacy retry on the whole message targets every failed step.
            "retryable": bool(failures) and all(
                t.error.get("retryable") is True for t in failures
            ),
            "task_ids": [str(t.id) for t in rows],
        },
    }
    if message.status == "completed":
        from app.modules.conversation.recall import hints

        message.recall_text = hints(message)


def publish(db, run):
    """Update only the current guidance turn; immutable older history stays intact."""
    message = db.scalar(
        select(ConversationMessage)
        .where(
            ConversationMessage.conversation_id == run.conversation_id,
            ConversationMessage.execution_kind == KIND,
            ConversationMessage.execution_id == run.id,
            ConversationMessage.role == "assistant",
        )
        .order_by(ConversationMessage.ordinal.desc())
        .limit(1)
    )
    if message and message.context.get("production", {}).get("is_current") is not False:
        _project(db, message, run)
    return message


def refresh(db, conversation, messages, *, watches=None):
    current = {
        m.execution_id: m
        for m in messages
        if m.conversation_id == conversation.id
        and m.role == "assistant"
        and m.execution_kind == KIND
        and m.status in {"queued", "running", "needs_review", "paused"}
        and (m.context or {}).get("production", {}).get("is_current") is not False
    }
    if not current:
        return
    runs = production_view.runs(db, conversation, current.keys())
    _project_many(db, [(current[run.id], run) for run in runs], watches=watches)


def sync(db, conversation_id):
    # This is the writer path. Reconciliation may have changed a run's status
    # in this transaction, while read-only refresh must never flush a session.
    db.flush()
    conversation = db.get(Conversation, conversation_id)
    if not conversation:
        return
    rows = db.scalars(
        select(ConversationMessage)
        .where(
            ConversationMessage.conversation_id == conversation_id,
            ConversationMessage.execution_kind == KIND,
            ConversationMessage.role == "assistant",
            ConversationMessage.status.in_(["queued", "running", "needs_review", "paused"]),
        )
        .order_by(ConversationMessage.ordinal)
    )
    refresh(db, conversation, rows)
    db.flush()


def read(db, ctx, message):
    from app.modules.conversation.service import message_out

    run = _owned_run(db, ctx, message.conversation_id, message.execution_id)
    publish(db, run)
    return message_out(message)


def _apply_control(db, ctx, run, key, action, *, previous_key=None, origin=None):
    service.control_locked(
        db,
        ctx,
        run,
        schemas.Control(request_key=key, expected_revision=run.revision, action=action),
        server_revision=True,
        previous_key=previous_key,
        origin=origin,
    )
    publish(db, run)


def control(db, ctx, message, data):
    run = _owned_run(db, ctx, message.conversation_id, message.execution_id, lock=True)
    if message.context.get("production", {}).get("is_current") is False:
        raise Conflict(msg("conversation.thisMessageHasBeenReplacedWithTheLatestGuidance"))
    if getattr(data, "additional_turns", 0):
        raise Conflict(msg("conversation.pleaseSendNewInstructionsToContinueTheProduction"))
    request_key = getattr(data, "request_key", None)
    origin = getattr(data, "origin", None) or "conversation_control"
    if request_key:
        _apply_control(
            db, ctx, run, uuid.uuid5(message.id, str(request_key)), data.action, origin=origin,
        )
    else:
        # Legacy clients can only distinguish consecutive identical commands.
        _apply_control(
            db,
            ctx,
            run,
            uuid.uuid5(message.id, f"{run.revision}:{data.action}"),
            data.action,
            previous_key=uuid.uuid5(message.id, f"{run.revision - 1}:{data.action}"),
            origin=origin,
        )


def retry(db, ctx, message, data):
    """Retry only explicitly recoverable steps of the saved run, never resubmit media."""
    run = _owned_run(db, ctx, message.conversation_id, message.execution_id, lock=True)
    if message.context.get("production", {}).get("is_current") is False:
        raise Conflict(msg("conversation.pleaseTryAgainDuringTheLatestProductionProgress"))
    # A guidance turn can replace this reply between reading it and locking the run.
    current_id = db.scalar(
        select(ConversationMessage.id)
        .where(
            ConversationMessage.execution_id == run.id,
            ConversationMessage.conversation_id == run.conversation_id,
            ConversationMessage.execution_kind == KIND,
            ConversationMessage.role == "assistant",
        )
        .order_by(ConversationMessage.ordinal.desc())
        .limit(1)
    )
    if current_id != message.id:
        raise Conflict(msg("conversation.pleaseTryAgainDuringTheLatestProductionProgress"))
    key = uuid.uuid5(message.conversation_id, str(data.request_key))
    _apply_control(db, ctx, run, key, "retry")
