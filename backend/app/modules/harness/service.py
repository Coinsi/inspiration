"""Transactional production graph, controlled exclusively by the application.

Every writer locks the run before tasks. External I/O must happen outside this
transaction; completion is fenced by the task lease, never by a global run lock.
"""

import copy
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from sqlalchemy import case, func, literal_column, select, text, update
from sqlalchemy.orm import SessionTransaction, load_only

from app.core.config import settings
from app.core.errors import Conflict, Forbidden, NotFound
from app.core.localization import msg
from app.core.permissions import require
from app.models.harness import ProductionAttempt, ProductionEvent, ProductionRun, ProductionTask
from app.modules.agent.service import context as execution_context
from app.modules.harness import resources, schemas
from app.modules.harness.error_copy import error_fields, localized_error
from app.modules.harness.scheduling_view import with_hints
from app.modules.media.generation_reference import public_base

ACTIVE = ("queued", "running", "paused", "needs_attention", "needs_plan_approval")
TERMINAL = {"succeeded", "failed", "canceled", "superseded"}


def now():
    return datetime.now(UTC)


def event(db, run, kind, payload=None, *, actor_id=None, request_key=None, notify=True):
    run.event_sequence += 1
    item = ProductionEvent(
        run_id=run.id,
        sequence=run.event_sequence,
        kind=kind,
        actor_id=actor_id,
        request_key=request_key,
        payload=payload or {},
    )
    db.add(item)
    if notify and run.orchestrator == "temporal" and (actor_id or kind.startswith("user.")):
        from app.modules.harness.wake import enqueue

        enqueue(db, run)
    return item


def task_order(task=ProductionTask):
    # Old rows keep their former order. New siblings follow the approved plan,
    # including a replacement that inherits its original node's position.
    return (
        task.plan_position.asc().nulls_first(),
        task.created_at,
        task.key,
        task.id,
    )


def tasks(db, run, *, refresh=False):
    return list(
        db.scalars(
            select(ProductionTask)
            .where(ProductionTask.run_id == run.id)
            .order_by(*task_order())
            .execution_options(populate_existing=refresh)
        )
    )


def latest_attempt_query(task_ids, *columns):
    latest_id = (
        select(ProductionAttempt.id)
        .where(ProductionAttempt.task_id == ProductionTask.id)
        .order_by(ProductionAttempt.number.desc())
        .limit(1)
        .correlate(ProductionTask)
        .scalar_subquery()
    )
    return (
        select(*columns)
        .select_from(ProductionTask)
        .join(ProductionAttempt, ProductionAttempt.id == latest_id)
        .where(ProductionTask.id.in_(task_ids))
    )


def latest_attempts(db, task_ids):
    if not task_ids:
        return {}
    query = latest_attempt_query(task_ids, ProductionAttempt)
    return {attempt.task_id: attempt for attempt in db.scalars(query)}


def visible_run(ctx, run_id):
    return (
        ProductionRun.id == run_id,
        ProductionRun.project_id == ctx.project.id,
        ProductionRun.conversation_id.is_(None) | (ProductionRun.created_by == ctx.user.id),
    )


def get_run(db, ctx, run_id, lock=False):
    query = select(ProductionRun).where(*visible_run(ctx, run_id))
    if lock:
        query = query.with_for_update().execution_options(populate_existing=True)
    run = db.scalar(query)
    if not run:
        raise NotFound(msg('harness.theProductionTaskDoesNotExist'))
    return run


def _interrupt_preview(task):
    # Under the run lock, use the last fenced database write, even when the
    # scheduler loaded only a narrow task projection. No per-step SELECT or
    # copying previews into checkpoints. A short second attempt cannot erase
    # the more useful previous fragment.
    if task.parent_id is None:
        live, saved = ProductionTask.model_preview, ProductionTask.interrupted_preview
        task.interrupted_preview = case(
            (func.length(live) > func.coalesce(func.length(saved), 0), live), else_=saved,
        )
    task.model_preview = None


def _view_state(task):
    # Existing clients read this key. Never resurrect a JSON snapshot left by
    # an older worker after a retry or interrupted stream.
    state = task.state
    private = {"model_preview", "drive_handles", "connection_action"}
    if private.intersection(state):
        state = {k: v for k, v in state.items() if k not in private}
    if task.status == "running" and task.model_preview:
        return {**state, "model_preview": task.model_preview}
    return state


def out(db, run, detail=True):
    from app.modules.harness.retry import error_view, retryable_generation_ids

    value = {
        key: getattr(run, key)
        for key in (
            "id",
            "work_id",
            "conversation_id",
            "goal",
            "engine",
            "orchestrator",
            "model_provider",
            "status",
            "revision",
            "event_sequence",
            "policy",
            "plan",
            "result",
            "error",
            "created_at",
            "updated_at",
        )
    }
    value["error"] = localized_error(value["error"])
    value["resources"] = resources.summary(run)
    if detail:
        rows = tasks(db, run)
        from app.modules.harness.stage_control import progress

        value["workflow"] = progress(run, rows)
        value["execution"] = resources.execution_summary(run, rows)
        blocked = retryable_generation_ids(db, run, rows)
        if run.status == "needs_plan_approval":
            value["plan_estimate"] = next((
                t.state.get("pending_plan_estimate") for t in rows
                if t.status == "waiting_plan"
                and str(t.id) == run.context.get("pending_plan_task_id")
            ), None)
        value["tasks"] = [
            {
                **{
                    key: getattr(t, key)
                    for key in (
                        "id",
                        "parent_id",
                        "key",
                        "role",
                        "kind",
                        "goal",
                        "status",
                        "dependencies",
                        "revision",
                        "result",
                        "error",
                        "attempts",
                    )
                },
                "state": _view_state(t),
                "error": error_view(db, run, t, blocked_actions=blocked),
            }
            for t in rows
        ]
    return value


def add_plan(db, run, plan, parent=None, *, current=None, ctx=None):
    return _accept_plans(db, run, [(plan, parent)], current=current, ctx=ctx)


def _accept_plans(db, run, proposals, *, current=None, ctx=None, compiled_quotes=None):
    from app.modules.harness.plan_contracts import validate_tasks

    requests = [(spec, parent) for plan, parent in proposals for spec in plan.tasks]
    if current is None:
        current = tasks(db, run)
    if len(current) + len(requests) > run.policy["max_tasks"]:
        raise Conflict(msg("harness.theNumberOfProductionTasksHasReachedTheLimit"))
    by_id = {t.id: t for t in current}
    for _, parent in proposals:
        ancestor = parent
        depth = 0
        while ancestor is not None:
            depth += 1
            if depth > run.policy["max_depth"]:
                raise Conflict(msg("harness.taskAssignmentLevelHasReachedTheUpperLimit"))
            if ancestor.id not in by_id:
                raise NotFound(msg("harness.theParentTaskIsNotPartOfTheCurrent"))
            ancestor = by_id.get(ancestor.parent_id)
    contracts = validate_tasks(
        db, ctx or execution_context(db, run), run, requests, compiled_quotes=compiled_quotes
    )
    run.context = {**run.context, "graph_size": len(current) + len(requests)}
    inserted = []
    for plan, parent in proposals:
        start = len(current) + len(inserted)
        inserted.extend(_insert_plan(db, run, plan, parent, contracts, start))
    db.flush()
    return inserted


def _insert_plan(db, run, plan, parent, contracts, start):
    rows = []
    prefix = f"{parent.id.hex[:10]}." if parent else ""
    mapping = {spec.key: uuid.uuid4() for spec in plan.tasks}
    for spec in plan.tasks:
        # No delegated task can increase its parent's effect or resource grant.
        row = ProductionTask(
            id=mapping[spec.key],
            plan_position=start + len(rows),
            run_id=run.id,
            parent_id=parent.id if parent else None,
            key=(prefix + spec.key)
            if len(prefix + spec.key) <= 80
            else prefix + spec.key[:48] + "." + mapping[spec.key].hex[:16],
            revision=run.revision,
            role=spec.role,
            kind=spec.kind,
            goal=spec.goal,
            specification={
                **spec.model_dump(mode="json"),
                **contracts[spec.key]["grants"],
                "references": contracts[spec.key]["references"],
                "arguments": contracts[spec.key]["arguments"] or spec.arguments,
                "contract": contracts[spec.key],
            },
            dependencies=[str(mapping[k]) for k in spec.dependencies],
            state={
                **(
                    {"plan_grant": parent.state["plan_grant"]}
                    if parent and parent.state.get("plan_grant")
                    else {}
                ),
                **{
                    field: parent.state[field]
                    for field in ("read_preconditions", "approved_file_versions")
                    if parent and parent.state.get(field)
                },
            },
            status="queued",
            result={},
            error={},
        )
        rows.append(row)
        db.add(row)
    if parent:
        parent.status = "waiting_children"
        parent.state = {**parent.state, "children": [str(v) for v in mapping.values()]}
    event(
        db,
        run,
        "plan.accepted",
        {"summary": plan.summary, "tasks": [str(v) for v in mapping.values()]},
    )
    return rows


def create(db, ctx, data):
    return out(db, create_run(db, ctx, data))


