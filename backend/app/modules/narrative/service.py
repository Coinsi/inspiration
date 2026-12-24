"""narrative 业务:小说导入(解析策略)、剧本/场次、AI 拆解与落库。"""

import uuid
from collections import Counter, defaultdict, deque
from dataclasses import dataclass

from sqlalchemy import Float, case, cast, func, or_, select
from sqlalchemy.orm import Session, defer

from app.adapters.contracts import SCRIPT_BLOCK_TYPES, decomposition_registry, parser_registry
from app.core import audit
from app.core.config import settings
from app.core.deps import ProjectContext
from app.core.errors import NotFound, Conflict, Locked
from app.core.localization import msg
from app.models.enums import AssetType
from app.models.identity import Project
from app.models.narrative import Chapter, Novel, Script, Scene
from app.models.shot import Shot
from app.modules.narrative import schemas, screenplay
from app.modules.shot import breakdown
from app.platform import coding
from app.storage import cas

# 确保策略注册(导入触发)
import app.adapters.parser  # noqa: E402,F401
import app.adapters.decomposition  # noqa: E402,F401


# ── 小说导入 ──
def _pick_parser(filename: str, mime: str):
    from app.core.errors import CapabilityUnsupported
    parsers = [parser_registry.create(name) for name in parser_registry.names()]
    for hint in ("", mime):
        for parser in parsers:
            if parser.can_handle(filename, hint):
                return parser
    raise CapabilityUnsupported(msg('narrative.selectTheTxtMarkdownDocxEpubOrTextOnly'))


def parse_novel(filename: str, mime: str, data: bytes):
    import io

    return parse_book_file(_pick_parser(filename, mime), filename, io.BytesIO(data))


def parse_book_file(parser, filename, stream, progress=None):
    from pathlib import PurePosixPath

    doc = parser.parse_with_progress(stream, progress)
    # 书名优先级:解析器提取的书名(如 Markdown 一级标题)> 上传文件名(去扩展名)> 兜底
    file_stem = PurePosixPath(filename.replace("\\", "/")).stem.strip()
    title = (doc.title or "").strip() or file_stem or "未命名小说"
    doc.title = title[:255]
    for ch in doc.chapters:
        if ch.title:
            ch.title = ch.title[:255]
    if not any(ch.content.strip() for ch in doc.chapters):
        from app.core.errors import CapabilityUnsupported
        raise CapabilityUnsupported(msg('narrative.theFileContainsNoTextToImport'))
    return parser.name, doc


def existing_novel(db, project_id, digest, source_format):
    return db.scalar(
        select(Novel)
        .where(
            Novel.project_id == project_id,
            Novel.original_blob_hash == digest,
            Novel.source_format == source_format,
            Novel.deleted_at.is_(None),
        )
        .order_by(Novel.created_at)
        .limit(1)
    )


