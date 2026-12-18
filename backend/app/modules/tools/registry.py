"""Shared typed tool catalogue; every invocation uses a project/user context."""

import hashlib
import json
import uuid
from dataclasses import dataclass
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import select

from app.core.errors import CapabilityUnsupported, Conflict, Forbidden, Locked, NotFound
from app.core.localization import label_ref, msg, render_labels
from app.core.permissions import can, require
from app.models.canvas import Canvas
from app.models.narrative import Novel, Scene, Script
from app.models.shot import Shot
from app.modules.assist.targets import get_adapter
from app.modules.generation import schemas as generation_schemas
from app.modules.generation import service as generation
from app.modules.generation.error_copy import job_error_text
from app.modules.library import indexing
from app.modules.library.schemas import MediaSearchIn
from app.modules.tools.contracts import Target
from app.modules.tools.generative_ui import PresentArgs


class Empty(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ObjectArgs(Target):
    pass


class ShotListArgs(Empty):
    scene_id: uuid.UUID | None = None
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=50, ge=1, le=100)


class EditArgs(Target):
    ops: list[dict] = Field(min_length=1, max_length=50)
    summary: str = Field(min_length=1, max_length=500)


class IdArgs(Empty):
    id: uuid.UUID


class SkillFileArgs(IdArgs):
    path: str = Field(min_length=1, max_length=240)
    offset: int = Field(default=0, ge=0, le=1_000_000)
    limit: int = Field(default=12000, ge=1, le=20000)


class SearchArgs(Empty):
    query: str = Field(min_length=1, max_length=500)
    mode: Literal["semantic", "annotated"] = "semantic"
    kind: Literal["visual", "speech"] | None = None
    offset: int = Field(default=0, ge=0, le=10000)


class GenerateArgs(Target):
    provider: str = Field(min_length=1, max_length=120)
    request_type: Literal["image", "video"] = "image"
    prompt: str = Field(min_length=1, max_length=10000)
    count: int = Field(default=1, ge=1, le=4)


@dataclass(frozen=True)
class Tool:
    name: str
    description: str
    schema: type[BaseModel]
    review: bool = False
    group: str = "project"
    version: int = 1


CATALOG = {
    t.name: t
    for t in [
        Tool(
            "present",
            label_ref("tools.presentTool"),
            PresentArgs,
        ),
        Tool(
            "skill.load",
            label_ref("tools.loadTheFixedVersionOfTheSkillSelectedBy"),
            IdArgs,
        ),
        Tool(
            "skill.read_file",
            label_ref("tools.readTheTextReferenceFileInTheFixedVersion"),
            SkillFileArgs,
        ),
        Tool(
            "project.overview",
            label_ref("tools.readNamesAndIdsForUpTo50Characters"),
            Empty,
        ),
        Tool("shot.list", label_ref("tools.listStoryboardShots"), ShotListArgs),
        Tool(
            "object.read",
            label_ref("tools.readTheCurrentStateOfAnObjectAndInstructions"),
            ObjectArgs,
        ),
        Tool(
            "object.propose_edit",
            label_ref("tools.proposeTheMinimumEditingOperationsForObjectsWithinThe"),
            EditArgs,
            True,
        ),
        Tool(
            "library.search",
            label_ref("tools.searchForClipsInTheVideoAndReturnThe"),
            SearchArgs,
        ),
        Tool("canvas.read", label_ref("tools.readTheSavedNodesAndConnectionsOnOneCanvas"), IdArgs),
        Tool("job.read", label_ref("tools.readingTheTaskStatusReturningAnErrorAndResult"), IdArgs),
        Tool(
            "generation.request",
            label_ref("tools.forCharactersOrShotsWithinTheAuthorizedScopeA"),
            GenerateArgs,
            True,
        ),
        Tool(
            "finish", label_ref("tools.completeThisTaskAndIndicateTheActualResultUnfinished"), Empty
        ),
    ]
}


_HANDLERS = {}
_REVIEW_HANDLERS = {}


def register(tool, handler, review_handler=None):
    """Trusted application plugins only; callers cannot install arbitrary code."""
    if tool.name in CATALOG or tool.version < 1 or not callable(handler):
        raise ValueError("Tool identity already registered or invalid")
    if tool.review != (review_handler is not None):
        raise ValueError("Review tools require an explicit adoption handler")
    CATALOG[tool.name] = tool
    _HANDLERS[tool.name] = handler
    if review_handler is not None:
        _REVIEW_HANDLERS[tool.name] = review_handler