def create_run(db, ctx, data):
    """Persist an intent without reading a detail view a chat would discard."""
    require(ctx.role, "agent.run")
    # Serialize retransmissions of this intent only. Project quota and asset
    # number locks belong to the services doing those writes, not to chat.
    db.execute(
        text("SELECT pg_advisory_xact_lock(91361, hashtext(:intent))"),
        {"intent": f"{ctx.project.id}:{ctx.user.id}:{data.request_key}"},
    )
    prior = db.scalar(
        select(ProductionRun).where(
            ProductionRun.project_id == ctx.project.id,
            ProductionRun.created_by == ctx.user.id,
            ProductionRun.request_key == data.request_key,
        )
    )
    if prior:
        if prior.context.get("request") != data.model_dump(mode="json"):
            raise Conflict(
                msg("harness.theSameRequestIdentifierCannotBeUsedForDifferentProduction")
            )
        return prior
    from app.modules.harness.kernel import get_kernel

    get_kernel(data.engine)
    if data.work_id:
        from app.modules.conversation.works import get as get_work

        get_work(db, ctx.project.id, data.work_id)
    if data.conversation_id:
        from app.models.conversation import Conversation

        conversation = db.get(Conversation, data.conversation_id)
        if (
            not conversation
            or conversation.project_id != ctx.project.id
            or conversation.created_by != ctx.user.id
            or conversation.archived_at
        ):
            raise NotFound(msg('harness.theDialogueDoesNotExistOrHasBeenArchived'))
    from app.modules.assist.targets import get_adapter, verify_targets

    for kind in dict.fromkeys(t.target_type for t in data.scope):
        require(ctx.role, get_adapter(kind).edit_action)
    verify_targets(db, ctx.project.id, data.scope)
    from app.modules.harness.context import build_context_with_pins
    from app.modules.skill.service import selected_versions, snapshots

    # Resolve all fixed references now. Persist normalized refs, not signed URLs.
    _, pinned_references = build_context_with_pins(
        db, ctx, goal=data.goal, references=data.references
    )
    if data.skill_versions and {s.id for s in data.skill_versions} != set(data.skills):
        raise Conflict(msg('harness.theSelectedSkillDoesNotMatchTheFixedVersion'))
    skills = (
        selected_versions(db, ctx.project.id, data.skill_versions, actor_id=ctx.user.id)
        if data.skill_versions
        else snapshots(db, ctx, data.skills)
    )
    run = ProductionRun(
        project_id=ctx.project.id,
        created_by=ctx.user.id,
        request_key=data.request_key,
        work_id=data.work_id,
        conversation_id=data.conversation_id,
        goal=data.goal,
        engine=data.engine,
        orchestrator=settings.production_orchestrator,
        temporal_target=(
            settings.temporal_target if settings.production_orchestrator == "temporal" else None
        ),
        model_provider=data.model_provider,
        status="needs_plan_approval" if data.plan else "queued",
        revision=1,
        event_sequence=0,
        active_elapsed_ms=0,
        policy=data.policy.model_dump(mode="json"),
        context={
            "format_version": 1,
            "kernel_protocol_version": 1,
            # Keep only the trusted HTTPS origin. Workers mint per-file grants on dispatch.
            "reference_origin": public_base(),
            "scope": [t.model_dump(mode="json") for t in data.scope],
            "references": pinned_references,
            "skills": skills,
            "facts": [],
            "history": [],
            "request": data.model_dump(mode="json"),
        },
        plan=data.plan.model_dump(mode="json") if data.plan else {},
        result={},
        error={},
    )
    db.add(run)
    db.flush()
    event(db, run, "run.created", {"goal": data.goal}, actor_id=ctx.user.id)
    if not data.plan:
        from app.modules.harness import media_quote
        from app.modules.harness.plan_contracts import initial_output

        # A chat often describes a larger project before asking for a draft.
        # Never commit it to delivering a file from words in the goal.
        output = initial_output(None if data.conversation_id else data.goal)
        if data.conversation_id and media_quote.explicitly_read_only(data.goal):
            run.context = {**run.context, "quote_only": True}
            output["allowed_tools"] = list(media_quote.READ_TOOLS)
        elif data.conversation_id and not output:
            run.context = {**run.context, "turn_intent_version": 1, "search_contract_version": 1}
        add_plan(
            db,
            run,
            schemas.Plan(
                summary="理解需求并准备制作方案",
                tasks=[
                    schemas.TaskSpec(
                        key="coordinator", goal=data.goal, role="coordinator", **output
                    )
                ],
            ),
            current=[],
            ctx=ctx,
        )
    return run


def affected_tasks(rows, selected):
    """Transitive consumers and delegated descendants; preserve unrelated work."""
    affected = set(selected)
    while True:
        more = {
            t.id
            for t in rows
            if t.parent_id in affected or any(uuid.UUID(dep) in affected for dep in t.dependencies)
        }
        if more <= affected:
            return affected
        affected |= more


def response(db, ctx, run, view):
    if view == "inspector":
        from app.modules.harness import inspector

        db.flush()
        return inspector.read(db, ctx, run.id)
    return out(db, run)


def control(db, ctx, run_id, data, *, view="full"):
    db.flush()
    run = get_run(db, ctx, run_id, True)
    from app.modules.harness import stage_control

    revision, before = run.revision, run.status
    control_locked(db, ctx, run, data)
    if run.revision != revision and (
        before in TERMINAL or run.status in TERMINAL
        or data.action in {"update_limits", "pause", "resume"} | stage_control.ACTIONS
        or (data.action == "reject_tool" and run.status == "needs_attention")
    ):
        publish_transition(db, run)
    return response(db, ctx, run, view)


def publish_transition(db, run):
    # A failed assistant turn is not refreshed by live reads. Publish transitions
    # without a worker ticket, including re-opening a previously closed workflow.
    if run.conversation_id:
        from app.modules.conversation.production import publish

        publish(db, run)


def _waiting_review(db, rows, data):
    task = next(t for t in rows if t.id == data.task_ids[0])
    if task.status != "waiting_review" or task.state.get("review_id") != str(data.review_id):
        raise Conflict(msg('harness.reviewRecordHasChangedPleaseRefreshThePageBefore'))
    attempt = db.get(ProductionAttempt, data.review_id)
    if not attempt or attempt.task_id != task.id or not attempt.result.get("review"):
        raise NotFound(msg('harness.reviewRecordDoesNotExist'))
    return task, attempt


