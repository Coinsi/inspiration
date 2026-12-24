"""Durable creative operations. Model execution and candidate adoption are separate."""

import hashlib
import json
import uuid
from datetime import UTC, datetime, timedelta
from typing import Literal
from fastapi import APIRouter, Depends
from fastapi.encoders import jsonable_encoder
from pydantic import BaseModel, Field
from sqlalchemy import select
from app.core.database import SessionLocal, get_db
from app.core.deps import ProjectContext, get_project_context
from app.core.errors import AppError, Conflict, Forbidden, NotFound
from app.core.localization import msg
from app.core.permissions import require
from app.models.identity import Project, User, Membership
from app.models.narrative import Chapter, Scene, CreativeToolTask
from app.models.shot import Shot
from app.modules.narrative import scene_progress, service, schemas
from app.modules.assist.schemas import WritingFocus

Operation = Literal[
    "script_decompose", "script_entities", "scene_breakdown", "chapter_decompose", "assist_message"
]
router = APIRouter(prefix="/projects/{project_id}/creative-tool-tasks", tags=["creative tools"])


class Submit(BaseModel):
    model_provider: str | None = Field(default=None, min_length=1, max_length=160)
    operation: Operation
    target_id: uuid.UUID
    request_key: uuid.UUID
    content: str = Field(default="", max_length=20000)
    skills: list[dict] = Field(default_factory=list, max_length=4)
    focus: WritingFocus | None = None
    read_only: bool = False


def fingerprint(value):
    return hashlib.sha256(
        json.dumps(jsonable_encoder(value), sort_keys=True, ensure_ascii=False).encode()
    ).hexdigest()


def source(db, ctx, operation, target_id, *, lock=False):
    """Validate project boundaries and obtain the business revision used by this tool."""
    if operation == "assist_message":
        from app.modules.assist.service import _get_chat
        from app.modules.assist.targets import get_adapter

        chat = _get_chat(db, ctx, target_id)
        obj, state = get_adapter(chat.target_type).read(db, ctx.project.id, chat.target_id)
        # Conversation history is also input: another message invalidates queued context.
        value = {"state": state, "messages": chat.messages}
        action = get_adapter(chat.target_type).edit_action
        obj = chat
    elif operation.startswith("script_"):
        obj = service._get_script(db, ctx.project.id, target_id)
        value = {"title": obj.title, "blocks": obj.content_blocks}
        action = "narrative.edit"
    elif operation == "chapter_decompose":
        obj = service._get_chapter(db, ctx.project.id, target_id)
        value = {"content": obj.content, "title": obj.title}
        action = "narrative.edit"
    else:
        obj = db.get(Scene, target_id)
        if not obj or obj.project_id != ctx.project.id or obj.deleted_at:
            raise NotFound(msg('narrative.theSceneDoesNotExist'))
        value = {"title": obj.title, "body": obj.body, "summary": obj.summary}
        action = "shot.edit"
    require(ctx.role, action)
    if lock:
        db.refresh(obj, with_for_update=True)
        return source(db, ctx, operation, target_id)
    return fingerprint(value)


def latest(db, project_id, operation, target_id):
    return db.scalar(
        select(CreativeToolTask)
        .where(
            CreativeToolTask.project_id == project_id,
            CreativeToolTask.operation == operation,
            CreativeToolTask.target_id == target_id,
        )
        .order_by(CreativeToolTask.created_at.desc())
        .limit(1)
    )


def _breakdown_still_current(db, task):
    """A finished breakdown can be reused only while its shots are still on this board."""
    if task.operation != "scene_breakdown" or task.status != "succeeded":
        return True
    output = (task.result or {}).get("output") or []
    if not output or any((row.get("storyboard") or {}).get("breakdown_error") for row in output):
        return False
    live = db.execute(
        select(Shot.id, Shot.storyboard).where(
            Shot.project_id == task.project_id,
            Shot.scene_id == task.target_id,
            Shot.deleted_at.is_(None),
        )
    ).all()
    if {str(row.id) for row in live} != {row.get("id") for row in output}:
        return False
    return all(
        (row.storyboard or {}).get("still_prompt") and (row.storyboard or {}).get("motion_prompt")
        for row in live
    )


