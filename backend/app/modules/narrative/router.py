"""narrative 路由(对照 04 §3.3)。"""

import uuid

from fastapi import APIRouter, Depends, File, Query, UploadFile
from fastapi.responses import PlainTextResponse
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.deps import ProjectContext, get_project_context, require_action
from app.models.narrative import Chapter
from app.modules.asset import schemas as asset_schemas
from app.modules.narrative import schemas, service

router = APIRouter(prefix="/projects/{project_id}", tags=["narrative"])

EDIT = require_action("narrative.edit")
ASSET_EDIT = require_action("asset.edit")


@router.post("/novels/{novel_id}/cover")
def upload_novel_cover(
    novel_id: uuid.UUID,
    file: UploadFile = File(...),
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.narrative.covers import change

    return change(db, ctx, "novel", novel_id, file)


@router.delete("/novels/{novel_id}/cover")
def remove_novel_cover(
    novel_id: uuid.UUID,
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.narrative.covers import change

    return change(db, ctx, "novel", novel_id)


@router.post("/scripts/{script_id}/cover")
def upload_script_cover(
    script_id: uuid.UUID,
    file: UploadFile = File(...),
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.narrative.covers import change

    return change(db, ctx, "script", script_id, file)


@router.delete("/scripts/{script_id}/cover")
def remove_script_cover(
    script_id: uuid.UUID,
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    from app.modules.narrative.covers import change

    return change(db, ctx, "script", script_id)


# ── 小说 ──
@router.post("/novels", response_model=schemas.NovelOut, status_code=201)
def create_novel(data: schemas.NovelUpdate, ctx: ProjectContext = Depends(EDIT), db=Depends(get_db, scope="function")):
    return service.create_novel(db, ctx, data.title)


@router.post("/novels/{novel_id}/chapters", response_model=schemas.ChapterOut, status_code=201)
def add_chapter(novel_id: uuid.UUID, data: schemas.NovelUpdate, ctx: ProjectContext = Depends(EDIT), db=Depends(get_db, scope="function")):
    return service.add_chapter(db, ctx, novel_id, data.title)


@router.put("/chapters/{chapter_id}", response_model=schemas.ChapterOut)
def edit_chapter(chapter_id: uuid.UUID, data: schemas.ChapterEdit, ctx: ProjectContext = Depends(EDIT), db=Depends(get_db, scope="function")):
    return service.edit_chapter(db, ctx, chapter_id, data)


@router.post("/novels/import/preview")
def preview_import(file: UploadFile = File(...), ctx: ProjectContext = Depends(EDIT)):
    fmt, doc = service.parse_novel(file.filename or "novel.txt", file.content_type or "", file.file.read())
    return {"title": doc.title, "format": fmt, "count": len(doc.chapters), "chapters": [
        {"ordinal": ch.ordinal, "title": ch.title, "excerpt": ch.content[:160]} for ch in doc.chapters[:40]
    ]}


@router.post("/novels/import", response_model=schemas.NovelOut)
def import_novel(
    file: UploadFile = File(...),
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    data = file.file.read()
    return service.import_novel(
        db, ctx, file.filename or "novel.txt", file.content_type or "text/plain", data
    )


@router.get("/novels", response_model=list[schemas.NovelOut])
def list_novels(
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    return service.list_novels(db, ctx.project.id)


# 注意:必须声明在 /novels/{novel_id} 之前,否则 "trash" 会被当作 novel_id
@router.get("/novels/trash", response_model=list[schemas.NovelOut])
def list_novel_trash(
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    return service.list_deleted_novels(db, ctx.project.id)


@router.get("/novels/{novel_id}/directory", response_model=schemas.NovelDirectoryOut)
def novel_directory(
    novel_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    novel = service.get_novel(db, ctx.project.id, novel_id)
    result = schemas.NovelDirectoryOut.model_validate(novel)
    result.chapters = [
        schemas.ChapterSummaryOut.model_validate(row)
        for row in service.chapter_directory(db, novel_id)
    ]
    return result


@router.get("/novels/{novel_id}/directory-page", response_model=schemas.NovelDirectoryPage)
def novel_directory_page(novel_id: uuid.UUID, limit: int = Query(100, ge=1, le=200),
                         page: int | None = Query(None, ge=0), q: str = Query("", max_length=255),
                         focus: uuid.UUID | None = None, strict: bool = False,
                         ctx: ProjectContext = Depends(get_project_context), db=Depends(get_db, scope="function")):
    novel = service.get_novel(db, ctx.project.id, novel_id)
    return {**schemas.NovelOut.model_validate(novel).model_dump(),
            **service.directory_page(db, novel.id, limit, page, q.strip(), focus, strict)}


@router.post("/novels/{novel_id}/reading-position")
def reading_position(novel_id: uuid.UUID, data: schemas.ImportReadingPosition,
                     ctx: ProjectContext = Depends(get_project_context), db=Depends(get_db, scope="function")):
    service.get_novel(db, ctx.project.id, novel_id)
    base = select(Chapter.id).where(Chapter.novel_id == novel_id)
    chapter_id = db.scalar(base.where(Chapter.id == uuid.uuid5(novel_id, data.key)))
    if not chapter_id:
        # Books imported by older clients have random chapter IDs.
        query = base
        if data.title:
            query = query.where(Chapter.title == data.title[:255])
        if data.excerpt:
            query = query.where(func.left(Chapter.content, len(data.excerpt)) == data.excerpt)
        if data.title or data.excerpt:
            chapter_id = db.scalar(query.order_by(func.abs(Chapter.ordinal - data.ordinal)).limit(1))
        if not chapter_id:
            chapter_id = db.scalar(base.where(Chapter.ordinal == data.ordinal))
    return {"chapter_id": chapter_id}


@router.get("/chapters/{chapter_id}", response_model=schemas.ChapterOut)
def chapter_content(
    chapter_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    return service._get_chapter(db, ctx.project.id, chapter_id)


@router.get("/novels/{novel_id}", response_model=schemas.NovelDetailOut)
def get_novel(
    novel_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    n = service.get_novel(db, ctx.project.id, novel_id)
    out = schemas.NovelDetailOut.model_validate(n)
    out.chapters = [schemas.ChapterOut.model_validate(c) for c in service.chapters_of(db, novel_id)]
    return out


@router.patch("/novels/{novel_id}", response_model=schemas.NovelOut)
def rename_novel(
    novel_id: uuid.UUID,
    data: schemas.NovelUpdate,
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    return service.rename_novel(db, ctx, novel_id, data.title)


@router.delete("/novels/{novel_id}", status_code=204)
def delete_novel(
    novel_id: uuid.UUID,
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    service.delete_novel(db, ctx, novel_id)


@router.post("/novels/{novel_id}/restore", response_model=schemas.NovelOut)
def restore_novel(
    novel_id: uuid.UUID,
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    return service.restore_novel(db, ctx, novel_id)


# ── 剧本 / 场次 ──
@router.post("/scripts", response_model=schemas.ScriptOut)
def create_script(
    data: schemas.ScriptIn,
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    return service.create_script(db, ctx, data.title)


@router.get("/scripts", response_model=list[schemas.ScriptOut])
def list_scripts(
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    return service.list_scripts(db, ctx.project.id)


# ── 剧本正文(typed blocks):小说→剧本、读取、编辑保存、导出 ──
@router.get("/chapters/{chapter_id}/script-task")
def current_script_task(
    chapter_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    from . import tasks

    service._get_chapter(db, ctx.project.id, chapter_id)
    return tasks.latest(db, ctx.project.id, chapter_id)


@router.post("/script-tasks", status_code=202)
def submit_script_task(
    data: schemas.GenerateScriptIn,
    retry_task_id: uuid.UUID | None = None,
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    from . import tasks

    return tasks.submit(db, ctx, data, retry_task_id)


@router.post("/scripts/from-chapter", response_model=schemas.ScriptDetailOut)
def generate_script_from_chapter(
    data: schemas.GenerateScriptIn,
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    return service.generate_script_from_chapter(db, ctx, data)


@router.get("/scripts/{script_id}", response_model=schemas.ScriptDetailOut)
def get_script(
    script_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    return service.get_script(db, ctx.project.id, script_id)


@router.patch("/scripts/{script_id}", response_model=schemas.ScriptDetailOut)
def rename_script(
    script_id: uuid.UUID,
    data: schemas.ScriptIn,
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    return service.rename_script(db, ctx, script_id, data.title)


@router.delete("/scripts/{script_id}", status_code=204)
def delete_script(
    script_id: uuid.UUID,
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    service.delete_script(db, ctx, script_id)


@router.put("/scripts/{script_id}/blocks", response_model=schemas.ScriptDetailOut)
def update_script_blocks(
    script_id: uuid.UUID,
    data: schemas.UpdateScriptBlocksIn,
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    return service.update_script_blocks(db, ctx, script_id, data.blocks, data.expected_revision)


@router.get("/scripts/{script_id}/affected-shots")
def affected_shots(script_id: uuid.UUID, ctx: ProjectContext = Depends(get_project_context),
                   db: Session = Depends(get_db, scope="function")):
    from . import script_sources
    service.get_script(db, ctx.project.id, script_id)
    return script_sources.affected(db, ctx.project.id, script_id)


@router.post("/scripts/{script_id}/affected-shots/{shot_id}/confirm", status_code=204)
def confirm_shot_source(script_id: uuid.UUID, shot_id: uuid.UUID, data: schemas.ConfirmScriptSource,
                        ctx: ProjectContext = Depends(require_action("shot.edit")),
                        db: Session = Depends(get_db, scope="function")):
    from . import script_sources
    script_sources.confirm(db, ctx, script_id, shot_id, data.revision)


@router.post("/scripts/{script_id}/affected-shots/{shot_id}/preview", response_model=schemas.ShotPromptRevision)
def preview_shot_prompts(script_id: uuid.UUID, shot_id: uuid.UUID, data: schemas.ConfirmScriptSource,
                         strategy: str | None = Query(None),
                         ctx: ProjectContext = Depends(require_action("shot.edit")),
                         db: Session = Depends(get_db, scope="function")):
    from . import script_sources
    return script_sources.propose_prompts(db, ctx, script_id, shot_id, data.revision, strategy)


@router.post("/scripts/{script_id}/affected-shots/{shot_id}/adopt", status_code=204)
def adopt_shot_prompts(script_id: uuid.UUID, shot_id: uuid.UUID, data: schemas.ShotPromptRevision,
                       ctx: ProjectContext = Depends(require_action("shot.edit")),
                       db: Session = Depends(get_db, scope="function")):
    from . import script_sources
    script_sources.adopt_prompts(db, ctx, script_id, shot_id, data)


@router.get("/scripts/{script_id}/stats", response_model=schemas.ScriptStatsOut)
def script_stats(
    script_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    """当前剧本的场次、镜头及实际关联的素材。"""
    return service.script_stats(db, ctx.project.id, script_id)


@router.get("/scripts/{script_id}/production-details", response_model=schemas.ScriptProductionOut)
def script_production_details(
    script_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    return service.script_production_details(db, ctx.project.id, script_id)


@router.get("/scripts/{script_id}/fountain", response_class=PlainTextResponse)
def export_script_fountain(
    script_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    return service.export_script_fountain(db, ctx.project.id, script_id)


@router.post("/scripts/{script_id}/decompose", response_model=schemas.DecomposeOut)
def decompose_script(
    script_id: uuid.UUID,
    strategy: str | None = Query(None),
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    """从剧本正文派生场次/镜头建议(按剧本自身场景头切分);随后用 apply-scenes 落库。"""
    return service.decompose_script(db, ctx.project.id, script_id, strategy)


@router.get("/scripts/{script_id}/scenes", response_model=list[schemas.SceneOut])
def list_scenes(
    script_id: uuid.UUID,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    return service.list_scenes(db, ctx.project.id, script_id)


@router.get("/scenes", response_model=list[schemas.SceneListItem])
def list_all_scenes(
    novel_id: uuid.UUID | None = None,
    chapter_id: uuid.UUID | None = None,
    ctx: ProjectContext = Depends(get_project_context),
    db: Session = Depends(get_db, scope="function"),
):
    return service.list_all_scenes(db, ctx.project.id, novel_id, chapter_id)


@router.get("/scenes/{scene_id}/elements", response_model=list[schemas.SceneElementOut])
def scene_elements(scene_id: uuid.UUID, ctx: ProjectContext = Depends(get_project_context),
                   db: Session = Depends(get_db, scope="function")):
    from app.modules.narrative.scene_elements import roster
    from app.modules.shot.service import _scene
    return roster(db, _scene(db, ctx.project.id, scene_id).id)


@router.patch("/scenes/{scene_id}/elements/{element_id}", response_model=schemas.SceneElementOut)
def edit_scene_element(scene_id: uuid.UUID, element_id: uuid.UUID, data: schemas.SceneElementEdit,
                       ctx: ProjectContext = Depends(ASSET_EDIT), db: Session = Depends(get_db, scope="function")):
    from app.modules.narrative.scene_elements import update_look
    return update_look(db, ctx, scene_id, element_id, data)


@router.post("/scenes/{scene_id}/elements/{element_id}/asset", response_model=schemas.SceneElementOut)
def adopt_scene_element(scene_id: uuid.UUID, element_id: uuid.UUID, data: schemas.SceneElementEdit | None = None,
                        ctx: ProjectContext = Depends(ASSET_EDIT),
                        db: Session = Depends(get_db, scope="function")):
    from app.modules.narrative.scene_elements import adopt
    return adopt(db, ctx, scene_id, element_id, data.direction if data else None)


# ── AI 拆解 ──
@router.post("/novels/decompose", response_model=schemas.DecomposeOut)
def decompose(
    chapter_id: uuid.UUID = Query(...),
    strategy: str | None = Query(None),
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    return service.decompose_chapter(db, ctx.project.id, chapter_id, strategy)


@router.post("/scripts/{script_id}/apply-scenes/preview", response_model=schemas.SceneSavePreview)
def preview_scenes(
    script_id: uuid.UUID,
    data: schemas.ApplyScenesIn,
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    return service.preview_scenes(db, ctx, script_id, data)


@router.post("/scripts/{script_id}/apply-scenes", response_model=list[schemas.AppliedSceneOut])
def apply_scenes(
    script_id: uuid.UUID,
    data: schemas.ApplyScenesIn,
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    return service.apply_scenes(db, ctx, script_id, data)


@router.post("/extract-entities", response_model=list[schemas.EntityDraftOut])
def extract_entities(
    data: schemas.ExtractEntitiesIn,
    strategy: str | None = Query(None),
    ctx: ProjectContext = Depends(EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    return service.extract_entities(db, ctx.project.id, data, strategy)


@router.post("/apply-entities", response_model=list[asset_schemas.AssetOut])
def apply_entities(
    data: schemas.ApplyEntitiesIn,
    ctx: ProjectContext = Depends(ASSET_EDIT),
    db: Session = Depends(get_db, scope="function"),
):
    assets = service.apply_entities(db, ctx, data)
    return [asset_schemas.AssetOut.of(a) for a in assets]