def control_locked(db, ctx, run, data, *, server_revision=False, previous_key=None, origin=None):
    """Apply a command to a run already locked by get_run in this transaction."""
    require(ctx.role, "agent.run")
    if run.created_by != ctx.user.id or run.project_id != ctx.project.id:
        raise Forbidden(msg('harness.iCanOnlyInitiateProductionTasksMyself'))
    prior = db.scalar(
        select(ProductionEvent).where(
            ProductionEvent.run_id == run.id,
            ProductionEvent.request_key == (previous_key or data.request_key),
        )
    )
    if prior:
        if server_revision:
            # Chat controls have no client revision. Replay the version assigned
            # under the lock on first delivery, then check the full request.
            data = data.model_copy(update={
                "expected_revision": prior.payload.get("request", {}).get("expected_revision"),
                "request_key": prior.request_key,
            })
        if prior.kind != f"user.{data.action}" or prior.payload.get("request") != data.model_dump(
            mode="json"
        ):
            raise Conflict(
                msg("harness.theSameRequestIdentifierCannotBeUsedForDifferentOperations")
            )
        return
    if data.expected_revision != run.revision:
        raise Conflict(
            msg("harness.taskStatusHasBeenUpdatedPleaseRefreshThePageService"),
            {"revision": run.revision},
        )
    ctx = execution_context(db, run)
    if run.context.get("guidance_pending") and data.action in {"steer", "reply"}:
        # An impact decision uses its system-derived apply key; other control
        # requests must go through the pending inbox so it cannot remain orphaned.
        if data.request_key != uuid.uuid5(uuid.UUID(run.context["guidance_pending"]), "apply"):
            raise Conflict(msg('harness.pleaseReplyToTheCurrentGuidingQuestionFirstNew'))
    rows = _graph_rows(db, run, control=data)
    was_paused = run.status == "paused"
    row_ids = {t.id for t in rows}
    if not set(data.task_ids) <= row_ids:
        raise NotFound(msg('harness.theSelectedStepDoesNotBelongToThisTask'))
    from app.modules.harness import stage_control

    if data.action in stage_control.ACTIONS:
        stage_control.manage(run, rows, data)
    elif (
        data.action == "steer" and origin == "local_guidance"
        and stage_control.revise_local(run, rows, data)
    ):
        run.revision += 1
    elif data.action == "pause":
        if run.status in TERMINAL or run.status == "paused":
            raise Conflict(msg('harness.theTaskThatHasAlreadyEndedCannotBePaused'))
        stage_control.unschedule(run)
        run.context = {**run.context, "resume_status": run.status}
        run.status = "paused"
    elif data.action == "resume":
        if run.status != "paused":
            raise Conflict(msg('harness.onlyTasksThatArePausedCanContinue'))
        if run.error.get("code") == resources.MODEL_STOP:
            raise Conflict(msg("harness.confirmModelToResume"))
        if run.error.get("code") in resources.EXECUTION_STOPS:
            if stop := resources.execution_stop(db, run, rows):
                raise Conflict(stop[1], {"reason": stop[0]})
        run.status = run.context.get("resume_status", "queued")
        if run.status == "paused":  # Rows written by earlier versions.
            run.status = "queued"
        run.error = {}
        if run.context.get("awaiting_model_resume"):
            run.context = {k: v for k, v in run.context.items() if k != "awaiting_model_resume"}
    elif data.action == "cancel":
        if run.status == "succeeded":
            raise Conflict(msg('harness.theTaskHasBeenCompletedAndCannotBeCanceled'))
        from app.models.generation import GenerationJob
        from app.modules.generation import jobs
        from app.modules.harness.transcription_wait import cancel_owned

        # cancel() takes the same run-before-job locks as a worker crossing the
        # submission boundary. Accepted jobs can still settle their original receipts.
        unsent = db.scalars(
            select(GenerationJob)
            .where(
                GenerationJob.project_id == run.project_id,
                GenerationJob.created_by == run.created_by,
                GenerationJob.input_snapshot.op("#>>")(literal_column("'{harness_origin,run_id}'"))
                == str(run.id),
                GenerationJob.status.in_(("pending", "submitted", "running")),
                GenerationJob.external_job_id.is_(None),
                GenerationJob.routing_state["resume"].astext.is_(None),
                (GenerationJob.routing_state["phase"].astext == "preparing")
                | (
                    (GenerationJob.status == "pending")
                    & (
                        GenerationJob.routing_state["phase"].astext.is_(None)
                        | (
                            GenerationJob.routing_state["phase"].astext.in_(
                                ("queued_alternate", "waiting_provider_capacity")
                            )
                        )
                    )
                ),
            )
            .order_by(GenerationJob.id)
            .with_for_update()
            .execution_options(populate_existing=True)
        ).all()
        for job in unsent:
            jobs.cancel_locked(db, ctx, run, job)
        cancel_owned(db, run)
        if run.context.get("allow_sandbox"):
            from app.models.harness import SandboxExecution

            db.execute(
                update(SandboxExecution)
                .where(
                    SandboxExecution.run_id == run.id,
                    SandboxExecution.state.in_(("approved", "creating", "running")),
                )
                .values(state=case(
                    (SandboxExecution.state == "approved", "canceled"), else_="interrupted"
                ))
            )
        run.status = "canceled"
        if run.error.get("code") == resources.MODEL_STOP:
            run.error = {}
        for task in rows:
            if task.status not in TERMINAL:
                _interrupt_preview(task)
                task.status, task.lease_token, task.lease_expires_at = "canceled", None, None
    elif data.action == "update_limits":
        from app.modules.harness.retry import generation_quota_tasks

        if run.status not in {"paused", "failed", "needs_attention", "needs_plan_approval"}:
            raise Conflict(msg('harness.pauseProductionFirstThenAdjustResourceLimits'))
        before = run.policy
        run.policy = schemas.Policy.model_validate({**before, **data.limits}).model_dump(
            mode="json"
        )
        eligible = [
            task for task in rows
            if task.status == "failed" and (
                resources.limit_relieved(task.error, before, run.policy)
                or (
                    task.error.get("code") == "ACTION_LIMIT"
                    and before.get("max_actions", 40) <= task.attempts < run.policy["max_actions"]
                )
            )
        ]
        generation_failures = generation_quota_tasks(db, eligible)
        for task in eligible:
            # A policy change does not authorize a paid submission, even when
            # storage or transfer would now permit it. Require explicit retry.
            if task.id not in generation_failures:
                task.status, task.error = "queued", {}
        if was_paused and run.error.get("code") in resources.EXECUTION_STOPS:
            stop = resources.execution_stop(db, run, rows)
            run.error = {"code": stop[0], **error_fields(stop[1])} if stop else {}
        elif not was_paused:
            run.error = {}
    elif data.action == "restore_image":
        from app.modules.harness.chat_inputs import restore

        pending = next((t for t in rows if t.status == "waiting_plan"
                        and str(t.id) == run.context.get("pending_plan_task_id")), None)
        if not pending or run.status != "needs_plan_approval" or not run.plan:
            raise Conflict(msg("harness.noProposalsWaitingForConfirmation"))
        restore(db, ctx, run, pending, schemas.Plan.model_validate(pending.state["pending_plan"]),
                data.restore_role)
    elif data.action == "approve_plan":
        if run.status != "needs_plan_approval" or not run.plan:
            raise Conflict(msg('harness.noProposalsWaitingForConfirmation'))
        pending_id = run.context.get("pending_plan_task_id")
        pending = next(
            (
                t
                for t in rows
                if t.status == "waiting_plan" and (pending_id is None or str(t.id) == pending_id)
            ),
            None,
        )
        if pending_id and not pending:
            raise Conflict(msg('harness.theApprovedPlanHasBecomeInvalidPleaseRefreshThe'))
        plan = schemas.Plan.model_validate(
            pending.state.get("pending_plan", run.plan) if pending else run.plan
        )
        from app.modules.harness import compiled_plans

        if data.assembly is not None:
            if (
                not pending or not pending.state.get("pending_media_plan")
                or not (edit := pending.state.get("outline", {}).get("edit"))
                or bool(edit["render"]) != bool(data.assembly.render)
                or pending.state.get("pending_plan_estimate", {}).get("assembly") != edit
                or data.review_id is not None
            ):
                raise Conflict(msg("harness.assemblyBound"))
        if pending and pending.state.get("pending_media_plan"):
            from app.modules.harness import media_plan, plan_contracts

            spec = pending.state.get("contract") or pending.specification.get("contract", {})
            plan_contracts.assert_frozen_tool(
                media_plan.TOOL, spec, ctx=ctx, context=plan_contracts.task_context(run, pending)
            )
            if pending.state.get("outline"):
                from app.modules.harness import assembly, outline

                if pending.state["outline"].get("storyboard"):
                    plan_contracts.assert_frozen_tool(
                        "project.read", spec, ctx=ctx,
                        context=plan_contracts.task_context(run, pending),
                    )
                if pending.state["outline"].get("edit"):
                    assembly.check_stages(ctx, run, pending)
                outline.check_quote(db, ctx, pending.state, plan)
            if media_plan.signature(plan, pending.state.get("outline")) != (
                pending.state["pending_media_plan"]
            ):
                raise Conflict(msg("harness.invalidProposal"))
        if (run.conversation_id and pending and pending.state.get("pending_quote_pins")
                and not any(pending.state.get(key) for key in compiled_plans.PENDING.values())):
            from app.modules.harness import chat_inputs

            review = chat_inputs.review(
                run, pending, plan, standalone=bool(pending.state.get("pending_media_plan"))
            )
            estimate = pending.state.get("pending_plan_estimate") or {}
            if review and review != estimate.get("input_review"):
                # Older pending quotes have never shown the user this choice.
                # The first click only refreshes their view, never grants work.
                pending.state = {**pending.state, "pending_plan_estimate": {
                    **estimate, "input_review": review,
                }}
                run.revision += 1
                event(db, run, "user.approve_plan", {
                    "request": data.model_dump(mode="json"), "result": "inputs_changed",
                }, actor_id=ctx.user.id, request_key=data.request_key)
                db.flush()
                return
            if bool(review or estimate.get("input_review")) != data.accept_input_change:
                raise Conflict(msg("harness.reviewChatImages"))
        quotes = None
        if (
            run.conversation_id and pending and not data.review_id
            and not any(pending.state.get(key) for key in compiled_plans.PENDING.values())
            and any(step.tool == "media.generate" for step in plan.tasks)
        ):
            from app.modules.harness import plan_quotes

            quotes = plan_quotes.recheck(db, ctx, run, pending, plan)
            if quotes is None:
                # Consume this request key without granting money or work. A
                # replay gets the same review and cannot approve the new price.
                run.revision += 1
                event(
                    db, run, "user.approve_plan",
                    {"request": data.model_dump(mode="json"), "result": "quote_changed"},
                    actor_id=ctx.user.id, request_key=data.request_key,
                )
                db.flush()
                return
        if data.budget_points is not None:
            policy = {**run.policy, "budget_points": data.budget_points}
            effects = set(policy["effects"])
            if data.budget_points > 0:
                effects.add("generate")
            else:
                effects.discard("generate")
            policy["effects"] = sorted(effects)
            run.policy = policy
        if data.assembly is not None:
            # The quote pins and budget were rechecked first. The new settings
            # change no paid step. Save/export still need the final cut review.
            from app.modules.harness import assembly

            configured = {**pending.state["outline"], "edit": data.assembly.model_dump()}
            assembly.check_batch(plan, configured)
            pending.state = {**pending.state, "outline": configured}
        grant = str(data.request_key)
        run.context = {**run.context, "plan_grants": [*run.context.get("plan_grants", []), grant]}
        if pending:
            pending.state = {**pending.state, "plan_grant": grant}
        compiler, proposal = compiled_plans.review(db, ctx, run, pending, plan, data)
        if compiler:
            accepted = _accept_plans(
                db, run, [(plan, pending)], current=rows, ctx=ctx,
                compiled_quotes=proposal.estimates,
            )
            compiler.bind(db, ctx, run, accepted, proposal)
        else:
            accepted = _accept_plans(
                db, run, [(plan, pending)], current=rows, ctx=ctx, compiled_quotes=quotes
            )
        if pending and pending.state.get("outline"):
            from app.modules.harness import director

            known = {str(row.id) for row in rows if row.status == "succeeded"}
            for child in accepted:
                inputs = director.dependencies(child)
                if not set(inputs) <= known:
                    raise Conflict(msg("harness.designReceipt"))
                if inputs:
                    child.dependencies = list(dict.fromkeys([*child.dependencies, *inputs]))
            if pending.state.get("pending_target"):
                pending.state = {
                    **pending.state,
                    "outline": {**pending.state["outline"], "joining_images": True},
                    "loaded_tools": [],
                }
        from app.modules.harness.plan_contracts import authorize_generation

        authorize_generation(run, pending, accepted, grant)
        if run.context.get("automation"):
            from app.modules.harness import autonomy

            autonomy.record(run, pending, plan)
        if "approved_media_count" in run.context:
            count = sum(
                int(item.arguments.get("count", 1))
                for item in plan.tasks if item.tool == "media.generate"
            )
            if count:
                run.context = {
                    **run.context,
                    "approved_media_count": run.context["approved_media_count"] + count,
                }
        if pending:
            if signature := pending.state.get("pending_media_plan"):
                from app.modules.harness import batch_delivery, outline

                if pending.state.get("outline"):
                    pending.state = outline.approved_batch(
                        pending.state, spec=pending.specification, plan=plan
                    )
                elif target := batch_delivery.chat_target(run, pending, plan):
                    pending.state = {**pending.state, "batch_target": target}
                pending.state = {
                    **{k: v for k, v in pending.state.items() if k != "plan_grant"},
                    "approved_media_plans": [
                        *pending.state.get("approved_media_plans", []), signature
                    ],
                }
            pending.state = {
                k: v for k, v in pending.state.items()
                if k not in {
                    "pending_plan", "pending_plan_estimate", "pending_quote_pins",
                    "pending_media_plan", *compiled_plans.PENDING.values()
                }
            }
        if not pending:
            for task in accepted:
                if task.revision == run.revision:
                    task.state = {**task.state, "plan_grant": grant}
        run.status = "queued"
        next_plan = next(
            (
                t
                for t in rows
                if t.status == "waiting_plan"
                and t.id != (pending.id if pending else None)
                and t.state.get("pending_plan")
            ),
            None,
        )
        run.context = {
            **run.context,
            "pending_plan_task_id": str(next_plan.id) if next_plan else None,
        }
        if next_plan:
            run.plan = next_plan.state["pending_plan"]
            run.status = "needs_plan_approval"
    elif data.action == "reply":
        from app.modules.harness.turn_intent import deciding

        targets = [
            t
            for t in rows
            if t.status == "waiting_input" and (not data.task_ids or t.id in data.task_ids)
        ]
        if not targets:
            raise Conflict(msg('harness.noStepsToWaitForResponse'))
        for task in targets:
            state = dict(task.state)
            if pending := state.pop("connection_request", None):
                # A text reply never acts as OAuth consent. Invalidate the old callback.
                state.pop("connection_action", None)
                state.pop("question", None)
                run.context = {**run.context, "drive_access": {
                    k: v for k, v in run.context.get("drive_access", {}).items()
                    if k != pending["provider"]
                }}
            # A later clarification supplements rather than erases earlier
            # user choices. Keep only authenticated answers to this task.
            if run.conversation_id and state.get("answer"):
                state["prior_answers"] = [
                    *state.get("prior_answers", []), state["answer"][:1000],
                ][-6:]
            task.state = {**state, "answer": data.message}
            if deciding(run, task):
                # The user just clarified the deliverable. Never unlock an
                # approved plan, a fixed file requirement or a quote-only cap.
                intent = task.state.pop("turn_intent", None)
                previous = task.state.pop("goals", None)
                search = task.state.pop("search_targets", None)
                if search is not None:
                    task.state["previous_search"] = search
                    task.state.pop("search_no_match", None)
                    # The user may now be asking about a different subject of
                    # the same kind. Keep locators, never stale search credit.
                    for key in ("search_attempts", "search_errors", "web_previews", "web_document"):
                        task.state.pop(key, None)
                    if task.state.get("web_sources"):
                        task.state["web_sources"] = [
                            {k: v for k, v in source.items()
                             if k not in ("read", "viewed", "searched", "cited")}
                            for source in task.state["web_sources"]
                        ]
                if previous or intent or search:
                    # Only an authenticated reply at a waiting-input boundary
                    # can reopen the goals. Preserve them as context, not grants.
                    task.state["previous_goals"] = previous or []
                    task.state["previous_intent"] = intent
                    task.state["goal_revision"] = task.state.get("goal_revision", 0) + 1
                    task.state.pop("media_quote", None)
            task.status = "queued"
        run.status = "queued"
    elif data.action == "recheck_media":
        from app.modules.harness.validation_stage import recheck_clip

        recheck_clip(db, run, rows)
    elif data.action == "resume_receipt":
        from app.models.generation import GenerationJob
        from app.modules.harness.plan_contracts import CONTRACT_VERSION, snapshot
        from app.modules.harness.recovery_tools import resume_problem
        from app.modules.tools.capabilities import get_capability

        task = next(t for t in rows if t.id == data.task_ids[0])
        if task.status != "failed" or run.status == "canceled":
            raise Conflict(msg('harness.onlyFailedStepsCanReceiveTheExistingResultsAgain'))
        job_id = task.state.get("waiting_job_id")
        job = db.get(GenerationJob, uuid.UUID(job_id)) if job_id else None
        if not job or (
            str(job.input_snapshot.get("harness_origin", {}).get("run_id")) != str(run.id)
        ):
            raise Conflict(msg('harness.theProductionTaskSubmissionDoesNotIncludeARecord'))
        problem = resume_problem(job)
        if problem:
            raise Conflict(problem)
        if task.state.get("receipt_retries", 0) >= run.policy.get("max_retries", 2):
            raise Conflict(msg('harness.receptionHasReachedTheLimitForThisTaskPleaseCheck'))
        capability = get_capability("media.resume_receipt")
        frozen = copy.deepcopy(task.state.get("contract") or task.specification.get("contract", {}))
        frozen["contract_version"] = CONTRACT_VERSION
        frozen.setdefault("tool_contracts", {})["media.resume_receipt"] = snapshot(capability)
        task.state = {
            **task.state,
            "contract": frozen,
            "receipt_retries": task.state.get("receipt_retries", 0) + 1,
            "authorized_receipt_job_id": str(job.id),
            "pending_action": {
                "kind": "tool",
                "tool": "media.resume_receipt",
                "arguments": {"job_id": str(job.id)},
                "message": "继续接收已提交任务的结果，不发起新的生成",
            },
        }
        task.status, task.error = "queued", {}
        run.status = "queued"
        if not was_paused:
            run.error = {}
    elif data.action == "retry":
        from app.modules.harness.retry import blocked_generation_actions
        from app.modules.harness.turn_intent import reopen_legacy_turn

        if run.status in {"canceled", "succeeded", "superseded"}:
            raise Conflict(msg('harness.theCompletedProductionTaskCannotBeRetried'))
        targets = [
            t for t in rows if t.status == "failed" and (not data.task_ids or t.id in data.task_ids)
        ]
        if not targets:
            raise Conflict(msg('harness.thereAreNoRetryableFailuresWhenTheSubmissionResult'))
        frozen_actions = blocked_generation_actions(db, run, targets)
        for task in targets:
            frozen = frozen_actions.get(task.id)
            if frozen is None and (
                task.error.get("code") == "QUOTA_EXCEEDED"
                or task.error.get("retryable") is not True
            ):
                raise Conflict(msg('harness.thisStepCannotBeRetriedDirectlyItIsNecessary'))
            if task.state.get("retries", 0) >= run.policy["max_retries"]:
                raise Conflict(msg('harness.thisStepHasReachedTheMaximumNumberOfRetries'))
        for task in targets:
            if len(rows) == 1:
                reopen_legacy_turn(db, run, task)
            task.state = {
                **{k: v for k, v in task.state.items()
                   if k not in {"model_service_retries", "retry_after"}},
                "retries": task.state.get("retries", 0) + 1,
                "decision_retries": 0,
            }
            if task.id in frozen_actions:
                from app.modules.harness.checkpoint import bind_retry

                task.state = bind_retry(task.state, frozen_actions[task.id])
            task.status, task.error = "queued", {}
        run.status = "queued"
        if not was_paused:
            run.error = {}
    elif data.action == "revise_cut":
        from app.modules.harness import assembly

        task, attempt = _waiting_review(db, rows, data)
        updated = assembly.revised_proposal(db, ctx, run, task, attempt, data.cut)
        # The previous attempt stays immutable. Queue a server-bound dry run,
        # which assigns a distinct review ID and cannot authorize a render.
        task.state = {
            **{k: v for k, v in task.state.items() if k not in {"review", "review_id"}},
            "pending_action": updated,
        }
        task.status, run.status = "queued", "queued"
    elif data.action in {"approve_tool", "reject_tool"}:
        task, attempt = _waiting_review(db, rows, data)
        result = {"decision": data.action, "message": data.message}
        if data.action == "approve_tool":
            proposal = attempt.result["review"]
            # Paid submissions use media.generate's persistent authorization ledger.
            # Do not let a legacy proposal create a second ungoverned submission path.
            from app.modules.harness.authoring import chat_reviews
            from app.modules.harness.plan_contracts import assert_frozen_tool, task_context

            if proposal["tool"] not in chat_reviews():
                raise Conflict(msg('harness.thisProposalNeedsToBeProcessedInTheCorresponding'))
            from app.modules.tools.registry import apply_review

            if run.context.get("guidance_pending") or run.status == "paused":
                raise Conflict(msg("authoring.pending"))
            if "candidate" not in run.policy["effects"]:
                raise Forbidden(msg('harness.theProductionPlanIncludesUnauthorizedActions'))
            context = task_context(run, task)
            context.input_context["approval_key"] = str(data.review_id)
            frozen = task.state.get("contract") or task.specification.get("contract", {})
            current = assert_frozen_tool(proposal["tool"], frozen, ctx=ctx, context=context)
            if proposal.get("version") != current.version:
                raise Conflict(msg("harness.theToolVersionOrExecutionContractHasChangedConfirm"))
            if task.state.get("outline", {}).get("assembly"):
                from app.modules.harness import assembly

                assembly.check_stages(ctx, run, task)
            result["applied"] = apply_review(db, ctx, context, proposal)
            from fastapi.encoders import jsonable_encoder

            result = jsonable_encoder(result)
        from app.modules.harness import review_history

        # The signed-off proposal stays in the original attempt for audit.
        review = attempt.result["review"]
        task.state = {
            **{k: v for k, v in task.state.items() if k not in {"review", "review_id"}},
            "review_decision": {
                **result, "tool": review["tool"], "review_id": str(data.review_id),
            },
            "reviewed_actions": review_history.updated(task.state, review, data.action),
        }
        from app.modules.harness.checkpoint import snapshot

        checkpoint = snapshot(task.state)
        if checkpoint:
            # The action log should distinguish a proposal from the recorded decision.
            outcome = "approved" if data.action == "approve_tool" else "declined"
            recent = [
                {**item, "outcome": outcome} if item["attempt_id"] == str(data.review_id) else item
                for item in checkpoint["recent"]
            ]
            task.state = {**task.state, "agent_checkpoint": {**checkpoint, "recent": recent}}
        from app.modules.harness.library_import import IMPORT

        importing = data.action == "approve_tool" and attempt.result["review"]["tool"] == IMPORT
        if importing:
            resource, = result["applied"]["resources"]
            task.state = {**task.state, "waiting_import_id": resource["id"]}
        elif saved := result.get("applied", {}).get("resources"):
            from app.modules.harness import file_pins, saved_resources

            file_pins.record_save(db, ctx, run, task, review, saved)
            task.state = saved_resources.record(db, run, task.id, task.state, saved)
            if task.kind == "tool":
                result = {**result, **saved_resources.handoff(task.state)}
        if (
            data.action == "approve_tool"
            and attempt.result["review"]["tool"] == "sandbox.run"
        ):
            task.state = {
                **task.state, "sandbox_execution_id": result["applied"]["sandbox_execution_id"]
            }
        task.status = (
            "waiting_import"
            if importing
            else "queued"
            if task.kind == "agent" or task.state.get("sandbox_execution_id")
            else "succeeded"
            if data.action == "approve_tool"
            else "failed"
        )
        if task.state.get("outline"):
            from app.core.localization import label_ref
            from app.modules.harness import outline

            if data.action == "approve_tool":
                task.state = outline.confirm(db, ctx, task.state, review)
            else:
                # A refusal cannot trigger the next step, a fresh proposal,
                # or a paid action. Wait for new user input on this stage.
                task.status = "waiting_input"
                task.state = {
                    **task.state, "question": label_ref("conversation.outlineDeclined"),
                }
        task.result = result
        run.status = "queued"
    elif data.action == "steer":
        if run.status == "canceled":
            raise Conflict(msg('harness.theTaskThatHasBeenCanceledCannotBeContinued'))
        # Replace each affected boundary independently. A delegated task has one
        # parent and one grant; joining distinct branches into a root coordinator
        # would silently widen its scope and corrupt both parents' child lists.
        active = [t for t in rows if t.status != "superseded"]
        active_ids = {t.id for t in active}
        if data.task_ids and not set(data.task_ids) <= active_ids:
            raise Conflict(msg('harness.theSelectedStepHasBeenReplacedPleaseSelectThe'))
        affected = affected_tasks(active, data.task_ids or list(active_ids))
        by_id = {t.id: t for t in active}
        while True:
            # An ancestor's aggregate becomes stale when any descendant changes.
            # Re-run that aggregation while retaining siblings, and invalidate
            # consumers of its output exactly as consumers of a direct edit.
            ancestors = set()
            for task_id in affected:
                parent_id = by_id[task_id].parent_id
                while parent_id in by_id:
                    ancestors.add(parent_id)
                    parent_id = by_id[parent_id].parent_id
            consumers = {
                t.id for t in active if any(uuid.UUID(d) in ancestors for d in t.dependencies)
            }
            expanded = affected_tasks(active, affected | consumers)
            if expanded == affected:
                break
            affected = expanded
        aggregators = ancestors - affected
        from app.modules.harness.transcription_wait import cancel_owned

        cancel_owned(db, run, affected | aggregators)
        boundaries = [t for t in active if t.id in affected and t.parent_id not in affected]
        if not boundaries:
            raise Conflict(msg('harness.thereIsNoCurrentStepToAdjust'))
        if len(rows) + len(boundaries) > run.policy["max_tasks"]:
            raise Conflict(msg('harness.theNumberOfProductionTasksHasReachedTheLimit'))
        # Only the replacement boundaries, their descendants and affected
        # parents need prior state. Unrelated payloads stay in PostgreSQL.
        if run.context.get("graph_size", 256) > 4:
            db.scalars(
                select(ProductionTask)
                .where(
                    ProductionTask.run_id == run.id,
                    ProductionTask.id.in_(affected | aggregators),
                )
                .options(load_only(
                    ProductionTask.state, ProductionTask.specification,
                    ProductionTask.plan_position, ProductionTask.goal,
                ))
                .execution_options(populate_existing=True)
            ).all()
        owners = {}
        for task_id in affected:
            owner = by_id[task_id]
            while owner.parent_id in affected:
                owner = by_id[owner.parent_id]
            owners[task_id] = owner.id
        parent_children = {
            t.parent_id: copy.deepcopy(by_id[t.parent_id].state.get("children", []))
            for t in boundaries
            if t.parent_id
        }
        for task in rows:
            if task.id in affected and task.status != "superseded":
                task.model_preview = None
                task.interrupted_preview = None
                task.status, task.lease_token, task.lease_expires_at = "superseded", None, None
        run.revision += 1
        replacements = {}
        proposals = []
        for index, original in enumerate(boundaries):
            parent = by_id.get(original.parent_id)
            prior = original.specification
            key = f"revision_{run.revision}_{index}"
            # Full source goals and user text remain in immutable tasks/events;
            # the bounded replan instruction is only a navigation summary.
            goal = (
                f"原制作目标：{run.goal[:500]}\n原步骤目标：{original.goal[:1000]}\n"
                f"用户本次指导：{data.message[:6000]}\n"
                "只重新规划此替代边界，保留未受影响的成果；完整指导见用户事件。"
            )
            tool_names = list(
                dict.fromkeys(
                    [*prior.get("tools", []), *([prior["tool"]] if prior.get("tool") else [])]
                )
            )
            proposal = schemas.Plan(
                summary=data.message[:4000],
                tasks=[
                    schemas.TaskSpec(
                        key=key,
                        goal=goal,
                        role="coordinator",
                        tools=tool_names,
                        scope=prior.get("scope"),
                        allowed_tools=prior.get("allowed_tools"),
                        references=prior.get("references", []),
                        expected_output=prior.get("expected_output", "reply"),
                        output_requirements=prior.get("output_requirements", {}),
                        quality_requirements=prior.get("quality_requirements", {}),
                    )
                ],
            )
            proposals.append((proposal, parent))
        inserted = _accept_plans(db, run, proposals, current=rows, ctx=ctx)
        for original, replacement in zip(boundaries, inserted, strict=True):
            prior = original.specification
            tool_names = replacement.specification["tools"]
            replacement.key = replacement.specification["key"]
            replacement.plan_position = original.plan_position
            replaced = sorted((v for v in affected if owners[v] == original.id), key=str)
            state = {
                **replacement.state,
                "replaces": [str(v) for v in replaced],
                "loaded_tools": list(
                    dict.fromkeys([*tool_names, *original.state.get("loaded_tools", [])])
                ),
            }
            # Steering changes intent, never the previously read tool contract.
            frozen = original.state.get("contract") or prior.get("contract")
            if frozen:
                state["contract"] = copy.deepcopy(frozen)
            if original.state.get("approved_file_versions"):
                state["approved_file_versions"] = original.state["approved_file_versions"]
            reads = copy.deepcopy(state.get("read_preconditions", []))
            for old_id in replaced:
                for read in by_id[old_id].state.get("read_preconditions", []):
                    if read not in reads:
                        reads.append(read)
            if reads:
                state["read_preconditions"] = reads
            if original.state.get("plan_grant"):
                state["plan_grant"] = original.state["plan_grant"]
            # A replacement agent must not inherit a new charge from its
            # parent or turn a confirmed fixed job into an open-ended grant.
            state.pop("generation_grant", None)
            if original.kind == "agent" and original.state.get("generation_grant"):
                state["generation_grant"] = original.state["generation_grant"]
            replacement.state = state
            replacements[original.id] = replacement
        for original in boundaries:
            replacement = replacements[original.id]
            dependencies = []
            for old_id, owner_id in owners.items():
                if owner_id != original.id:
                    continue
                for dependency in by_id[old_id].dependencies:
                    target = uuid.UUID(dependency)
                    if target in owners:
                        target = replacements[owners[target]].id
                    if target != replacement.id and str(target) not in dependencies:
                        dependencies.append(str(target))
            replacement.dependencies = dependencies
        for parent_id, children in parent_children.items():
            parent = by_id[parent_id]
            parent.state = {
                **parent.state,
                "children": [
                    str(replacements[uuid.UUID(c)].id) if uuid.UUID(c) in replacements else c
                    for c in children
                ],
            }
            parent.status = "waiting_children"
        for parent_id in aggregators:
            parent = by_id[parent_id]
            # A previously decided action/validation cannot survive a changed
            # child result. Durable old attempts and artifacts remain available.
            parent.state = {
                key: value
                for key, value in parent.state.items()
                if key
                in {
                    "children",
                    "plan_grant",
                    "generation_grant",
                    "approved_media_plans",
                    "read_preconditions",
                    "approved_file_versions",
                    "contract",
                    "loaded_tools",
                    "replaces",
                }
            }
            parent.state = {**parent.state, "evidence_invalid_before": now().isoformat()}
            parent.model_preview = None
            parent.interrupted_preview = None
            parent.status, parent.lease_token, parent.lease_expires_at = (
                "waiting_children",
                None,
                None,
            )
            parent.error = {}
        stage_control.remember(run, data, affected, aggregators)
        run.status, run.plan, run.result = "queued", {}, {}
    if data.action != "steer":
        run.revision += 1
    if run.context.get("automation") and data.action in {"steer", "update_limits", "retry"}:
        run.context = {**run.context, "automation_revoked": True}
    if was_paused and run.status != "paused" and data.action not in {"resume", "cancel", "pause"}:
        run.context = {**run.context, "resume_status": run.status}
        run.status = "paused"
    # A closed run may record several edits before it can make progress.
    # Avoid creating an empty Temporal history for every unrelated change.
    defer_wake = (
        run.orchestrator == "temporal" and run.status == "failed" and data.action == "update_limits"
    )
    event(
        db,
        run,
        f"user.{data.action}",
        {"request": data.model_dump(mode="json"), **(
            {"origin": origin or "run_control"} if data.action == "cancel" else {}
        )},
        actor_id=ctx.user.id,
        request_key=data.request_key,
        notify=not defer_wake,
    )
    db.flush()
    # A new plan or steer introduces tasks outside the original snapshot.
    reconcile(db, run, None if data.action in {"approve_plan", "steer"} else rows)
    if defer_wake and run.status not in TERMINAL:
        from app.modules.harness.wake import enqueue

        enqueue(db, run)


