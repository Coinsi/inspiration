"""timeline 业务:时间线组装、成片(cut)、定剪冻结基线、基线对比。"""

import uuid

from sqlalchemy import and_, case, func, select
from sqlalchemy.orm import Session

from app.core import audit
from app.core.deps import ProjectContext
from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.kernel.versioning import VersioningService
from app.models.enums import CutKind, VersionStatus
from app.models.generation import Generation
from app.models.shot import Shot
from app.models.timeline import Cut, Timeline, TimelineItem
from app.models.versioning import Baseline, BaselineItem, Version
from app.modules.timeline import schemas
from app.platform import coding


def create_timeline(db: Session, ctx: ProjectContext, data: schemas.TimelineIn) -> Timeline:
    t = Timeline(project_id=ctx.project.id, name=data.name, kind=data.kind, created_by=ctx.user.id)
    db.add(t)
    db.flush()
    return t


def list_timelines(db: Session, project_id: uuid.UUID):
    clip_count = (
        select(func.count(TimelineItem.id))
        .where(TimelineItem.timeline_id == Timeline.id)
        .scalar_subquery()
    )
    # Use the first picture clip's pinned take, or its shot's selected take.
    poster = (
        select(
            func.coalesce(
                Generation.thumbnail_hash,
                case((Generation.output_type == "image", Generation.output_blob_hash)),
            )
        )
        .select_from(TimelineItem)
        .outerjoin(Shot, and_(Shot.id == TimelineItem.shot_id, Shot.project_id == project_id))
        .outerjoin(
            Generation,
            and_(
                Generation.id
                == func.coalesce(TimelineItem.generation_id, Shot.selected_generation_id),
                Generation.project_id == project_id,
            ),
        )
        .where(TimelineItem.timeline_id == Timeline.id)
        .order_by(TimelineItem.ordinal, TimelineItem.id)
        .limit(1)
        .scalar_subquery()
    )
    query = (
        select(
            Timeline.id,
            Timeline.name,
            Timeline.kind,
            Timeline.created_at,
            Timeline.updated_at,
            clip_count.label("clip_count"),
            poster.label("poster_hash"),
        )
        .where(Timeline.project_id == project_id, Timeline.deleted_at.is_(None))
        .order_by(Timeline.created_at.desc(), Timeline.id)
    )
    return db.execute(query).mappings().all()


def _get_timeline(db: Session, project_id: uuid.UUID, timeline_id: uuid.UUID) -> Timeline:
    t = db.get(Timeline, timeline_id)
    if t is None or t.project_id != project_id or t.deleted_at is not None:
        raise NotFound(msg('timeline.theTimelineDoesNotExist'))
    return t


def set_items(
    db: Session, ctx: ProjectContext, timeline_id: uuid.UUID, items, revision=None
) -> list[TimelineItem]:
    from app.modules.timeline import editing

    t = editing.lock(db, ctx.project.id, timeline_id)
    current = editing.document(db, ctx.project.id, timeline_id)
    data = schemas.TimelineDocumentIn(
        revision=t.revision if revision is None else revision,
        items=items,
        audio=current["audio"],
        subtitles=current["subtitles"],
    )
    editing.save_document(db, ctx, timeline_id, data)
    return list_items(db, ctx.project.id, timeline_id)


def generation_sources(db, project_id, ids):
    """Only read immutable source metadata, without large prompt and input snapshots."""
    if not ids:
        return {}
    rows = db.execute(
        select(
            Generation.id,
            Generation.target_type,
            Generation.target_id,
            Generation.output_blob_hash,
            Generation.output_type,
        ).where(
            Generation.project_id == project_id,
            Generation.id.in_(ids),
            Generation.output_blob_hash.is_not(None),
        )
    )
    sources = {row.id: row for row in rows if row.output_blob_hash}
    if len(sources) != len(ids):
        raise NotFound(msg("generation.theMaterialIsNotFound"))
    return sources


def clip_sources(db, project_id, items):
    """Resolve pinned takes or the selected shot defaults once in document order."""
    shots = {it.shot_id for it in items if it.shot_id}
    selected = {}
    if shots:
        selected = dict(
            db.execute(
                select(Shot.id, Shot.selected_generation_id).where(
                    Shot.project_id == project_id, Shot.id.in_(shots), Shot.deleted_at.is_(None)
                )
            ).all()
        )
        if len(selected) != len(shots):
            raise NotFound(msg("generation.theTargetDoesNotExist"))
    ids = [it.generation_id or selected.get(it.shot_id) for it in items]
    sources = generation_sources(db, project_id, {gid for gid in ids if gid})
    return [sources.get(gid) for gid in ids]