def import_novel(db: Session, ctx: ProjectContext, filename: str, mime: str, data: bytes) -> Novel:
    format_name, doc = parse_novel(filename, mime, data)
    blob = cas.put_bytes(db, data, mime or "text/plain")
    db.execute(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
    existing = existing_novel(db, ctx.project.id, blob.hash, format_name)
    if existing:
        return existing
    novel = Novel(
        project_id=ctx.project.id,
        code=coding.next_code(db, ctx.project, "novel"),
        title=doc.title,
        source_format=format_name,
        original_blob_hash=blob.hash,
        created_by=ctx.user.id,
    )
    db.add(novel)
    db.flush()
    from app.modules.narrative.book_publication import write_chapters

    write_chapters(db, novel.id, ((str(ch.ordinal), ch.title, ch.content) for ch in doc.chapters), lambda _: None)
    audit.record(
        db,
        action="novel.import",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="novel",
        target_id=novel.id,
        detail={"chapters": len(doc.chapters)},
    )
    db.flush()
    return novel


def get_novel(db: Session, project_id: uuid.UUID, novel_id: uuid.UUID) -> Novel:
    n = db.get(Novel, novel_id)
    if n is None or n.project_id != project_id or n.deleted_at is not None:
        raise NotFound(msg('narrative.novelNotFound'))
    return n


def create_novel(db, ctx, title):
    novel = Novel(project_id=ctx.project.id, code=coding.next_code(db, ctx.project, "novel"),
                  title=title, source_format="original", created_by=ctx.user.id)
    db.add(novel)
    db.flush()
    add_chapter(db, ctx, novel.id, "第一章")
    return novel


def add_chapter(db, ctx, novel_id, title):
    parent = db.scalar(select(Novel).where(Novel.id == novel_id, Novel.project_id == ctx.project.id,
                                           Novel.deleted_at.is_(None)).with_for_update()
                       .execution_options(populate_existing=True))
    if not parent:
        raise NotFound(msg('narrative.novelNotFound'))
    if parent.status in {"locked", "archived"}:
        raise Locked(msg("authoring.locked"))
    last = db.scalar(select(func.max(Chapter.ordinal)).where(Chapter.novel_id == novel_id))
    chapter = Chapter(novel_id=novel_id, ordinal=(last or 0) + 1, title=title, content="")
    db.add(chapter)
    db.flush()
    return chapter


def edit_chapter(db, ctx, chapter_id, data):
    chapter = _get_chapter(db, ctx.project.id, chapter_id, lock=True)
    return save_chapter(db, chapter, data.title, data.content, data.expected_revision)


def save_chapter(db, chapter, title, content, expected_revision):
    """Apply a version-checked edit to the locked chapter."""
    if chapter.content_revision != expected_revision:
        raise Conflict(msg('narrative.thisChapterHasANewVersionPleaseSaveThe'))
    chapter.title, chapter.content = title, content
    db.flush()
    return chapter


def rename_novel(db: Session, ctx: ProjectContext, novel_id: uuid.UUID, title: str) -> Novel:
    n = get_novel(db, ctx.project.id, novel_id)
    n.title = title.strip()
    audit.record(
        db,
        action="novel.rename",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="novel",
        target_id=n.id,
        detail={"title": n.title},
    )
    db.flush()
    return n


def delete_novel(db: Session, ctx: ProjectContext, novel_id: uuid.UUID) -> None:
    """软删除小说(标记 deleted_at);章节与已落库场次保持不动,可恢复。"""
    n = get_novel(db, ctx.project.id, novel_id)
    n.deleted_at = func.now()
    audit.record(
        db,
        action="novel.delete",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="novel",
        target_id=n.id,
    )
    db.flush()


def list_novels(db: Session, project_id: uuid.UUID) -> list[Novel]:
    return list(
        db.scalars(
            select(Novel)
            .where(Novel.project_id == project_id, Novel.deleted_at.is_(None))
            .order_by(Novel.created_at.desc())
        )
    )


def list_deleted_novels(db: Session, project_id: uuid.UUID) -> list[Novel]:
    """回收站:已软删除的小说。"""
    return list(
        db.scalars(
            select(Novel)
            .where(Novel.project_id == project_id, Novel.deleted_at.is_not(None))
            .order_by(Novel.deleted_at.desc())
        )
    )


def restore_novel(db: Session, ctx: ProjectContext, novel_id: uuid.UUID) -> Novel:
    n = db.get(Novel, novel_id)
    if n is None or n.project_id != ctx.project.id or n.deleted_at is None:
        raise NotFound(msg('narrative.theNovelDoesNotExistOrHasNotBeenDeleted'))
    n.deleted_at = None
    audit.record(
        db,
        action="novel.restore",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="novel",
        target_id=n.id,
    )
    db.flush()
    return n


def chapter_directory(db: Session, novel_id: uuid.UUID):
    """Read navigation metadata without loading chapter bodies."""
    return db.execute(
        select(Chapter.id, Chapter.ordinal, Chapter.title)
        .where(Chapter.novel_id == novel_id)
        .order_by(Chapter.ordinal)
    ).mappings().all()


def directory_page(db, novel_id, limit, page, search, focus_id, strict):
    scoped = select(Chapter.id, Chapter.ordinal, Chapter.title).where(Chapter.novel_id == novel_id)
    total = db.scalar(select(func.count()).select_from(scoped.subquery()))
    ordered = scoped.order_by(Chapter.ordinal, Chapter.id)
    focus = db.execute(scoped.where(Chapter.id == focus_id)).first() if focus_id else None
    if not focus and not (strict and focus_id):
        focus = db.execute(ordered.limit(1)).first()
    previous = following = None
    if focus:
        previous = db.scalar(select(Chapter.id).where(Chapter.novel_id == novel_id, Chapter.ordinal < focus.ordinal)
                             .order_by(Chapter.ordinal.desc()).limit(1))
        following = db.scalar(select(Chapter.id).where(Chapter.novel_id == novel_id, Chapter.ordinal > focus.ordinal)
                              .order_by(Chapter.ordinal).limit(1))
    matched = total
    if search:
        pred = Chapter.title.icontains(search, autoescape=True)
        if search.isascii() and search.isdecimal() and len(search) <= 9:
            pred = or_(pred, Chapter.ordinal == int(search))
        ordered = ordered.where(pred)
        matched = db.scalar(select(func.count()).select_from(scoped.where(pred).subquery()))
    if page is None:
        page = 0 if search or not focus else (focus.ordinal - 1) // limit
    page = max(0, min(page, (matched - 1) // limit))
    rows = db.execute(ordered.limit(limit).offset(page * limit)).mappings().all()
    return dict(chapters=rows, total=total, matched=matched, page=page,
                focus_id=focus.id if focus else None, previous_id=previous, next_id=following)


def chapters_of(db: Session, novel_id: uuid.UUID) -> list[Chapter]:
    return list(
        db.scalars(select(Chapter).where(Chapter.novel_id == novel_id).order_by(Chapter.ordinal))
    )


def _get_chapter(
    db: Session, project_id: uuid.UUID, chapter_id: uuid.UUID, *,
    allow_archived=False, lock=False, for_edit=False,
) -> Chapter:
    return chapter_with_title(
        db, project_id, chapter_id, allow_archived=allow_archived, lock=lock, for_edit=for_edit,
    )[0]


def chapter_with_title(
    db: Session, project_id: uuid.UUID, chapter_id: uuid.UUID, *,
    allow_archived=False, lock=False, for_edit=False,
) -> tuple[Chapter, str]:
    query = (
        select(Chapter, Novel.status, Novel.title)
        .join(Novel)
        .where(Chapter.id == chapter_id, Novel.project_id == project_id)
    )
    if not allow_archived:
        query = query.where(Novel.deleted_at.is_(None))
    if lock:
        query = query.with_for_update().execution_options(populate_existing=True)
    row = db.execute(query).one_or_none()
    if row is None:
        raise NotFound(msg('narrative.theChapterDoesNotExist'))
    chapter, status, title = row
    if (for_edit or lock) and status in {"locked", "archived"}:
        raise Locked(msg("authoring.locked"))
    return chapter, title


# ── 剧本 / 场次 ──
def create_script(
    db: Session, ctx: ProjectContext, title: str, *, script_id: uuid.UUID | None = None
) -> Script:
    s = Script(
        id=script_id,
        project_id=ctx.project.id,
        code=coding.next_code(db, ctx.project, "script"),
        title=title,
        created_by=ctx.user.id,
    )
    db.add(s)
    db.flush()
    return s


def list_scripts(db: Session, project_id: uuid.UUID) -> list[schemas.ScriptOut]:
    counts = (select(Scene.script_id.label("id"),
                     func.sum(func.jsonb_array_length(Scene.script_blocks)).label("blocks"),
                     func.count().filter(Scene.script_anchor != "preamble").label("headings"))
              .where(Scene.project_id == project_id, Scene.deleted_at.is_(None),
                     Scene.script_position.is_not(None))
              .group_by(Scene.script_id).subquery())
    query = (select(Script, counts.c.blocks, counts.c.headings)
             .outerjoin(counts, counts.c.id == Script.id)
             .where(Script.project_id == project_id, Script.deleted_at.is_(None))
             .order_by(Script.created_at.desc()))
    result = []
    for script, blocks, headings in db.execute(query):
        item = schemas.ScriptOut.model_validate(script)
        legacy = script.legacy_blocks or []
        item.block_count = len(legacy) if legacy else (blocks or 0)
        item.scene_count = sum(b.get("block_type") == "scene_heading" for b in legacy) if legacy else (headings or 0)
        result.append(item)
    return result


def list_scenes(db: Session, project_id: uuid.UUID, script_id: uuid.UUID) -> list[Scene]:
    _get_script(db, project_id, script_id)
    return list(
        db.scalars(
            select(Scene)
            .where(
                Scene.script_id == script_id,
                Scene.project_id == project_id,
                Scene.deleted_at.is_(None),
                or_(Scene.script_anchor.is_(None), Scene.script_position.is_not(None)),
            )
            .order_by(Scene.ordinal)
        )
    )


def list_all_scenes(
    db: Session,
    project_id: uuid.UUID,
    novel_id: uuid.UUID | None = None,
    chapter_id: uuid.UUID | None = None,
) -> list[schemas.SceneListItem]:
    """Return each scene with its source and the planned duration of its live shots."""
    from app.modules.narrative.sources import chapter_index

    chapters = chapter_index(project_id)
    # Storyboards are editable JSON. Legacy durations can be text or empty.
    raw_duration = Shot.storyboard["duration_sec"].astext
    seconds = case(
        (func.pg_input_is_valid(raw_duration, "double precision"), cast(raw_duration, Float)),
    )
    planned_seconds = case(((seconds > 0) & (seconds < float("inf")), seconds))
    timing = (
        select(
            Shot.scene_id,
            func.count().label("shot_count"),
            func.count(planned_seconds).label("timed_shot_count"),
            func.sum(planned_seconds).label("planned_seconds"),
        )
        .where(Shot.project_id == project_id, Shot.deleted_at.is_(None))
        .group_by(Shot.scene_id)
        .subquery()
    )
    stmt = (
        select(
            Scene,
            chapters.c.id.label("chapter_id"),
            chapters.c.ordinal.label("chapter_ordinal"),
            chapters.c.title.label("chapter_title"),
            chapters.c.novel_id, chapters.c.novel_title,
            func.coalesce(timing.c.shot_count, 0).label("shot_count"),
            func.coalesce(timing.c.timed_shot_count, 0).label("timed_shot_count"),
            func.coalesce(timing.c.planned_seconds, 0).label("planned_seconds"),
            case((Script.deleted_at.is_(None), Script.title)).label("script_title"),
        )
        .select_from(Scene).join(
            Script, (Script.id == Scene.script_id) & (Script.project_id == project_id),
        )
        .options(defer(Scene.script_blocks), defer(Scene.legacy_body))
        .outerjoin(
            chapters,
            func.coalesce(Scene.adapted_from_chapter_id, Script.source_chapter_id) == chapters.c.id,
        )
        .outerjoin(timing, timing.c.scene_id == Scene.id)
        .where(Scene.project_id == project_id, Scene.deleted_at.is_(None),
               or_(Scene.script_anchor.is_(None), Scene.script_position.is_not(None), timing.c.shot_count > 0))
    )
    if chapter_id is not None:
        stmt = stmt.where(chapters.c.id == chapter_id)
    if novel_id is not None:
        stmt = stmt.where(chapters.c.novel_id == novel_id)

    out: list[schemas.SceneListItem] = []
    stmt = stmt.order_by(Scene.script_id, Scene.script_position.asc().nulls_last(), Scene.ordinal, Scene.id)
    for row in db.execute(stmt):
        sc = row.Scene
        out.append(
            schemas.SceneListItem(
                id=sc.id,
                code=sc.code,
                ordinal=sc.ordinal,
                title=sc.title,
                summary=sc.summary,
                shot_count=row.shot_count,
                timed_shot_count=row.timed_shot_count,
                planned_seconds=row.planned_seconds,
                script_id=sc.script_id,
                script_title=row.script_title,
                removed_from_script=sc.removed_from_script,
                chapter_id=row.chapter_id,
                chapter_ordinal=row.chapter_ordinal,
                chapter_title=row.chapter_title,
                novel_id=row.novel_id,
                novel_title=row.novel_title,
            )
        )
    return out


def _get_script(
    db: Session, project_id: uuid.UUID, script_id: uuid.UUID, *, lock: bool = False
) -> Script:
    # A previously loaded ORM instance can outlive a concurrent deletion.
    # Resolve ownership and availability in the query acquiring the lock.
    if lock:
        s = db.scalar(
            select(Script)
            .where(
                Script.id == script_id, Script.project_id == project_id, Script.deleted_at.is_(None)
            )
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    else:
        s = db.get(Script, script_id)
    if s is None or s.project_id != project_id or s.deleted_at is not None:
        raise NotFound(msg('narrative.theScriptDoesNotExist'))
    return s


def get_script(db: Session, project_id: uuid.UUID, script_id: uuid.UUID) -> Script:
    return _get_script(db, project_id, script_id)


def rename_script(db: Session, ctx: ProjectContext, script_id: uuid.UUID, title: str) -> Script:
    script = _get_script(db, ctx.project.id, script_id)
    previous = script.title
    script.title = title
    audit.record(
        db,
        action="script.rename",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="script",
        target_id=script.id,
        detail={"previous_title": previous, "title": title},
    )
    db.flush()
    return script


def delete_script(db: Session, ctx: ProjectContext, script_id: uuid.UUID) -> None:
    """软删除剧本(标记 deleted_at);其下已落库场次/镜头保持不动。"""
    s = _get_script(db, ctx.project.id, script_id)
    s.deleted_at = func.now()
    audit.record(
        db,
        action="script.delete",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="script",
        target_id=s.id,
    )
    db.flush()


# ── 剧本正文(typed blocks)──
_BLOCK_TYPES = set(SCRIPT_BLOCK_TYPES)


def _normalize_blocks(blocks, previous=()) -> list[dict]:
    """把 ScriptBlock / DTO / dict 统一规整为可入库的 dict,并补稳定 id。

    丢弃未知 block_type 与空文本块;text 去除首尾空白。
    """
    out: list[dict] = []
    for b in blocks or []:
        if isinstance(b, dict):
            btype = b.get("block_type") or b.get("type")
            text = b.get("text", "")
            bid = b.get("id")
        else:  # pydantic 模型(ScriptBlock / ScriptBlockDTO)
            btype = getattr(b, "block_type", None)
            text = getattr(b, "text", "")
            bid = getattr(b, "id", None)
        if btype not in _BLOCK_TYPES:
            continue
        text = (text or "").strip()
        if not text:
            continue
        out.append({"id": bid, "block_type": btype, "text": text})
    if any(not b["id"] for b in out):
        from difflib import SequenceMatcher
        old = [(b["block_type"], b["text"]) for b in previous]
        new = [(b["block_type"], b["text"]) for b in out]
        taken = {b["id"] for b in out if b["id"]}
        for a, b, size in SequenceMatcher(None, old, new, autojunk=False).get_matching_blocks():
            for offset in range(size):
                target = out[b + offset]
                old_id = previous[a + offset].get("id")
                if not target["id"] and old_id and old_id not in taken:
                    target["id"] = old_id
                    taken.add(old_id)
        for block in out:
            if not block["id"]:
                block["id"] = uuid.uuid4().hex
    screenplay.assert_unique_ids(out)
    return out


def generate_script_from_chapter(
    db: Session, ctx: ProjectContext, data: schemas.GenerateScriptIn
) -> Script:
    """小说→剧本:用改编策略把章节改编成剧本正文,新建一条 Script 落库。

    S3:自动注入设定库上下文(该章出现的设定 + 全局世界观/体系),改编遵守既定人设。
    """
    ch = _get_chapter(db, ctx.project.id, data.chapter_id)
    db.scalar(select(Chapter.id).where(Chapter.id == ch.id).with_for_update())
    existing = db.scalar(
        select(Script)
        .where(
            Script.project_id == ctx.project.id,
            Script.source_chapter_id == ch.id,
            Script.deleted_at.is_(None),
        )
        .order_by(Script.created_at, Script.id)
        .limit(1)
    )
    if existing:
        return existing
    strat = _strategy(db, ctx.project.id, data.strategy, data.model_provider, ctx.user.id)
    from app.modules.setting.service import settings_context  # 局部导入避免循环依赖

    context = settings_context(db, ctx.project.id, ch.novel_id, ch.ordinal, subject_text=ch.content or "")
    adapted = strat.adapt_chapter_to_script(ch.content, context)
    blocks = _normalize_blocks(adapted)
    source_headings = [
        b for b in adapted if (b.get("block_type") if isinstance(b, dict) else b.block_type) == "scene_heading"
        and (b.get("text", "") if isinstance(b, dict) else b.text).strip()
    ]
    headings = [b for b in blocks if b["block_type"] == "scene_heading"]
    elements = {}
    for block, source in zip(headings, source_headings):
        if not isinstance(source, dict) and source.scene_elements is not None:
            elements["heading/" + block["id"]] = source.scene_elements
    title = (data.title or ch.title or "未命名剧本").strip() or "未命名剧本"
    db.scalar(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
    script = Script(
        project_id=ctx.project.id,
        code=coding.next_code(db, ctx.project, "script"),
        title=title,
        source_chapter_id=ch.id,
        created_by=ctx.user.id,
    )
    db.add(script)
    db.flush()
    screenplay.write(db, script, blocks, elements)
    audit.record(
        db,
        action="script.generate",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="script",
        target_id=script.id,
        detail={"chapter_id": str(ch.id), "blocks": len(blocks), "strategy": strat.name},
    )
    return script


def update_script_blocks(
    db: Session, ctx: ProjectContext, script_id: uuid.UUID, blocks, expected_revision=None
) -> Script:
    """Accept a whole-document edit and persist its changed scenes in one transaction."""
    script = _get_script(db, ctx.project.id, script_id, lock=True)
    if script.status == "locked":
        raise Locked(msg('narrative.theScriptIsLockedPleaseUnlockItFirst'))
    scenes = screenplay.locked_scenes(db, script)
    if expected_revision is not None and script.content_revision != expected_revision:
        raise Conflict(msg('narrative.theScriptHasBeenModifiedOnOtherPagesOr'))
    normalized = _normalize_blocks(blocks, script.content_blocks)
    screenplay.write(db, script, normalized, locked=scenes)
    audit.record(
        db,
        action="script.update_blocks",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="script",
        target_id=script.id,
        detail={"blocks": len(normalized)},
    )
    db.flush()
    return script


def _production_scope(db: Session, project_id: uuid.UUID, script_id: uuid.UUID):
    """Both the overview and its drill-down use the same live roster and shot references."""
    from app.kernel.graph import active_asset_shot_refs
    from app.models.asset import Asset
    from app.models.narrative import SceneElement
    from app.models.shot import ShotAssetRef

    _get_script(db, project_id, script_id)
    current = select(Scene.id, Scene.title, Scene.ordinal, Scene.script_position).where(
        Scene.script_id == script_id,
        Scene.project_id == project_id,
        Scene.deleted_at.is_(None),
        or_(Scene.script_anchor.is_(None), Scene.script_position.is_not(None)),
    ).cte("current_scenes")
    scenes_with_shots = select(
        current.c.id, current.c.title, current.c.ordinal, current.c.script_position,
        func.count(Shot.id).label("shots"),
    ).select_from(current).outerjoin(
        Shot,
        (Shot.scene_id == current.c.id)
        & (Shot.project_id == project_id)
        & Shot.deleted_at.is_(None),
    ).group_by(*current.c).subquery()
    ids = select(current.c.id)
    members = select(SceneElement.asset_id, SceneElement.scene_id).where(
        SceneElement.scene_id.in_(ids),
        SceneElement.active.is_(True),
        SceneElement.asset_id.is_not(None),
    )
    refs = active_asset_shot_refs(ShotAssetRef.asset_id, Shot.scene_id).where(Scene.id.in_(ids))
    uses = members.union(refs).subquery()
    assets_in_script = select(Asset.id, Asset.type, Asset.name, uses.c.scene_id).join(
        uses, uses.c.asset_id == Asset.id,
    ).where(Asset.project_id == project_id, Asset.deleted_at.is_(None)).subquery()

    return scenes_with_shots, assets_in_script


def script_stats(db: Session, project_id: uuid.UUID, script_id: uuid.UUID):
    scenes_with_shots, assets_in_script = _production_scope(db, project_id, script_id)
    scenes, shots = db.execute(select(
        func.count(), func.coalesce(func.sum(scenes_with_shots.c.shots), 0),
    ).select_from(scenes_with_shots)).one()
    counts = db.execute(select(
        assets_in_script.c.type, func.count(func.distinct(assets_in_script.c.id)),
    ).group_by(assets_in_script.c.type))
    return {"scenes": scenes, "shots": int(shots), "assets": dict(counts.all())}


def script_production_details(db: Session, project_id: uuid.UUID, script_id: uuid.UUID):
    scenes_with_shots, assets_in_script = _production_scope(db, project_id, script_id)
    sc, asset = scenes_with_shots.c, assets_in_script.c
    rows = db.execute(
        select(sc.id.label("scene_id"), sc.title, sc.ordinal, sc.shots,
               asset.id.label("asset_id"), asset.type, asset.name)
        .select_from(scenes_with_shots.outerjoin(assets_in_script, asset.scene_id == sc.id))
        .order_by(sc.script_position.asc().nulls_last(), sc.ordinal, sc.id, asset.name, asset.id)
    )
    scenes = {}
    assets = {}
    for row in rows:
        scenes.setdefault(row.scene_id, {
            "id": row.scene_id, "title": row.title, "ordinal": row.ordinal, "shots": row.shots,
        })
        if row.asset_id:
            item = assets.setdefault(row.asset_id, {
                "id": row.asset_id, "type": row.type, "name": row.name, "scene_ids": [],
            })
            item["scene_ids"].append(row.scene_id)
    return {"scenes": list(scenes.values()), "assets": list(assets.values())}


def export_script_fountain(db: Session, project_id: uuid.UUID, script_id: uuid.UUID) -> str:
    """把剧本正文导出为 Fountain(行业标准纯文本剧本格式)。"""
    script = _get_script(db, project_id, script_id)
    return _to_fountain(script.title, script.content_blocks or [])


def _group_blocks_into_scenes(blocks: list[dict]) -> list[tuple[str | None, str]]:
    """按 scene_heading 把剧本块分组为若干场景,返回 [(场景头文本, 该场正文)]。

    场景正文把角色/对白/动作等块渲染成可供下游(拆镜头/抽实体)阅读的文本。
    scene_heading 之前的零散块(若有)归入一个无标题的前导场景。
    """
    from app.models.narrative import render_scene_body

    return [
        (group[0]["text"] if group[0]["block_type"] == "scene_heading" else None,
         render_scene_body(group))
        for group in screenplay.sections(blocks)
    ]


def _script_to_plain_text(blocks: list[dict]) -> str:
    """把整篇剧本块拼成纯文本(供实体抽取)。"""
    parts = []
    for _title, body in _group_blocks_into_scenes(blocks):
        if _title:
            parts.append(_title)
        if body:
            parts.append(body)
    return "\n".join(parts).strip()


def _break_down_scenes(
    db, project_id, strategy, chapter_id, scenes, previous=None, checkpoint=None
):
    from app.core.errors import AppError, ProviderError
    from app.modules.narrative.scene_progress import PENDING_MESSAGE

    saved = (previous or {}).get("scenes", [])
    for index, scene in enumerate(scenes):
        if index < len(saved) and not saved[index].get("error") and saved[index].get("shots"):
            scenes[index] = schemas.SceneSuggestionOut.model_validate(saved[index])
            scenes[index].breakdown_status = "succeeded"
        else:
            scene.breakdown_status = "pending"
            scene.error = PENDING_MESSAGE
    result = schemas.DecomposeOut(strategy=strategy.name, scenes=scenes)
    for scene in result.scenes:
        if scene.breakdown_status == "succeeded":
            continue
        scene.breakdown_status = "running"
        if checkpoint:
            # Publish the previous outcome and the next scene before its model call.
            checkpoint(result)
        try:
            text = scene.body or scene.summary or scene.title
            record = db.get(Scene, scene.scene_id) if scene.scene_id else None
            drafts = breakdown.suggest(db, strategy, project_id, text, chapter_id, scene=record)
            if not drafts:
                raise ProviderError(msg('narrative.theModelDidNotReturnAnyShotsPleaseTry'))
            scene.shots = [schemas.ShotBrief(**draft.model_dump()) for draft in drafts]
            scene.error = None
            scene.breakdown_status = "succeeded"
        except Exception as exc:
            scene.error = exc.message if isinstance(exc, AppError) else "未取得有效分镜，请重试此场"
            scene.breakdown_status = "failed"
    return result


def decompose_script(
    db: Session,
    project_id: uuid.UUID,
    script_id: uuid.UUID,
    strategy_name: str | None,
    *,
    previous=None,
    checkpoint=None,
    model_provider=None, user_id=None,
) -> schemas.DecomposeOut:
    script = _get_script(db, project_id, script_id)
    strategy = _strategy(db, project_id, strategy_name, model_provider, user_id)
    chapter = db.get(Chapter, script.source_chapter_id) if script.source_chapter_id else None
    from app.modules.narrative.tool_tasks import fingerprint

    records = {sc.script_anchor: sc for sc in script.screenplay}
    scenes = []
    for position, group in enumerate(screenplay.sections(script.content_blocks or []), 1):
        record = records.get(screenplay.anchor(group))
        body = screenplay.render_scene_body(group)
        scenes.append(schemas.SceneSuggestionOut(
            scene_id=record.id if record else None,
            source_revision=fingerprint(group) if record else None,
            title=screenplay.title(group, position),
            body=body,
            summary=body[:30].replace("\n", " "),
            source_chapter_ordinal=chapter.ordinal if chapter else None,
        ))
    return _break_down_scenes(db, project_id, strategy, script.source_chapter_id, scenes, previous, checkpoint)


def _to_fountain(title: str, blocks: list[dict]) -> str:
    lines: list[str] = [f"Title: {title}", ""]
    for b in blocks:
        btype = b.get("block_type")
        text = (b.get("text") or "").strip()
        if not text:
            continue
        if btype == "scene_heading":
            lines += ["", text.upper()]
        elif btype == "action":
            lines += ["", text]
        elif btype == "character":
            lines += ["", text.upper()]
        elif btype == "parenthetical":
            inner = text.strip("()")
            lines.append(f"({inner})")
        elif btype == "dialogue":
            lines.append(text)
        elif btype == "transition":
            lines += ["", text.upper()]
    return "\n".join(lines).strip() + "\n"


# ── AI 拆解 ──
def _llm_config(db: Session, project_id: uuid.UUID, model_provider=None, user_id=None):
    from app.modules.generation.channels import llm_config, selected_llm

    if model_provider:
        return selected_llm(db, project_id, model_provider, user_id=user_id)
    return llm_config(db, project_id, user_id)


def _strategy(db: Session, project_id: uuid.UUID, name: str | None, model_provider=None, user_id=None):
    if name == "mock":
        return decomposition_registry.create("mock")
    pc = _llm_config(db, project_id, model_provider, user_id)
    # 未显式指定:配了 LLM 则自动用云模型,否则回落默认(mock)
    chosen = name or ("cloud_llm" if pc is not None else settings.decomposition_strategy)
    kwargs = {}
    if chosen == "cloud_llm" and pc is not None:
        from app.core.crypto import decrypt

        kwargs = {
            "base_url": pc.endpoint,
            "api_key": decrypt(pc.credentials_encrypted),
            "model": (pc.config or {}).get("model"),
            "sdk_provider": (pc.config or {}).get("sdk_provider", "openai"),
        }
    return decomposition_registry.create(chosen, **kwargs)


def decompose_chapter(db: Session, project_id: uuid.UUID, chapter_id: uuid.UUID, strategy_name: str | None,
                      *, previous=None, checkpoint=None, model_provider=None, user_id=None) -> schemas.DecomposeOut:
    ch = _get_chapter(db, project_id, chapter_id)
    strategy = _strategy(db, project_id, strategy_name, model_provider, user_id)
    if previous and previous.get("scenes"):
        scenes = [schemas.SceneSuggestionOut.model_validate(scene) for scene in previous["scenes"]]
    else:
        scenes = [
            schemas.SceneSuggestionOut(
                title=s.title, summary=s.summary, body=s.body, source_chapter_ordinal=ch.ordinal
            )
            for s in strategy.suggest_scenes(ch.content)
        ]
    return _break_down_scenes(db, project_id, strategy, ch.id, scenes, previous, checkpoint)


@dataclass
class SceneSaveTarget:
    suggestion: schemas.SceneSuggestionOut
    source_key: str
    scene: Scene | None
    existing_shots: int

    @property
    def effect(self):
        if self.suggestion.error or self.suggestion.breakdown_status in {"pending", "running", "failed"}:
            return "unfinished"
        if self.scene is None:
            return "create"
        if self.existing_shots:
            return "keep"
        return "fill" if self.suggestion.shots else "unchanged"


def _scene_save_plan(
    db: Session, ctx: ProjectContext, script_id: uuid.UUID, data: schemas.ApplyScenesIn,
    *, lock: bool,
):
    from app.modules.narrative.tool_tasks import fingerprint

    script = _get_script(db, ctx.project.id, script_id, lock=lock)
    chapter_id = data.chapter_id or script.source_chapter_id
    if chapter_id:
        _get_chapter(db, ctx.project.id, chapter_id, allow_archived=data.chapter_id is None)
    # Manual edits, removal, restoration and single-scene breakdown lock the scene too.
    # Take the scene locks before the project/coding lock used when allocating new shots.
    scoped = (
        select(Scene)
        .where(
            Scene.script_id == script.id,
            Scene.project_id == ctx.project.id,
            Scene.deleted_at.is_(None),
        )
        .order_by(Scene.ordinal, Scene.id)
    )
    if lock:
        scoped = scoped.with_for_update().execution_options(populate_existing=True)
    previous = db.scalars(scoped).all()
    if lock:
        db.scalar(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
    active_counts = dict(
        db.execute(
            select(Shot.scene_id, func.count())
            .join(Scene, Scene.id == Shot.scene_id)
            .where(
                Scene.script_id == script.id,
                Shot.project_id == ctx.project.id,
                Shot.deleted_at.is_(None),
            )
            .group_by(Shot.scene_id)
        ).all()
    )
    keyed = {old.source_key: old for old in previous if old.source_key}
    by_id = {row.id: row for row in previous}
    legacy = defaultdict(deque)
    removed_identities = set()
    for old in previous:
        if old.adapted_from_chapter_id != chapter_id:
            continue
        text = (old.body or "").strip() or (old.summary or "").strip()
        identity = ((old.title or "").strip(), text)
        if old.removed_from_script:
            removed_identities.add(identity)
        elif not old.source_key or old.script_position is not None:
            legacy[identity].append(old)
    occurrences = Counter()
    plan = []
    matched = set()
    # Include failed scenes while positioning the plan. A later retry uses their original slots.
    for sc in data.scenes:
        identity = (sc.title.strip(), sc.body.strip() or sc.summary.strip())
        key = fingerprint([str(chapter_id or ""), *identity, occurrences[identity]])
        occurrences[identity] += 1
        if sc.scene_id:
            scene = by_id.get(sc.scene_id)
            if (not scene or scene.script_position is None or
                scene.adapted_from_chapter_id != chapter_id or
                sc.source_revision != fingerprint(scene.script_blocks)):
                raise Conflict(
                    msg("narrative.thisStoryboardSuggestionCorrespondsToTheSceneBeingModified")
                )
        else:
            scene = keyed.get(key)
            if scene and scene.script_anchor and scene.script_position is None:
                raise Conflict(msg('narrative.thisSceneHasBeenRemovedFromTheScriptPleaseCheck'))
            if scene and scene.script_anchor and identity != ((scene.title or "").strip(),
                        (scene.body or "").strip() or (scene.summary or "").strip()):
                raise Conflict(
                    msg("narrative.thisStoryboardSuggestionCorrespondsToTheSceneBeingModified")
                )
        if scene is None:
            candidates = legacy[identity]
            while candidates and candidates[0].id in matched:
                candidates.popleft()
            if candidates:
                scene = candidates.popleft()
            elif identity in removed_identities:
                raise Conflict(msg('narrative.thisSceneHasBeenRemovedFromTheScriptPleaseCheck'))
        if scene is not None:
            if scene.id in matched:
                raise Conflict(msg('narrative.theSameStoryboardWasSuggestedTwiceForTheSame'))
            matched.add(scene.id)
        plan.append(SceneSaveTarget(sc, key, scene, active_counts.get(scene.id, 0) if scene else 0))
    return plan, chapter_id, previous


def _preview(script_id, chapter_id, plan):
    from app.modules.narrative.tool_tasks import fingerprint

    rows = []
    targets = []
    for i, target in enumerate(plan):
        effect = target.effect
        scene_id = target.scene.id if target.scene else None
        shots = target.suggestion.shots
        rows.append(schemas.SceneSaveEffect(
            suggestion_index=i, scene_id=scene_id, effect=effect,
            shots_added=len(shots) if effect in {"create", "fill"} else 0,
            shots_kept=target.existing_shots if effect == "keep" else 0,
        ))
        targets.append((target.source_key, scene_id, target.existing_shots, effect, shots))
    counts = Counter(row.effect for row in rows)
    return schemas.SceneSavePreview(
        revision=fingerprint([script_id, chapter_id, targets]),
        new_scenes=counts["create"],
        new_scene_shots=sum(row.shots_added for row in rows if row.effect == "create"),
        empty_scenes=counts["fill"],
        fill_shots=sum(row.shots_added for row in rows if row.effect == "fill"),
        populated_scenes=counts["keep"], kept_shots=sum(row.shots_kept for row in rows),
        unfinished_scenes=counts["unfinished"], rows=rows,
    )


def preview_scenes(
    db: Session, ctx: ProjectContext, script_id: uuid.UUID, data: schemas.ApplyScenesIn
):
    plan, chapter_id, _ = _scene_save_plan(db, ctx, script_id, data, lock=False)
    return _preview(script_id, chapter_id, plan)


def apply_scenes(
    db: Session, ctx: ProjectContext, script_id: uuid.UUID, data: schemas.ApplyScenesIn
) -> list[schemas.AppliedSceneOut]:
    plan, chapter_id, previous = _scene_save_plan(db, ctx, script_id, data, lock=True)
    if data.expected_plan and data.expected_plan != _preview(script_id, chapter_id, plan).revision:
        raise Conflict(msg('narrative.ifThereHaveBeenChangesToTheScenesOr'))
    last_ordinal = db.scalar(
        select(func.coalesce(func.max(Scene.ordinal), 0)).where(Scene.script_id == script_id)
    )
    base_ord = last_ordinal
    for index, target in enumerate(plan, 1):
        if target.scene:
            base_ord = min(base_ord, target.scene.ordinal - index)
    occupied = {scene.ordinal for scene in previous}

    codes = iter(coding.reserve_codes(
        db, ctx.project, "scene", sum(target.effect == "create" for target in plan)
    ))
    pending = []
    drafts = []
    for i, target in enumerate(plan, 1):
        effect = target.effect
        if effect == "unfinished":
            continue
        sc, scene = target.suggestion, target.scene
        is_new = scene is None
        if scene is None:
            ordinal = base_ord + i
            if ordinal < 1 or ordinal in occupied:
                ordinal = last_ordinal + 1
            last_ordinal = max(last_ordinal, ordinal)
            occupied.add(ordinal)
            scene = Scene(
                project_id=ctx.project.id,
                script_id=script_id,
                code=next(codes),
                ordinal=ordinal,
                title=sc.title,
                summary=sc.summary,
                body=sc.body,
                adapted_from_chapter_id=chapter_id,
                created_by=ctx.user.id,
            )
            db.add(scene)
        scene.source_key = target.source_key
        added = 0
        if effect in {"create", "fill"} and sc.shots:
            drafts.append((scene, sc.shots))
            added = len(sc.shots)
        pending.append((scene, is_new, added, target.existing_shots))
    db.flush()
    if drafts:
        breakdown.fill_empty_scenes(db, ctx, drafts, previous)
    applied = [
        schemas.AppliedSceneOut(
            **schemas.SceneOut.model_validate(scene).model_dump(),
            scene_created=is_new, shots_added=added, shots_kept=kept,
        )
        for scene, is_new, added, kept in pending
    ]
    audit.record(
        db,
        action="narrative.apply_scenes",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="script",
        target_id=script_id,
        detail={"scenes": len(applied), "shots_added": sum(row.shots_added for row in applied)},
    )
    db.flush()
    return applied


def extract_entities(
    db: Session, project_id: uuid.UUID, data: schemas.ExtractEntitiesIn, strategy_name: str | None,
    *, model_provider=None, user_id=None,
) -> list[schemas.EntityDraftOut]:
    text = data.text
    if text is None and data.script_id:
        script = _get_script(db, project_id, data.script_id)
        text = _script_to_plain_text(script.content_blocks or [])
        if script.source_chapter_id:
            chapter = _get_chapter(db, project_id, script.source_chapter_id, allow_archived=True)
            text = f"仅抽取本剧本涉及的资产。原章用于核实身份和外观。\n【剧本】\n{text}\n【原章】\n{chapter.content}"
        if script.screenplay:
            from app.modules.narrative.scene_elements import extract_for_script
            return extract_for_script(db, script, _strategy(db, project_id, strategy_name, model_provider, user_id), text)
    if text is None and data.chapter_id:
        text = _get_chapter(db, project_id, data.chapter_id).content
    if not text:
        raise NotFound(msg('narrative.provideTextScriptIdOrChapterId'))
    drafts = _strategy(db, project_id, strategy_name, model_provider, user_id).extract_entities(text)
    return [schemas.EntityDraftOut(type=d.type, name=d.name, summary=d.summary, evidence=d.evidence) for d in drafts]


def apply_entities(db: Session, ctx: ProjectContext, data: schemas.ApplyEntitiesIn) -> list:
    from app.core.errors import AppError
    from app.modules.asset.story_sources import resolve, scope_for

    if data.script_id:
        _get_script(db, ctx.project.id, data.script_id)
    if data.chapter_id:
        _get_chapter(db, ctx.project.id, data.chapter_id)
    scope = scope_for(db, data.script_id, data.chapter_id)
    created = []
    first_issue = None
    for index, e in enumerate(data.entities):
        try:
            with db.begin_nested():
                try:
                    kind = AssetType(e.type)
                except ValueError as exc:
                    raise Conflict(msg('narrative.unrecognizedAssetType')) from exc
                member = None
                if e.scene_id or e.element_id:
                    from app.models.narrative import SceneElement
                    scene = db.scalar(select(Scene).where(
                        Scene.id == e.scene_id, Scene.project_id == ctx.project.id, Scene.script_id == data.script_id,
                        Scene.script_position.is_not(None), Scene.deleted_at.is_(None)).with_for_update())
                    member = db.get(SceneElement, e.element_id) if e.element_id else None
                    if (not scene or not member or not member.active or member.scene_id != scene.id
                            or member.kind != e.type or member.name != e.name or member.evidence != e.evidence):
                        raise Conflict(
                            msg("narrative.thisSceneMaterialHasBeenUpdatedPleaseReviewIt")
                        )
                a = resolve(
                    db,
                    ctx,
                    kind,
                    e.name,
                    e.summary,
                    source_type="scene" if member else ("script" if data.script_id else "chapter"),
                    source_id=member.scene_id if member else data.script_id or data.chapter_id,
                    scope=scope_for(db, scene.script_id, scene.adapted_from_chapter_id)
                    if member
                    else scope,
                    chosen=e.asset_id or (member.asset_id if member and not e.separate else None),
                    separate=e.separate,
                    evidence=e.evidence,
                )
                if member and member.asset_id != a.id:
                    from app.modules.narrative.scene_elements import update_look
                    update_look(db, ctx, member.scene_id, member.id, schemas.SceneElementEdit(asset_id=a.id))
        except AppError as exc:
            if first_issue is None:
                first_issue = exc
                exc.detail["index"] = index
            continue
        if a not in created:
            created.append(a)
    if first_issue:
        if created:
            # A suggested match may point to an asset created by a sibling in this request.
            # Persist it and its source link before returning it for human confirmation.
            db.commit()
        first_issue.detail["saved_assets"] = len(created)
        raise first_issue
    return created