def _graph_rows(db, run, *, maintenance=False, control=None, wait_hints=None, lease_cutoff=None):
    """Read compact scheduling metadata, then fetch only the states needed in this pass."""
    refresh = maintenance or control is not None
    if run.context.get("graph_size", 256) <= 4:
        return tasks(db, run, refresh=refresh)
    slim = (
        ProductionTask.id, ProductionTask.run_id, ProductionTask.parent_id,
        ProductionTask.key, ProductionTask.role, ProductionTask.kind, ProductionTask.revision,
        ProductionTask.status, ProductionTask.attempts, ProductionTask.dependencies,
        ProductionTask.lease_token, ProductionTask.lease_expires_at,
    )
    query = (
        select(ProductionTask)
        .where(ProductionTask.run_id == run.id)
        .order_by(*task_order())
        .options(load_only(*slim))
        .execution_options(populate_existing=refresh)
    )
    compact = (
        wait_hints is not None and maintenance
        and not run.context.get("canvas_batches") and not run.context.get("guidance_pending")
    )
    if compact:
        rows = []
        for task, metadata in db.execute(with_hints(query, include_waits=True)):
            rows.append(task)
            if metadata is not None:
                wait_hints[task.id] = metadata
    else:
        rows = list(db.scalars(query))
    action = control.action if control else None
    if action == "steer":
        return rows  # Hydrate after computing the affected dependency closure.
    states = {"waiting_children", "blocked", "waiting_plan"}
    targeted = {
        "approve_tool": "waiting_review", "reject_tool": "waiting_review",
        "revise_cut": "waiting_review",
        "resume_receipt": "failed", "retry": "failed", "reply": "waiting_input",
        "update_limits": "failed",
    }.get(action)
    selected = set(control.task_ids) if control and action != "update_limits" else set()
    if maintenance:
        states.update({
            "waiting_job", "validating_job", "queued", "waiting_candidate",
            "waiting_transcription", "waiting_import", "uncertain", "running",
        })
    if compact:
        states.difference_update({"waiting_job", "queued", "validating_job", "running"})
    check_at = (lease_cutoff or now()) if compact else None
    pending = run.context.get("guidance_pending")
    active = [
        t.id for t in rows
        if t.status in states or (pending and t.role == "impact")
        or (not t.parent_id and (
            action in {"pause_after_stage", "clear_stage_pause", "revise_stage"}
            or run.context.get("stage_pause")
        ))
        or (compact and t.status == "running" and (
            not t.lease_expires_at or t.lease_expires_at <= check_at
        ))
        or (t.status == targeted and (not selected or t.id in selected))
    ]
    if active:
        fields = [ProductionTask.state, ProductionTask.error]
        if action in {
            "approve_tool", "reject_tool", "revise_cut", "resume_receipt", "approve_plan",
        } or (
            maintenance and any(t.status == "waiting_transcription" for t in rows)
        ):
            fields.append(ProductionTask.specification)
        db.scalars(
            select(ProductionTask)
            .where(ProductionTask.run_id == run.id, ProductionTask.id.in_(active))
            .options(load_only(*fields))
            .execution_options(populate_existing=refresh)
        ).all()
    return rows