def catalogue(group=None, *, names=None):
    selected = set(names) if names is not None else None
    return [
        {
            "name": t.name,
            "description": render_labels(t.description),
            "arguments": t.schema.model_json_schema(),
            "requires_review": t.review,
            "group": t.group,
            "version": t.version,
        }
        for t in CATALOG.values()
        if (group is None or t.group == group) and (selected is None or t.name in selected)
    ]


def fingerprint(state):
    return hashlib.sha256(
        json.dumps(state, sort_keys=True, ensure_ascii=False, default=str).encode()
    ).hexdigest()


def parse(name, args):
    tool = CATALOG.get(name)
    if not tool:
        raise CapabilityUnsupported(msg('tools.unregisteredToolsCannotBeUsed'))
    try:
        if len(json.dumps(args, ensure_ascii=False, allow_nan=False)) > 64000:
            raise CapabilityUnsupported(msg("tools.theToolParametersAreTooLarge"))
        return tool, tool.schema.model_validate(args)
    except ValidationError as exc:
        from app.core.validation_feedback import schema_fields, validation_fields

        reason = validation_fields(exc, root="arguments", permitted=schema_fields(tool.schema))
        raise CapabilityUnsupported(msg("tools.invalidArguments", reason=reason)) from exc
    except (ValueError, TypeError) as exc:
        raise CapabilityUnsupported(msg("tools.invalidArguments", reason="JSON")) from exc


def scoped(run, args):
    if not any(
        t["target_type"] == args.target_type and t["target_id"] == str(args.target_id)
        for t in run.scope
    ):
        raise Forbidden(msg('tools.thisObjectIsNotWithinTheScopeOfAuthorized'))


def _containers(args):
    if not isinstance(args, (ObjectArgs, EditArgs)):
        return ()
    return {
        "shot": (Script, Scene), "scene": (Script,),
        "setting": (Novel,),
    }.get(args.target_type, ())


def object_state(db, ctx, args, lock=False):
    from app.modules.harness.project_tools import RESOURCES, _visible

    adapter = get_adapter(args.target_type)
    resource = RESOURCES[args.target_type]
    model = resource.model
    query = _visible(ctx.project.id, resource).where(model.id == args.target_id)
    parents = _containers(args)
    locked = []
    if lock:
        # Match the screenplay and batch editors' parent-before-child lock order.
        # A scene edit can rewrite the screenplay, so lock its script exclusively.
        for parent in parents:
            key = query.with_only_columns(parent.id).correlate(None).scalar_subquery()
            owner = select(parent.id).where(parent.id == key)
            locked.append(db.scalar(owner.with_for_update(read=model is not Scene)))
        query = query.with_for_update(of=model)
    fields = [part for parent in parents for part in (parent.id, parent.status)]
    row = db.execute(
        query.with_only_columns(model, *fields).execution_options(populate_existing=True)
    ).one_or_none()
    if row is None:
        raise adapter.missing()
    obj, *metadata = row
    if lock and metadata[::2] != locked:
        raise Conflict(msg("projectTools.changed"))
    containers = [str(key) for key in metadata[::2] if key is not None]
    blocked = any(
        status in {"locked", "archived"}
        for status in (getattr(obj, "status", None), *metadata[1::2])
    )
    # The adapter reuses the identity map for its dry run and versioning.
    _, state = adapter.read(db, ctx.project.id, args.target_id)
    return adapter, obj, state, containers, blocked


def _read_stamp(args, obj):
    return {
        "kind": args.target_type, "id": str(args.target_id),
        "updated_at": obj.updated_at.isoformat(),
    }


def execute(db, ctx, run, name, args):
    tool, parsed = parse(name, args)
    return _execute_parsed(db, ctx, run, tool, parsed)