def _replace_items(db: Session, ctx: ProjectContext, timeline_id: uuid.UUID, items):
    t = _get_timeline(db, ctx.project.id, timeline_id)
    sources = clip_sources(db, ctx.project.id, items)
    for it, g in zip(items, sources, strict=True):
        if g:
            if g.output_type not in ("image", "video"):
                raise CapabilityUnsupported(msg('timeline.theVideoClipOnlySupportsImagesOrVideos'))
            if it.shot_id and (g.target_type != "shot" or g.target_id != it.shot_id):
                raise CapabilityUnsupported(msg('timeline.theMaterialDoesNotBelongToThisShot'))
        if it.out_point_ms and it.out_point_ms <= it.in_point_ms:
            raise CapabilityUnsupported(msg('timeline.theOutputPointMustBeLaterThanTheInputPoint'))
    existing = {it.id: it for it in list_items(db, ctx.project.id, t.id)}
    ids = [it.id for it in items if it.id]
    if len(ids) != len(set(ids)):
        raise CapabilityUnsupported(msg('timeline.theSegmentIdentifierCannotBeRepeated'))
    if ids and db.scalar(
        select(TimelineItem.id)
        .where(TimelineItem.id.in_(ids), TimelineItem.timeline_id != t.id)
        .limit(1)
    ):
        raise Conflict(msg('timeline.theClipDoesNotBelongToThisTimeline'))
    created = []
    for i, it in enumerate(items):
        ti = existing.pop(it.id, None) if it.id else None
        if ti is None:
            ti = TimelineItem(id=it.id or uuid.uuid4(), timeline_id=t.id)
            db.add(ti)
        values = dict(
            shot_id=it.shot_id,
            generation_id=sources[i].id if sources[i] else None,
            ordinal=i,
            in_point_ms=it.in_point_ms,
            out_point_ms=it.out_point_ms,
            duration_ms=it.duration_ms,
            gap_before_ms=it.gap_before_ms,
            gap_after_ms=it.gap_after_ms,
            transition=it.transition,
            note=it.note,
        )
        for key, value in values.items():
            setattr(ti, key, value)
        created.append(ti)
    for removed in existing.values():
        db.delete(removed)
    db.flush()
    return created


def list_items(db: Session, project_id: uuid.UUID, timeline_id: uuid.UUID) -> list[TimelineItem]:
    _get_timeline(db, project_id, timeline_id)
    return list(
        db.scalars(
            select(TimelineItem)
            .where(TimelineItem.timeline_id == timeline_id)
            .order_by(TimelineItem.ordinal)
        )
    )


def create_cut(db: Session, ctx: ProjectContext, data: schemas.CutIn) -> Cut:
    _get_timeline(db, ctx.project.id, data.timeline_id)
    cut = Cut(
        project_id=ctx.project.id,
        code=coding.next_code(db, ctx.project, "cut"),
        name=data.name,
        kind=data.kind,
        timeline_id=data.timeline_id,
        created_by=ctx.user.id,
    )
    db.add(cut)
    db.flush()
    return cut


def _get_cut(db: Session, project_id: uuid.UUID, cut_id: uuid.UUID) -> Cut:
    c = db.get(Cut, cut_id)
    if c is None or c.project_id != project_id:
        raise NotFound(msg('timeline.thereIsNoFinishedFilm'))
    return c