def _load_results(db, run, rows, *, include_specs=False):
    from sqlalchemy import inspect

    fields = [ProductionTask.result]
    if include_specs:
        fields.append(ProductionTask.specification)
    pending = [t.id for t in rows if any(f.key in inspect(t).unloaded for f in fields)]
    if pending:
        db.scalars(
            select(ProductionTask)
            .where(ProductionTask.run_id == run.id, ProductionTask.id.in_(pending))
            .options(load_only(*fields))
        ).all()


def reconcile(db, run, rows=None):
    if rows is None:
        rows = _graph_rows(db, run)
    _reconcile(db, run, rows)
    if run.context.get("canvas_batches"):
        from app.modules.harness.canvas_plan import sync

        sync(db, run, rows)


def _reconcile(db, run, rows):
    by_id = {str(t.id): t for t in rows}
    aggregations = []
    for task in rows:
        if task.status in {"waiting_children", "blocked"} and task.state.get("children"):
            children = [by_id[k] for k in task.state.get("children", [])]
            if children and all(c.status == "succeeded" for c in children):
                aggregations.append((task, children))
                task.status = "queued"
            elif any(c.status in {"failed", "superseded", "canceled"} for c in children):
                task.status = "blocked"
        elif task.status == "queued" and any(
            by_id[d].status in {"failed", "superseded", "canceled"} for d in task.dependencies
        ):
            task.status = "blocked"
        elif (
            task.status == "blocked"
            and task.dependencies
            and all(by_id[d].status == "succeeded" for d in task.dependencies)
        ):
            task.status = "queued"
    if aggregations:
        from app.modules.harness.checkpoint import compact_result

        _load_results(
            db, run, (c for _, children in aggregations for c in children),
            include_specs=any(t.state.get("outline", {}).get("joining_images")
                              for t, _ in aggregations),
        )
        for task, children in aggregations:
            task.state = {
                **task.state,
                "child_results": [
                    {"id": str(c.id), "result": compact_result(c.result)} for c in children
                ],
            }
            if task.state.get("outline", {}).get("joining_images"):
                from app.modules.harness import director

                try:
                    task.state = director.join_images(task.state, children)
                except Conflict as exc:
                    task.status = "failed"
                    task.error = {
                        "code": "DESIGN_UNAVAILABLE", **error_fields(exc.message),
                        "retryable": False,
                    }
            elif (task.state.get("outline") or task.state).get("batch_target"):
                from app.modules.harness import batch_delivery

                task.state = batch_delivery.join(task.state, children)
            elif task.state.get("outline", {}).get("joining"):
                from app.core.errors import CapabilityUnsupported
                from app.modules.harness import assembly

                try:
                    task.state = assembly.join(task.state, children)
                except (Conflict, CapabilityUnsupported) as exc:
                    # Never roll back a good final child because a composite
                    # cannot be built. Do not resubmit that paid child either.
                    task.status = "failed"
                    task.error = {
                        "code": "ASSEMBLY_UNAVAILABLE", **error_fields(exc.message),
                        "retryable": False,
                    }
    if run.context.get("stage_pause"):
        from app.modules.harness.stage_control import at_boundary

        at_boundary(db, run, rows)
    if run.status in {"paused", "canceled", "needs_plan_approval"}:
        return
    if run.context.get("guidance_pending"):
        impact = next(
            (
                t for t in rows
                if t.role == "impact"
                and t.state.get("guidance_id") == run.context["guidance_pending"]
            ),
            None,
        )
        run.status = (
            "running" if impact and impact.status in {"queued", "running"} else "needs_attention"
        )
        return
    pending_plan = next(
        (t for t in rows if t.status == "waiting_plan" and t.state.get("pending_plan")), None
    )
    if pending_plan:
        run.status, run.plan = "needs_plan_approval", pending_plan.state["pending_plan"]
        run.context = {**run.context, "pending_plan_task_id": str(pending_plan.id)}
        return
    active = [t for t in rows if t.status != "superseded"]
    if active and all(t.status == "succeeded" for t in active):
        _load_results(db, run, (t for t in active if not t.parent_id))
        run.status = "succeeded"
        run.result = {
            **run.result,
            "tasks": [{"id": str(t.id), "result": t.result} for t in active if not t.parent_id],
        }
    elif any(
        (
            t.status in {
                "running", "waiting_job", "validating_job",
                "waiting_transcription", "waiting_import",
            }
            or (
                t.status == "queued" and all(by_id[d].status == "succeeded" for d in t.dependencies)
            )
        )
        for t in active
    ):
        run.status = "running"
    elif any(
        t.status in {"waiting_input", "waiting_review", "waiting_candidate", "uncertain"}
        for t in active
    ):
        run.status = "needs_attention"
    elif any(t.status in {"failed", "blocked"} for t in active):
        run.status = "failed"