def receipt(task):
    if not task or task.operation not in scene_progress.OPERATIONS or not task.result:
        return task
    output = task.result.get("output")
    if not output or "progress" in task.result:
        return task
    # Enrich historical receipts on read. Their original suggestions remain untouched.
    scenes = [dict(scene, breakdown_status=scene_progress.scene_state(scene)) for scene in output["scenes"]]
    return {**jsonable_encoder(task), "result": scene_progress.with_progress(task.result, {**output, "scenes": scenes})}


@router.get("")
def current(
    operation: Operation,
    target_id: uuid.UUID,
    compact: bool = False,
    ctx: ProjectContext = Depends(get_project_context),
    db=Depends(get_db, scope="function"),
):
    if operation == "assist_message":
        from app.modules.assist import live

        if compact:
            return live.latest(db, ctx, target_id)
        live.authorize_chat(db, ctx, target_id)
    else:
        source(db, ctx, operation, target_id)
    return receipt(latest(db, ctx.project.id, operation, target_id))


@router.get("/recent")
def recent(
    ctx: ProjectContext = Depends(get_project_context), db=Depends(get_db, scope="function")
):
    return list(
        db.scalars(
            select(CreativeToolTask)
            .where(
                CreativeToolTask.project_id == ctx.project.id,
                CreativeToolTask.created_by == ctx.user.id,
                CreativeToolTask.operation.in_(["scene_breakdown", "chapter_decompose"]),
            )
            .order_by(CreativeToolTask.created_at.desc())
            .limit(30)
        )
    )


@router.post("", status_code=202)
def submit(
    data: Submit,
    ctx: ProjectContext = Depends(get_project_context),
    db=Depends(get_db, scope="function"),
):
    revision = source(db, ctx, data.operation, data.target_id)
    # Short project lock makes first submissions and cross-tab retries atomic.
    db.scalar(select(Project).where(Project.id == ctx.project.id).with_for_update())
    previous = db.scalar(
        select(CreativeToolTask).where(
            CreativeToolTask.project_id == ctx.project.id,
            CreativeToolTask.request_key == data.request_key,
        )
    )
    payload = {"content": data.content, "skills": data.skills}
    if data.operation == "assist_message":
        from app.modules.assist.schemas import PostMessageIn

        payload = PostMessageIn(content=data.content, skills=data.skills).model_dump(mode="json", exclude={"model_provider"})
        if data.focus:
            payload["focus"] = data.focus.model_dump(mode="json")
        else:
            payload.pop("focus", None)
        if data.read_only:
            payload["read_only"] = True
        else:
            payload.pop("read_only", None)
        if not data.content.strip():
            raise Conflict(msg('narrative.pleaseEnterTheMessage'))
    if data.model_provider:
        payload["model_provider"] = data.model_provider
    if previous:
        if (
            previous.target_id != data.target_id
            or previous.operation != data.operation
            or previous.created_by != ctx.user.id
            or previous.payload != payload
        ):
            raise Conflict(
                msg("narrative.theSameSubmissionIdentifierCannotBeUsedForDifferentContent")
            )
        return receipt(previous)
    from app.modules.generation.channels import validate_text_override

    validate_text_override(db, ctx, data.model_provider)
    active = latest(db, ctx.project.id, data.operation, data.target_id)
    if (
        active
        and active.status == "failed"
        and (active.payload or {}).get("model_provider") == data.model_provider
        and active.source_revision == revision
        and data.operation in {"script_decompose", "chapter_decompose"}
        and (active.result or {}).get("output", {}).get("scenes")
    ):
        scene_progress.queue_unfinished(active)
        return receipt(active)
    if (
        active
        and data.operation != "assist_message"
        and (active.payload or {}).get("model_provider") == data.model_provider
        and active.source_revision == revision
        and active.status in {"queued", "running", "succeeded", "applied"}
        and _breakdown_still_current(db, active)
    ):
        return receipt(active)
    if active and active.status in {"queued", "running"}:
        raise Conflict(msg('narrative.thisTaskIsAlreadyInProgressPleaseWaitFor'))
    task = CreativeToolTask(
        project_id=ctx.project.id,
        target_id=data.target_id,
        operation=data.operation,
        request_key=data.request_key,
        created_by=ctx.user.id,
        payload=payload,
        source_revision=revision,
    )
    db.add(task)
    db.flush()
    return task


