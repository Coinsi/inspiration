import copy
import uuid

from sqlalchemy import select

from app.core import audit
from app.core.deps import current_project_context
from app.core.errors import Conflict, Forbidden, NotFound
from app.core.localization import msg
from app.core.permissions import require
from app.models.agent import AgentRun
from app.models.conversation import ConversationMessage
from app.models.identity import Project
from app.modules.agent import tools
from app.modules.assist.targets import get_adapter
from app.modules.generation import jobs

ACTIVE = ("queued", "thinking", "running", "waiting_review", "waiting_job", "paused")


def get_run(db, ctx, run_id, lock=False):
    q = select(AgentRun).where(AgentRun.id == run_id, AgentRun.project_id == ctx.project.id)
    if lock:
        q = q.with_for_update().execution_options(populate_existing=True)
    r = db.scalar(q)
    if not r:
        raise NotFound(msg('agent.theAgentTaskDoesNotExist'))
    linked = db.scalar(
        select(ConversationMessage.id)
        .where(
            ConversationMessage.execution_kind == "project_agent",
            ConversationMessage.execution_id == r.id,
        )
        .limit(1)
    )
    if linked and r.created_by != ctx.user.id:
        raise NotFound(msg('agent.theAgentTaskDoesNotExist'))
    return r


def owner(ctx, run):
    require(ctx.role, "agent.run")
    if (run.model_provider or "").startswith("personal_") and ctx.user.id != run.created_by:
        raise Forbidden(msg('agent.tasksThatUsePersonalModelServicesCanOnlyBeOperated'))
    if ctx.user.id != run.created_by and ctx.role.value not in ("admin", "director"):
        raise Forbidden(msg('agent.youCanOnlyOperateTheAgentTasksInitiatedBy'))


def context(db, run):
    ctx = current_project_context(db, run.project_id, run.created_by)
    if not ctx:
        raise Forbidden(msg('agent.theProjectOrInitiatorIsNoLongerAvailable'))
    require(ctx.role, "agent.run")
    return ctx


def out(r, detail=True):
    return {
        "id": r.id,
        "goal": r.goal,
        "engine": r.engine,
        "model_provider": r.model_provider,
        "status": r.status,
        "scope": r.scope,
        "skills": [
            {"id": s["id"], "name": s["name"], "revision": s["revision"]}
            for s in (r.skill_snapshot or [])
        ],
        "max_turns": r.max_turns,
        "turns": r.turns,
        "result": r.result,
        "error": r.error,
        "created_by": r.created_by,
        "created_at": r.created_at,
        **({"steps": r.steps} if detail else {}),
    }


def create(db, ctx, data):
    db.scalar(select(Project).where(Project.id == ctx.project.id).with_for_update())
    prior = db.scalar(
        select(AgentRun).where(
            AgentRun.project_id == ctx.project.id,
            AgentRun.created_by == ctx.user.id,
            AgentRun.request_key == data.request_key,
        )
    )
    if prior:
        prior_method = next((s for s in prior.skill_snapshot or [] if s.get("method_id")), None)
        if data.method or prior_method:
            if not (
                data.method
                and prior_method
                and prior_method["method_id"] == data.method.id
                and prior_method["revision"] == data.method.revision
                and prior.goal == data.goal
                and prior.engine == data.engine
                and prior.model_provider == data.model_provider
                and prior.max_turns == data.max_turns
                and prior.scope == [t.model_dump(mode="json") for t in data.scope]
            ):
                raise Conflict(msg("agent.requestKeyUsed"))
        return out(prior)
    if data.model_provider:
        from app.modules.generation.channels import selected_llm

        selected_llm(
            db, ctx.project.id, data.model_provider, user_id=ctx.user.id, for_request=False
        )
    for target in data.scope:
        adapter = get_adapter(target.target_type)
        obj, _ = adapter.read(db, ctx.project.id, target.target_id)
        if (
            data.method
            and data.method.id == "character-brief"
            and getattr(obj, "type", None) != "character"
        ):
            from app.core.errors import CapabilityUnsupported

            raise CapabilityUnsupported(msg("agent.characterAssetRequired"))
        require(ctx.role, adapter.edit_action)
    from app.modules.skill.service import snapshots

    if data.method:
        from app.modules.skill.methods import run_snapshot

        if data.skills or data.skill_versions:
            raise Conflict(msg("agent.pinnedMethodOnly"))
        selected_skills = [run_snapshot(data.method, data.scope)]
    elif data.skill_versions:
        from app.modules.skill.service import selected_versions

        if {s.id for s in data.skill_versions} != set(data.skills):
            raise Conflict(msg('agent.theSelectedSkillDoesNotMatchTheVersionPlease'))
        selected_skills = selected_versions(db, ctx.project.id, data.skill_versions, actor_id=ctx.user.id)
    else:
        selected_skills = snapshots(db, ctx, data.skills)
    r = AgentRun(
        project_id=ctx.project.id,
        created_by=ctx.user.id,
        request_key=data.request_key,
        goal=data.goal,
        engine=data.engine,
        model_provider=data.model_provider,
        scope=[t.model_dump(mode="json") for t in data.scope],
        skill_snapshot=selected_skills,
        max_turns=data.max_turns,
        turns=0,
        steps=[],
        status="queued",
    )
    db.add(r)
    db.flush()
    audit.record(
        db,
        action="agent.start",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="agent_run",
        target_id=r.id,
        detail={"max_turns": r.max_turns, "scope": r.scope},
    )
    return out(r)