def _locked_run(db, run_id, *, skip_locked, orchestrator):
    """Authorize after acquiring the run lock, including for delayed activity tickets."""
    db.flush()
    query = select(ProductionRun).where(
        ProductionRun.id == run_id, ProductionRun.orchestrator == orchestrator
    )
    if orchestrator == "temporal":
        query = query.where(ProductionRun.temporal_target == settings.temporal_target)
    run = db.scalar(
        query.with_for_update(skip_locked=skip_locked)
        .execution_options(populate_existing=True)
    )
    if not run or run.status in TERMINAL:
        return run, None
    if (
        run.context.get("format_version", 1) != 1
        or run.context.get("kernel_protocol_version", 1) != 1
    ):
        code = "FORMAT_VERSION_UNSUPPORTED"
        if run.status != "paused" or run.error.get("code") != code:
            run.status = "paused"
            run.error = {
                "code": code, **error_fields(msg("worker.FORMAT_VERSION_UNSUPPORTED.migration")),
            }
            event(db, run, "run.unsupported_format", {"code": code})
            publish_transition(db, run)
        return run, None
    return run, execution_context(db, run)


def maintain(db, run_id, *, skip_locked=False, orchestrator="local", wait_hints=None):
    """Lock and reconcile once, sharing the exact same state machine across schedulers."""
    run, ctx = _locked_run(db, run_id, skip_locked=skip_locked, orchestrator=orchestrator)
    if ctx is None:
        return run, []
    from app.modules.harness.job_wait import poll_waiting, recover_uncertain

    before = (run.status, run.event_sequence)
    # Use one cutoff. A lease expiring during projection is picked up next pass.
    lease_cutoff = now()
    rows = _graph_rows(
        db, run, maintenance=True, wait_hints=wait_hints, lease_cutoff=lease_cutoff
    )
    if any(t.status == "uncertain" for t in rows):
        recover_uncertain(db, run, rows=rows, ctx=ctx)
    expired = [
        task
        for task in rows
        if task.status == "running"
        and (not task.lease_expires_at or task.lease_expires_at <= lease_cutoff)
    ]
    if expired:
        tokens = {t.lease_token for t in expired}
        attempts = {
            (a.task_id, a.lease_token): a
            for a in db.scalars(
                select(ProductionAttempt).where(
                    ProductionAttempt.task_id.in_([t.id for t in expired]),
                    ProductionAttempt.lease_token.in_(tokens),
                )
            )
        }
    for task in expired:
        attempt = attempts.get((task.id, task.lease_token))
        if attempt:
            from app.modules.harness.resources import record_elapsed

            record_elapsed(attempt, task.lease_expires_at, run=run)
        # An expired lease is not proof that an external call never happened.
        _interrupt_preview(task)
        task.status, task.lease_token = "uncertain", None
        task.error = {
            "code": "LEASE_EXPIRED",
            **error_fields(msg("worker.LEASE_EXPIRED.interrupted")),
            "retryable": False,
        }
        event(db, run, "task.uncertain", {"task_id": str(task.id)})
    db.flush()
    if orchestrator == "temporal" and expired:
        # A parked workflow may not be inspected again for minutes. Safe phases
        # can be recovered now while unknown external effects remain uncertain.
        recover_uncertain(db, run, rows=expired, ctx=ctx)
    poll_waiting(db, run, rows=rows, ctx=ctx, wait_hints=wait_hints)
    from app.modules.harness import transcription_wait

    if any(t.status == "uncertain" for t in rows):
        transcription_wait.recover_uncertain(db, run, rows=rows, ctx=ctx)
    if any(t.status == "waiting_transcription" for t in rows):
        transcription_wait.poll_waiting(db, run, rows=rows, ctx=ctx)
    if any(t.status == "waiting_import" for t in rows):
        from app.modules.harness.library_import import reconcile as reconcile_imports

        reconcile_imports(db, ctx, run, rows)
    from app.modules.harness.candidate_wait import reconcile as reconcile_candidates

    if any(t.status == "waiting_candidate" for t in rows):
        reconcile_candidates(db, run, rows=rows)
    reconcile(db, run, rows)
    # Pollers flush their own receipts, clearing ORM dirty flags before returning.
    # Compare durable progress instead. Idle inspections never touch chat history.
    if before != (run.status, run.event_sequence):
        publish_transition(db, run)
    return run, rows