def execute(db, ctx, task):
    if task.operation != "assist_message" and (
        source(db, ctx, task.operation, task.target_id) != task.source_revision
    ):
        raise Conflict(msg('narrative.theContentHasChangedPleaseInitiateAgainBasedOn'))
    model_provider = (task.payload or {}).get("model_provider")
    if task.operation in {"script_decompose", "chapter_decompose"}:

        def checkpoint(result):
            task.result = scene_progress.with_progress(task.result, result.model_dump(mode="json"))
            db.commit()
            db.refresh(task, with_for_update=True)
            if task.status != "running":
                raise Conflict(msg('narrative.sceneTaskStatusHasBeenUpdated'))

        previous = (task.result or {}).get("output")
        decompose = (
            service.decompose_script
            if task.operation == "script_decompose"
            else service.decompose_chapter
        )
        result = decompose(db, ctx.project.id, task.target_id, None, previous=previous, checkpoint=checkpoint,
                           model_provider=model_provider, user_id=ctx.user.id)
    elif task.operation == "script_entities":
        result = service.extract_entities(
            db, ctx.project.id, schemas.ExtractEntitiesIn(script_id=task.target_id), None,
            model_provider=model_provider, user_id=ctx.user.id,
        )
    elif task.operation == "scene_breakdown":
        from app.modules.shot.service import breakdown_scene
        from app.modules.shot.schemas import ShotOut

        if source(db, ctx, task.operation, task.target_id, lock=True) != task.source_revision:
            raise Conflict(msg('narrative.theSceneHasBeenModifiedPleaseRegenerateTheStoryboard'))

        def save_shot(total, completed, failed, current, title):
            task.result = {"progress": {
                "unit": "shot", "total": total, "completed": completed, "failed": failed,
                "current": current, "current_title": title,
            }}
            db.commit()
            db.refresh(task, with_for_update=True)
            if (
                task.status != "running"
                or source(db, ctx, task.operation, task.target_id, lock=True)
                != task.source_revision
            ):
                raise Conflict(msg('narrative.theSceneHasChangedAndTheCompletedShotsHaveBeen'))

        shots = breakdown_scene(db, ctx, task.target_id, checkpoint=save_shot, model_provider=model_provider)
        result = [ShotOut.model_validate(item) for item in shots]
    else:
        from app.modules.assist import service as assist, schemas as assist_schemas
        from app.modules.assist.live import WritingTurn

        result = assist.post_message(
            db, ctx, task.target_id, assist_schemas.PostMessageIn.model_validate(task.payload),
            turn=WritingTurn(SessionLocal, task),
        )
    output = jsonable_encoder(result)
    receipt = {"output": output}
    if task.operation in scene_progress.OPERATIONS:
        # The last scene and the final task status are committed together by the worker.
        receipt = scene_progress.with_progress(task.result, output)
    elif task.operation == "scene_breakdown":
        failed = sum(bool((row.get("storyboard") or {}).get("breakdown_error")) for row in output)
        receipt["progress"] = {
            "unit": "shot", "total": len(output), "completed": len(output) - failed, "failed": failed,
            "current": None, "current_title": None,
        }
    if task.operation == "chapter_decompose":
        receipt["novel_id"] = str(db.get(Chapter, task.target_id).novel_id)
    return receipt