def _execute_parsed(db, ctx, run, tool, a):
    """Use precisely the typed arguments on which authorization was checked."""
    name = tool.name
    if name == "present":
        if not (getattr(run, "input_context", None) or {}).get("conversation_id"):
            raise CapabilityUnsupported(msg('tools.thePresentIsUsedOnlyForCreatingDialoguePlease'))
        return {"presented": True, "note": "界面已展示，等待用户回复；未执行任何业务写入。"}
    if name in _HANDLERS:
        from fastapi.encoders import jsonable_encoder

        return jsonable_encoder(_HANDLERS[name](db, ctx, run, a))
    if name in ("skill.load", "skill.read_file"):
        skill = next((s for s in (run.skill_snapshot or []) if s["id"] == str(a.id)), None)
        if not skill:
            raise Forbidden(msg('tools.onlyTheSkillsSelectedByTheUserForThisTask'))
        if name == "skill.load":
            return {
                **{k: v for k, v in skill.items() if k not in ("files", "cover_image")},
                "files": [
                    {"path": f["path"], "encoding": f["encoding"]} for f in skill.get("files", [])
                ],
            }
        if a.path == "SKILL.md":
            content = skill["instructions"]
        else:
            file = next((f for f in skill.get("files", []) if f["path"] == a.path), None)
            if not file or file["encoding"] != "utf-8":
                raise NotFound(msg('tools.noReadableTextFileFound'))
            content = file["content"]
        end = min(a.offset + a.limit, len(content))
        return {
            "path": a.path,
            "content": content[a.offset : end],
            "total": len(content),
            "next_offset": end if end < len(content) else None,
            "revision": skill["revision"],
        }
    if name == "project.overview":
        from app.modules.harness.project_tools import overview

        return overview(db, ctx, run)
    if name == "shot.list":
        query = (
            select(
                Shot.id, Shot.code, Shot.title, Shot.ordinal, Shot.scene_id, Scene.script_id,
                Scene.title.label("scene_title"),
            )
            .join(Scene, Scene.id == Shot.scene_id)
            .join(Script, Script.id == Scene.script_id)
            .where(
                Shot.project_id == ctx.project.id, Shot.deleted_at.is_(None),
                Scene.project_id == ctx.project.id, Scene.deleted_at.is_(None),
                Script.project_id == ctx.project.id, Script.deleted_at.is_(None),
            )
            .order_by(
                Script.created_at, Script.id, Scene.script_position.nulls_last(),
                Scene.ordinal, Scene.id, Shot.ordinal, Shot.created_at, Shot.id,
            )
        )
        if a.scene_id is not None:
            query = query.where(Scene.id == a.scene_id)
        rows = db.execute(query.offset(a.offset).limit(a.limit + 1)).mappings().all()
        return {
            "items": [
                {
                    **row, "id": str(row.id), "scene_id": str(row.scene_id),
                    "script_id": str(row.script_id),
                }
                for row in rows[:a.limit]
            ],
            "next_offset": a.offset + a.limit if len(rows) > a.limit else None,
        }
    if name in ("object.read", "object.propose_edit"):
        from app.modules.harness import file_pins

        adapter, obj, state, containers, blocked = object_state(db, ctx, a)
        file_pins.require_current(run, a.target_type, obj, editing=name == "object.propose_edit")
        stamp = _read_stamp(a, obj)
        if name == "object.read":
            return {
                **stamp,
                "state": state,
                "supported_ops": adapter.ops_help,
                "editable": not blocked and can(ctx.role, adapter.edit_action) and any(
                    t["target_type"] == a.target_type and t["target_id"] == str(a.target_id)
                    for t in run.scope
                ),
            }
        scoped(run, a)
        require(ctx.role, adapter.edit_action)
        if blocked:
            raise Locked(msg("authoring.locked"))
        # Field adapters otherwise accept arbitrary JSON values until SQL flush.
        for op in a.ops:
            if (
                op.get("op") == "set_field"
                and op.get("value") is not None
                and not isinstance(op["value"], str)
            ):
                raise CapabilityUnsupported(msg('tools.pleaseUseTextValuesForTheTextFields'))
        preview = adapter.apply(db, ctx, a.target_id, a.ops, dry_run=True)["state"]
        values = preview.get(
            "fields", {"title": preview.get("title"), "content_blocks": preview.get("blocks")}
        )
        for key, value in values.items():
            column = obj.__table__.columns.get(key)
            if column is None:
                continue
            if value is None and not column.nullable:
                raise CapabilityUnsupported(msg('tools.valueCannotBeEmpty', value=key))
            length = getattr(column.type, "length", None)
            if isinstance(value, str) and length and len(value) > length:
                raise CapabilityUnsupported(
                    msg("tools.valueExceedsTheMaximumLengthOfLength", value=key, length=length)
                )
        if len(json.dumps(preview, ensure_ascii=False, default=str)) > 200000:
            raise CapabilityUnsupported(msg('tools.theModifiedObjectIsTooLargePleaseSplitThe'))
        if fingerprint(preview) == fingerprint(state):
            raise CapabilityUnsupported(msg('tools.theProposalHasNotChangedAnything'))
        return {
            "summary": a.summary,
            "parent": stamp,
            "containers": containers,
            "before": state,
            "after": preview,
            "expected": fingerprint(state),
        }
    if name == "library.search":
        return indexing.search(
            db, ctx, MediaSearchIn(**a.model_dump(), limit=8, collapse_versions=True)
        )
    if name == "canvas.read":
        c = db.get(Canvas, a.id)
        if not c or c.project_id != ctx.project.id:
            raise NotFound(msg('tools.theCanvasDoesNotExist'))
        return {"name": c.name, "revision": c.revision, "document": c.document}
    if name == "job.read":
        job = generation.get_job(db, ctx.project.id, a.id)
        from app.models.generation import Generation

        results = db.execute(
            select(Generation.id, Generation.output_type, Generation.output_blob_hash)
            .where(
                Generation.project_id == ctx.project.id,
                Generation.job_id == job.id,
                Generation.is_job_output(),
                Generation.target_type == job.target_type,
                Generation.target_id == job.target_id,
            )
            .order_by(Generation.created_at.desc(), Generation.id.desc())
        )
        return {
            "status": job.status,
            "error": job_error_text(job),
            "outputs": [
                {"id": str(g.id), "type": g.output_type, "blob_hash": g.output_blob_hash}
                for g in results
            ],
        }
    if name == "generation.request":
        scoped(run, a)
        require(ctx.role, "generation.trigger")
        if a.target_type not in ("asset", "shot"):
            raise CapabilityUnsupported(msg('tools.onlySupportsGeneratingForRolesAssetsOrShots'))
        _, _, state, _, _ = object_state(db, ctx, a)
        estimate = generation.estimate(db, ctx, a.target_type, a.target_id, generation_input(a))
        return {
            "summary": "生成候选，不自动采用",
            "estimated_points": estimate.points,
            "provider": a.provider,
            "prompt": a.prompt,
            "count": a.count,
            "expected": fingerprint(state),
        }
    return {"done": True}