def _admission_rows(db, run):
    """Temporal inspection owns reconciliation. Re-read the live graph for each claim
    but do not copy other tasks' prompts, receipts, checkpoints or large documents.
    """
    t = ProductionTask
    rows, hints = [], {}
    for task, data in db.execute(
        with_hints(select(t), include_waits=False)
        .where(t.run_id == run.id)
        .order_by(*task_order())
        .options(load_only(
            t.id, t.run_id, t.role, t.status, t.revision, t.dependencies,
            t.attempts, t.lease_token, t.lease_expires_at,
        ))
        .execution_options(populate_existing=True)
    ):
        rows.append(task)
        hints[task.id] = data or {}
    return rows, hints


def dispatchable(run, rows, *, hints=None):
    """Preview only. The worker must recheck admission under the run lock at execution."""
    from app.modules.harness import guidance

    impact_pending = guidance.pending(run)
    was_paused = run.status == "paused"
    if was_paused and (
        run.error.get("code") in resources.DISPATCH_STOPS
        or run.context.get("awaiting_model_resume")
    ):
        # Manual pauses allow a read-only guidance lane. An automatic stop
        # must also park that lane, or every inspection retries a denied claim.
        return []
    if run.status not in {"queued", "running"} and not (impact_pending and was_paused):
        return []
    if not any(t.status in {"queued", "validating_job"} for t in rows):
        return []
    running = sum(t.status == "running" for t in rows)
    if not impact_pending and running >= run.policy["max_parallel"]:
        return []
    completed = {str(t.id) for t in rows if t.status == "succeeded"}
    pending_count = running + sum(t.status in {"waiting_job", "validating_job"} for t in rows)

    def metadata(task):
        # A child can become ready during reconciliation. It has fresh state
        # and was not queued when the original projection was read.
        return hints[task.id] if hints is not None and task.id in hints else task.state

    check_capacity = any(
        t.status in {"queued", "validating_job"} and metadata(t).get("waiting_capacity")
        for t in rows
    )
    available = resources.summary(run) if check_capacity else {}
    timestamp = now().timestamp()

    def ready(task):
        waiting = metadata(task).get("waiting_capacity", {})
        if waiting:
            pending = pending_count > int(task.status == "validating_job")
            if pending and any(
                amount > available[unit]["remaining"] for unit, amount in waiting.items()
            ):
                return False
        return metadata(task).get("retry_after", 0) <= timestamp

    slots = 1 if impact_pending else run.policy["max_parallel"] - running
    # Let one locked claim record the stop after the final in-flight attempt.
    # Avoid scheduling a fan-out of actions which cannot claim a ticket.
    remaining = run.policy.get("max_total_actions", 240) - sum(t.attempts for t in rows)
    slots = min(slots, max(0 if running else 1, remaining))
    return [
        t
        # Display replacements in their original position, but don't let a
        # succession of new revisions jump ahead of already waiting siblings.
        for t in sorted(rows, key=lambda row: row.revision)
        if t.status in {"queued", "validating_job"}
        and ready(t)
        and set(t.dependencies) <= completed
        and (not impact_pending or guidance.is_impact(t))
    ][:slots]