@router.post("/{task_id}/retry-scenes", status_code=202)
def retry_scenes(
    task_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db=Depends(get_db, scope="function"),
):
    query = select(CreativeToolTask).where(
        CreativeToolTask.id == task_id, CreativeToolTask.project_id == ctx.project.id
    )
    task = db.scalar(query)
    if not task or task.operation not in scene_progress.OPERATIONS:
        raise NotFound(msg('narrative.unableToFindThisLensRemovalTask'))
    if source(db, ctx, task.operation, task.target_id) != task.source_revision:
        raise Conflict(msg('narrative.theSourceTextHasChangedRunTheBreakdownAgain'))
    if task.status in {"queued", "running"}:
        return task
    from app.modules.generation.channels import validate_text_override

    validate_text_override(db, ctx, (task.payload or {}).get("model_provider"))
    task = db.scalar(query.with_for_update().execution_options(populate_existing=True))
    if task.status in {"queued", "running"}:
        return task
    if latest(db, ctx.project.id, task.operation, task.target_id).id != task.id:
        raise Conflict(msg('narrative.thereIsAnUpdatedTaskForBreakingDownShots'))
    scenes = (task.result or {}).get("output", {}).get("scenes", [])
    if not any(scene_progress.scene_state(row) != "succeeded" for row in scenes):
        if task.status == "failed" and scenes:
            task.status, task.error = "succeeded", None
        return receipt(task)
    scene_progress.queue_unfinished(task)
    return task


class Adopt(BaseModel):
    selected: list[int] | None = None
    matches: dict[int, uuid.UUID | None] = Field(default_factory=dict)
    fill_empty_scenes: bool = False
    expected_plan: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")


def _scene_suggestions(task):
    output = (task.result or {}).get("output") or {}
    return [
        schemas.SceneSuggestionOut.model_validate({
            **row, "breakdown_status": scene_progress.scene_state(row),
        })
        for row in output.get("scenes", [])
    ]


def _can_save_scene_task(task, suggestions):
    if task.status in {"succeeded", "applied"}:
        return True
    # A worker can stop between scenes. Its completed checkpoints are already durable.
    return task.status == "failed" and any(
        sc.breakdown_status == "succeeded" and not sc.error for sc in suggestions
    )


@router.get("/{task_id}/scene-save-preview", response_model=schemas.SceneSavePreview)
def preview_scene_save(
    task_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db=Depends(get_db, scope="function"),
):
    task = db.scalar(select(CreativeToolTask).where(
        CreativeToolTask.id == task_id, CreativeToolTask.project_id == ctx.project.id,
        CreativeToolTask.operation == "script_decompose",
    ))
    if not task:
        raise NotFound(msg('narrative.unableToFindThisLensRemovalTask'))
    suggestions = _scene_suggestions(task)
    if not _can_save_scene_task(task, suggestions):
        raise Conflict(msg('narrative.theTaskOfDisassemblingTheShotsIsNotYet'))
    if source(db, ctx, task.operation, task.target_id) != task.source_revision:
        raise Conflict(msg('narrative.theScriptHasBeenRevisedPleaseReassembleTheShots'))
    return service.preview_scenes(
        db, ctx, task.target_id, schemas.ApplyScenesIn(scenes=suggestions),
    )