def review(db, ctx, run_id, step_id, data):
    r = get_run(db, ctx, run_id, True)
    owner(ctx, r)
    steps = copy.deepcopy(r.steps)
    step = next((s for s in steps if s["id"] == step_id), None)
    if not step:
        raise NotFound(msg('agent.theStepDoesNotExist'))
    if step.get("decision"):
        if step["decision"] == data.action:
            return out(r)
        raise Conflict(msg('agent.thisProposalHasBeenFinalized'))
    if r.status != "waiting_review" or step["status"] != "review":
        raise Conflict(msg('agent.thisStepDoesNotRequireReview'))
    job = None
    if data.action == "approve":
        result = tools.apply_review(db, ctx, r, step)
        if step["tool"] == "generation.request":
            job = result
            job.input_snapshot = {
                **job.input_snapshot,
                "agent_origin": {"run_id": str(r.id), "step_id": step["id"]},
            }
            step.update(status="waiting", job_id=str(job.id))
            r.status = "waiting_job"
        else:
            step.update(status="succeeded", applied=result)
            r.status = "queued"
    else:
        step["status"] = "rejected"
        r.status = "queued"
    step.update(decision=data.action, decision_by=str(ctx.user.id), note=data.note)
    if r.engine == "external" and r.status == "queued":
        r.status = "succeeded" if data.action == "approve" else "canceled"
        r.result = "外部工具提议已处理"
    r.steps = steps
    r.error = None
    audit.record(
        db,
        action=f"agent.{data.action}",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="agent_run",
        target_id=r.id,
        detail={"step": step_id, "tool": step["tool"]},
    )
    db.flush()
    if job:
        jobs.dispatch(db, job)
    from app.modules.conversation.execution import publish

    publish(db, r)
    return out(r)