def claim(
    db, run_id, *, lease_seconds=180, skip_locked=False, allow_dispatch=True, orchestrator="local",
    inspected=False,
):
    if inspected and orchestrator == "temporal" and allow_dispatch:
        run, ctx = _locked_run(db, run_id, skip_locked=skip_locked, orchestrator=orchestrator)
        if ctx is None:
            return None
        rows, hints = _admission_rows(db, run)
        current = now()
        if any(
            t.status == "running" and (not t.lease_expires_at or t.lease_expires_at <= current)
            for t in rows
        ):
            # Refuse to claim across a lost lease. An unclaimed activity asks
            # the coordinator to inspect, recover and charge elapsed time first.
            return None
    else:
        hints = {}
        run, rows = maintain(
            db, run_id, skip_locked=skip_locked, orchestrator=orchestrator, wait_hints=hints
        )
    if not run or not allow_dispatch or not (ready := dispatchable(run, rows, hints=hints)):
        return None
    was_paused = run.status == "paused"
    task = ready[0]
    running = any(t.status == "running" for t in rows)
    if stop := resources.execution_stop(db, run, rows):
        if running:
            return None
        run.context = {**run.context, "resume_status": "queued"}
        run.status, run.error = "paused", {"code": stop[0], **error_fields(stop[1])}
        event(db, run, "run.execution_limit", run.error)
        if run.context.get("canvas_batches"):
            reconcile(db, run, None if hints else rows)
        publish_transition(db, run)
        return None
    if not resources.capacity(db, run):
        return None
    if task.attempts >= run.policy["max_actions"]:
        task.status, task.error = (
            "failed",
            {
                "code": "ACTION_LIMIT",
                **error_fields(msg("worker.ACTION_LIMIT.reached")),
                "retryable": False,
            },
        )
        event(db, run, "task.execution_limit", {"task_id": str(task.id), **task.error})
        reconcile(db, run)
        publish_transition(db, run)
        return None
    # Reconciliation may have unblocked a task outside the initial queue projection.
    metadata = hints[task.id] if task.id in hints else task.state
    if "retry_after" in metadata:
        task.error = {}
    if "waiting_capacity" in metadata:
        task.state = {k: v for k, v in task.state.items() if k != "waiting_capacity"}
    token = uuid.uuid4()
    # Use one lease clock. PostgreSQL now() is the transaction start, which
    # would charge the time spent waiting for the run lock to this activity.
    started = now()
    task.model_preview = None
    task.status, task.lease_token, task.lease_expires_at = (
        "running",
        token,
        started + timedelta(seconds=lease_seconds),
    )
    task.attempts += 1
    attempt = ProductionAttempt(
        task_id=task.id,
        created_at=started,
        updated_at=started,
        number=task.attempts,
        lease_token=token,
        operation={"phase": "claimed"},
        result={},
        error={},
    )
    db.add(attempt)
    run.status = "paused" if was_paused else "running"
    event(db, run, "task.started", {"task_id": str(task.id), "attempt": task.attempts})
    db.flush()
    return {
        "run_id": str(run.id),
        "task_id": str(task.id),
        "attempt_id": str(attempt.id),
        "lease_token": str(token),
        "reference_origin": run.context.get("reference_origin", ""),
    }


@dataclass(frozen=True, slots=True)
class AttemptLock:
    """The exact writer transaction that read these rows after locking their run."""

    transaction: SessionTransaction
    run: ProductionRun
    task: ProductionTask
    attempt: ProductionAttempt

    def __iter__(self):
        return iter((self.run, self.task, self.attempt))

    def has_live_lease(self) -> bool:
        return (
            self.run.status not in TERMINAL
            and self.task.lease_token == self.attempt.lease_token
            and self.task.status == "running"
            and self.attempt.status == "started"
            and self.task.lease_expires_at is not None
            and self.task.lease_expires_at > now()
        )

    def matches(self, db, ticket):
        return (
            self.transaction is (db.get_nested_transaction() or db.get_transaction())
            and self.transaction.is_active
            and all(row in db for row in self)
            and self.run.id == uuid.UUID(ticket["run_id"])
            and self.task.id == uuid.UUID(ticket["task_id"])
            and self.attempt.id == uuid.UUID(ticket["attempt_id"])
            and self.attempt.lease_token == uuid.UUID(ticket["lease_token"])
            and self.run.id == self.task.run_id
            and self.task.id == self.attempt.task_id
        )


def lock_attempt(db, ticket):
    # All writers lock the run first. Read the child rows in a second statement,
    # after any previous writer commits, never from a worker's stale identity map.
    db.flush()
    run = db.scalar(
        select(ProductionRun)
        .where(ProductionRun.id == uuid.UUID(ticket["run_id"]))
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if not run:
        return None
    pair = db.execute(
        select(ProductionTask, ProductionAttempt)
        .join(ProductionAttempt, ProductionAttempt.task_id == ProductionTask.id)
        .where(
            ProductionTask.id == uuid.UUID(ticket["task_id"]),
            ProductionTask.run_id == run.id,
            ProductionAttempt.id == uuid.UUID(ticket["attempt_id"]),
            ProductionAttempt.lease_token == uuid.UUID(ticket["lease_token"]),
        )
        .execution_options(populate_existing=True)
    ).one_or_none()
    if not pair:
        return None
    return AttemptLock(db.get_nested_transaction() or db.get_transaction(), run, *pair)


def lock_active_attempt(db, ticket) -> AttemptLock | None:
    """Authorize a live worker before it begins or publishes detached work."""
    locked = lock_attempt(db, ticket)
    return locked if locked and locked.has_live_lease() else None


def renew_lease(db, ticket, *, lease_seconds=180):
    run_id = uuid.UUID(ticket["run_id"])
    if not db.scalar(
        select(ProductionRun.id)
        .where(ProductionRun.id == run_id, ProductionRun.status.not_in(TERMINAL))
        .with_for_update()
    ):
        return False
    current = now()
    valid_attempt = (
        select(ProductionAttempt.id)
        .where(
            ProductionAttempt.id == uuid.UUID(ticket["attempt_id"]),
            ProductionAttempt.task_id == ProductionTask.id,
            ProductionAttempt.lease_token == ProductionTask.lease_token,
            ProductionAttempt.status == "started",
        )
        .exists()
    )
    renewed = db.scalar(
        update(ProductionTask)
        .where(
            ProductionTask.run_id == run_id,
            ProductionTask.id == uuid.UUID(ticket["task_id"]),
            ProductionTask.status == "running",
            ProductionTask.lease_token == uuid.UUID(ticket["lease_token"]),
            ProductionTask.lease_expires_at > current,
            valid_attempt,
        )
        .values(lease_expires_at=current + timedelta(seconds=lease_seconds))
        .returning(ProductionTask.id)
        .execution_options(synchronize_session="fetch")
    )
    return renewed is not None


def finish_attempt(
    db, ticket, *, result=None, error=None, status="queued", state=None, locked=None,
):
    # A tool can commit its intent and release the lock for I/O. Reuse only
    # a lock from this transaction. Always recheck the live lease below.
    if locked is None or not locked.matches(db, ticket):
        locked = lock_attempt(db, ticket)
    if not locked:
        raise NotFound(msg('harness.executionCredentialNotFound'))
    run, task, attempt = locked
    if attempt.status != "started":
        return False
    from app.modules.harness.resources import record_elapsed

    record_elapsed(
        attempt,
        task.lease_expires_at if attempt.lease_token == task.lease_token else None,
        run=run,
    )
    if (
        task.status == "running"
        and task.lease_token == attempt.lease_token
        and (not task.lease_expires_at or task.lease_expires_at <= now())
    ):
        _interrupt_preview(task)
        task.status, task.lease_token = "uncertain", None
        task.error = {
            "code": "LEASE_EXPIRED",
            **error_fields(msg("worker.LEASE_EXPIRED.lateResult")),
            "retryable": False,
        }
    attempt.result, attempt.error = result or {}, error or {}
    if (
        run.status in TERMINAL
        or task.lease_token != attempt.lease_token
        or task.status != "running"
    ):
        attempt.status = "late_result"
        event(
            db, run, "attempt.late_result", {"task_id": str(task.id), "attempt_id": str(attempt.id)}
        )
        if run.status not in TERMINAL:
            reconcile(db, run)
            publish_transition(db, run)
        return False
    attempt.status = "failed" if error else "succeeded"
    if error and (error.get("model_retry") or error.get("code") == "PROVIDER_ERROR"):
        _interrupt_preview(task)
    else:
        task.model_preview = None
        if status == "succeeded":
            task.interrupted_preview = None
    task.status, task.lease_token, task.lease_expires_at = status, None, None
    task.result, task.error = result or {}, error or {}
    if state is not None:
        task.state = copy.deepcopy(state)
    event(
        db,
        run,
        "task.updated",
        {"task_id": str(task.id), "status": status, "attempt_id": str(attempt.id)},
    )
    db.flush()
    reconcile(db, run)
    publish_transition(db, run)
    return True