@router.post("/{task_id}/apply")
def apply(
    task_id: uuid.UUID,
    data: Adopt,
    ctx: ProjectContext = Depends(get_project_context),
    db=Depends(get_db, scope="function"),
):
    task = db.scalar(
        select(CreativeToolTask)
        .where(CreativeToolTask.id == task_id, CreativeToolTask.project_id == ctx.project.id)
        .with_for_update()
    )
    if not task:
        raise NotFound(msg('narrative.taskNotFound'))
    refill = task.operation == "script_decompose" and data.fill_empty_scenes
    if task.status == "applied" and not refill:
        source(db, ctx, task.operation, task.target_id)
        return (
            {"applied": True, "scenes": []}
            if task.operation == "script_decompose"
            else {"applied": True}
        )
    if task.operation == "script_decompose":
        suggestions = _scene_suggestions(task)
        if not _can_save_scene_task(task, suggestions):
            raise Conflict(msg('narrative.thisTaskIsNotReadyToApply'))
    elif task.operation != "script_entities" or task.status not in {"succeeded", "applied"}:
        raise Conflict(msg('narrative.thisTaskIsNotReadyToApply'))
    if source(db, ctx, task.operation, task.target_id, lock=True) != task.source_revision:
        raise Conflict(msg('narrative.theScriptHasBeenRevisedThisSuggestionIsNo'))
    if task.operation == "script_decompose":
        scenes = service.apply_scenes(
            db, ctx, task.target_id,
            schemas.ApplyScenesIn(scenes=suggestions, expected_plan=data.expected_plan),
        )
        if all(sc.breakdown_status == "succeeded" and not sc.error for sc in suggestions):
            task.status = "applied"
        return {"applied": True, "scenes": scenes}

    require(ctx.role, "asset.edit")
    output = task.result["output"]
    selected = data.selected if data.selected is not None else list(range(len(output)))
    if len(set(selected)) != len(selected) or any(i < 0 or i >= len(output) for i in selected):
        raise Conflict(msg('narrative.theSelectedItemIsInvalid'))
    entities = []
    for i in selected:
        item = dict(output[i])
        if i in data.matches:
            item.update(asset_id=data.matches[i], separate=data.matches[i] is None)
        entities.append(item)
    try:
        service.apply_entities(
            db, ctx, schemas.ApplyEntitiesIn(script_id=task.target_id, entities=entities)
        )
    except AppError as exc:
        if "index" in exc.detail:
            exc.detail["index"] = selected[exc.detail["index"]]
        raise
    task.status = "applied"
    return {"applied": True}


def _finish(db, task, status, **values):
    if task.operation == "assist_message":
        from app.modules.assist.live import finish_receipt

        finish_receipt(db, task.id, status, **values)
        return
    task.status = status
    for field, value in values.items():
        setattr(task, field, value)


def run_once():
    with SessionLocal() as db:
        task = db.scalar(
            select(CreativeToolTask)
            .where(
                (CreativeToolTask.status == "queued")
                | (
                    (CreativeToolTask.status == "running")
                    & (CreativeToolTask.updated_at < datetime.now(UTC) - timedelta(minutes=10))
                )
            )
            .order_by(CreativeToolTask.created_at)
            .with_for_update(skip_locked=True)
            .limit(1)
        )
        if not task:
            return False
        if task.status == "running":
            _finish(db, task, "failed", error="任务被中断，请检查已保存的进度后重试")
            db.commit()
            return True
        task.status = "running"
        task_id = task.id
        db.commit()
        task = db.scalar(
            select(CreativeToolTask).where(CreativeToolTask.id == task_id).with_for_update()
        )
        if not task or task.status != "running":
            return True
        try:
            user, project = db.get(User, task.created_by), db.get(Project, task.project_id)
            membership = db.scalar(
                select(Membership).where(
                    Membership.project_id == task.project_id, Membership.user_id == task.created_by
                )
            )
            if (
                not user
                or not user.is_active
                or not project
                or project.deleted_at
                or not membership
            ):
                raise Forbidden(msg('narrative.accountOrProjectPermissionsHaveChanged'))
            result = execute(db, ProjectContext(project, membership, user), task)
            _finish(db, task, "succeeded", result=result)
            db.commit()
        except Exception as exc:
            db.rollback()
            task = db.get(CreativeToolTask, task_id, with_for_update=True, populate_existing=True)
            if not task or task.status != "running":
                return True
            error = exc.message if isinstance(exc, AppError) else "执行失败，请检查后重试"
            _finish(db, task, "failed", error=error)
            db.commit()
    return True