def control(db, ctx, run_id, data):
    r = get_run(db, ctx, run_id, True)
    owner(ctx, r)
    if data.action == "resume":
        from app.models.conversation import Conversation

        message = db.scalar(
            select(ConversationMessage).where(
                ConversationMessage.execution_kind == "project_agent",
                ConversationMessage.execution_id == r.id,
            )
        )
        if message:
            conversation = db.get(Conversation, message.conversation_id)
            newer = db.scalar(
                select(ConversationMessage.id)
                .where(
                    ConversationMessage.conversation_id == message.conversation_id,
                    ConversationMessage.ordinal > message.ordinal,
                )
                .limit(1)
            )
            if conversation.archived_at or newer:
                raise Conflict(msg('agent.theOldTasksOrArchivedConversationsCannotBeContinued'))
    if data.action == "pause":
        if r.status not in ("queued", "thinking", "running", "waiting_job"):
            raise Conflict(msg('agent.theCurrentTaskCannotBePaused'))
        r.status = "paused"
        r.claim_id = None
    elif data.action == "cancel":
        if r.status not in ACTIVE:
            raise Conflict(msg('agent.taskCompleted'))
        from app.models.generation import GenerationJob

        ids = set()
        for step in r.steps:
            if step.get("job_id"):
                try:
                    ids.add(uuid.UUID(str(step["job_id"])))
                except ValueError:
                    continue
        if ids:
            active = db.scalars(
                select(GenerationJob.id)
                .where(
                    GenerationJob.id.in_(ids),
                    GenerationJob.project_id == r.project_id,
                    GenerationJob.status.in_(jobs.ACTIVE),
                )
                .order_by(GenerationJob.id)
            ).all()
            for job_id in active:
                jobs.cancel(db, ctx, job_id)
        r.status = "canceled"
        r.claim_id = None
    else:
        if r.engine == "external":
            raise Conflict(msg('agent.pleaseReInitiateTheExternalToolTaskFromTheOriginal'))
        if r.status not in ("paused", "failed"):
            raise Conflict(msg('agent.theCurrentTaskCannotContinue'))
        if r.turns >= r.max_turns:
            if data.additional_turns < 1 or r.max_turns + data.additional_turns > 96:
                raise Conflict(msg('agent.additionalExecutionStepsAreRequiredASingleTaskCan'))
            r.max_turns += data.additional_turns
        last = r.steps[-1] if r.steps else {}
        r.status = (
            "waiting_job"
            if last.get("status") == "waiting"
            else "running"
            if last.get("status") == "pending"
            else "queued"
        )
        r.error = None
    audit.record(
        db,
        action=f"agent.{data.action}",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="agent_run",
        target_id=r.id,
    )
    db.flush()
    from app.modules.conversation.execution import publish

    publish(db, r)
    return out(r)


def invoke_external(db, ctx, data):
    from types import SimpleNamespace

    from app.core.errors import CapabilityUnsupported

    spec, args = tools.parse(data.tool, data.arguments)
    if data.tool in ("finish", "skill.load", "skill.read_file"):
        raise CapabilityUnsupported(msg('agent.thisToolIsOnlyUsedWithinOnlineTasksPlease'))
    if not spec.review:
        result = tools.execute(
            db, ctx, SimpleNamespace(scope=[], skill_snapshot=[]), data.tool, data.arguments
        )
        audit.record(
            db,
            action="tool.external_read",
            user_id=ctx.user.id,
            project_id=ctx.project.id,
            detail={"tool": data.tool},
        )
        return {"kind": "result", "result": result}
    require(ctx.role, "agent.run")
    if not data.request_key:
        raise CapabilityUnsupported(
            msg("agent.theModificationProposalMustIncludeAUuidRequestNumber")
        )
    db.scalar(select(Project).where(Project.id == ctx.project.id).with_for_update())
    old = db.scalar(
        select(AgentRun).where(
            AgentRun.project_id == ctx.project.id,
            AgentRun.created_by == ctx.user.id,
            AgentRun.request_key == data.request_key,
        )
    )
    if old:
        if (
            old.engine != "external"
            or old.steps[0]["tool"] != data.tool
            or old.steps[0]["arguments"] != data.arguments
        ):
            raise Conflict(msg('agent.thisRequestNumberHasBeenUsedForOtherContent'))
        return {"kind": "review", "run": out(old)}
    scope = [{"target_type": args.target_type, "target_id": str(args.target_id)}]
    r = AgentRun(
        project_id=ctx.project.id,
        created_by=ctx.user.id,
        request_key=data.request_key,
        goal="外部工具：" + spec.description,
        engine="external",
        scope=scope,
        skill_snapshot=[],
        max_turns=0,
        turns=0,
        steps=[],
        status="waiting_review",
    )
    result = tools.execute(db, ctx, r, data.tool, data.arguments)
    r.steps = [
        {
            "id": uuid.uuid4().hex,
            "tool": data.tool,
            "arguments": data.arguments,
            "message": "外部 AI 提出的操作，请核对后决定是否应用。",
            "status": "review",
            "result": result,
        }
    ]
    db.add(r)
    db.flush()
    audit.record(
        db,
        action="tool.external_proposal",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="agent_run",
        target_id=r.id,
        detail={"tool": data.tool},
    )
    return {"kind": "review", "run": out(r)}