def finalize_cut(db: Session, ctx: ProjectContext, cut_id: uuid.UUID) -> Baseline:
    """定剪:冻结时间线内所有镜头版本为一个基线,锁定成片。"""
    cut = _get_cut(db, ctx.project.id, cut_id)
    db.refresh(cut, with_for_update=True)
    if cut.status == VersionStatus.locked:
        raise Conflict(msg('timeline.thisFilmHasBeenFinalized'))
    from app.modules.timeline import editing

    editing.lock(db, ctx.project.id, cut.timeline_id)
    items = list_items(db, ctx.project.id, cut.timeline_id)
    if not items:
        raise CapabilityUnsupported(msg('timeline.theTimelineIsEmptyAndCannotBeDetermined'))
    baseline = Baseline(
        project_id=ctx.project.id,
        name=f"{cut.name}-{cut.kind.value if isinstance(cut.kind, CutKind) else cut.kind}",
        kind=cut.kind.value if isinstance(cut.kind, CutKind) else cut.kind,
        note=f"由成片 {cut.code} 定剪冻结",
        created_by=ctx.user.id,
    )
    db.add(baseline)
    db.flush()

    vs = VersioningService(db)
    timeline_version = vs.commit(
        project_id=ctx.project.id,
        entity_type="timeline",
        entity_id=cut.timeline_id,
        content=editing.document(db, ctx.project.id, cut.timeline_id),
        created_by=ctx.user.id,
        label=f"基线 {baseline.name}",
        status=VersionStatus.locked,
    )
    timeline_version.is_locked = True
    db.add(
        BaselineItem(
            baseline_id=baseline.id,
            entity_type="timeline",
            entity_id=cut.timeline_id,
            version_id=timeline_version.id,
        )
    )
    seen = set()
    for it in items:
        if not it.shot_id or it.shot_id in seen:
            continue
        seen.add(it.shot_id)
        shot = db.get(Shot, it.shot_id)
        if shot is None:
            continue
        snapshot = {
            "code": shot.code,
            "title": shot.title,
            "description": shot.description,
            "production_status": shot.production_status
            if isinstance(shot.production_status, str)
            else shot.production_status.value,
            "selected_generation_id": str(shot.selected_generation_id)
            if shot.selected_generation_id
            else None,
            "ordinal": it.ordinal,
            "generation_id": str(it.generation_id or shot.selected_generation_id)
            if (it.generation_id or shot.selected_generation_id)
            else None,
            "in_point_ms": it.in_point_ms,
            "out_point_ms": it.out_point_ms,
            "duration_ms": it.duration_ms,
            "gap_before_ms": it.gap_before_ms,
            "gap_after_ms": it.gap_after_ms,
            "timeline_items": [
                {
                    "ordinal": clip.ordinal,
                    "generation_id": str(clip.generation_id or shot.selected_generation_id)
                    if (clip.generation_id or shot.selected_generation_id)
                    else None,
                    "in_point_ms": clip.in_point_ms,
                    "out_point_ms": clip.out_point_ms,
                    "duration_ms": clip.duration_ms,
                    "gap_before_ms": clip.gap_before_ms,
                    "gap_after_ms": clip.gap_after_ms,
                    "transition": clip.transition,
                }
                for clip in items
                if clip.shot_id == shot.id
            ],
        }
        v = vs.commit(
            project_id=ctx.project.id,
            entity_type="shot",
            entity_id=shot.id,
            content=snapshot,
            created_by=ctx.user.id,
            label=f"基线 {baseline.name}",
            status=VersionStatus.locked,
        )
        v.is_locked = True
        shot.current_version_id = v.id
        db.add(
            BaselineItem(
                baseline_id=baseline.id, entity_type="shot", entity_id=shot.id, version_id=v.id
            )
        )

    cut.baseline_id = baseline.id
    cut.status = VersionStatus.locked
    audit.record(
        db,
        action="cut.finalize",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="cut",
        target_id=cut.id,
        detail={"baseline": str(baseline.id), "shots": len(items)},
    )
    db.flush()
    return baseline


def list_baselines(db: Session, project_id: uuid.UUID) -> list[Baseline]:
    return list(
        db.scalars(
            select(Baseline)
            .where(Baseline.project_id == project_id)
            .order_by(Baseline.created_at.desc())
        )
    )


def compare_baselines(db: Session, project_id: uuid.UUID, a_id: uuid.UUID, b_id: uuid.UUID) -> dict:
    for bid in (a_id, b_id):
        baseline = db.get(Baseline, bid)
        if baseline is None or baseline.project_id != project_id:
            raise NotFound(msg('timeline.theBaselineDoesNotExist'))

    def items_map(bid: uuid.UUID) -> dict[str, uuid.UUID]:
        rows = db.scalars(select(BaselineItem).where(BaselineItem.baseline_id == bid))
        return {f"{r.entity_type}:{r.entity_id}": r.version_id for r in rows}

    a, b = items_map(a_id), items_map(b_id)
    keys = set(a) | set(b)
    changed, added, removed = [], [], []
    for k in keys:
        if k not in a:
            added.append(k)
        elif k not in b:
            removed.append(k)
        elif a[k] != b[k]:
            va = db.get(Version, a[k])
            vb = db.get(Version, b[k])
            changed.append(
                {
                    "entity": k,
                    "from_version": va.version_no if va else None,
                    "to_version": vb.version_no if vb else None,
                }
            )
    return {"changed": changed, "added": added, "removed": removed}