def generation_input(a):
    return generation_schemas.GenerateIn(
        provider=a.provider,
        request_type=a.request_type,
        prompt_override=a.prompt,
        count=a.count,
        use_references=False,
    )


def apply_review(db, ctx, run, step):
    name = step["tool"]
    _, a = parse(name, step["arguments"])
    if name in _REVIEW_HANDLERS:
        return _REVIEW_HANDLERS[name](db, ctx, run, a, step["result"])
    scoped(run, a)
    adapter, obj, state, containers, blocked = object_state(db, ctx, a, True)
    if fingerprint(state) != step["result"]["expected"]:
        raise Conflict(msg('tools.theObjectHasChangedAfterTheProposalPleaseReject'))
    if name == "object.propose_edit":
        from app.modules.harness import file_pins
        from app.modules.harness.authoring import ref

        require(ctx.role, adapter.edit_action)
        if blocked:
            raise Locked(msg("authoring.locked"))
        if step["result"].get("containers", containers) != containers:
            raise Conflict(msg("projectTools.changed"))
        file_pins.require_current(run, a.target_type, obj, editing=True)
        original = step["result"].get("parent")
        if original and original != _read_stamp(a, obj):
            raise Conflict(msg("projectTools.changed"))
        applied = adapter.apply(db, ctx, a.target_id, a.ops, dry_run=False)
        if getattr(run, "input_context", {}).get("approval_key"):
            applied["resources"] = [ref(a.target_type, obj)]
        return applied
    if name == "generation.request":
        require(ctx.role, "generation.trigger")
        estimate = generation.estimate(db, ctx, a.target_type, a.target_id, generation_input(a))
        if estimate.points > step["result"]["estimated_points"]:
            raise Conflict(msg('tools.theSupplierSEstimatedCostsHaveIncreasedPleaseRefuse'))
        # Task association is committed together by the caller before dispatch.
        return generation.submit(
            db, ctx, a.target_type, a.target_id, generation_input(a), defer_dispatch=True
        )
    raise CapabilityUnsupported(msg('tools.thisToolDoesNotAllowApprovedModifications'))


from app.modules.engineering.tools import register_tools  # noqa: E402

register_tools(register, Tool)
