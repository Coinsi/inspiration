"""timeline 业务:时间线组装、成片(cut)、定剪冻结基线、基线对比。"""

import uuid
from collections import defaultdict
from dataclasses import dataclass

from sqlalchemy import and_, case, func, select
from sqlalchemy.dialects.postgresql import aggregate_order_by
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


def list_timelines(db: Session, project_id: uuid.UUID, *, frames: bool = False):
    query = timeline_cards(project_id)
    if frames:
        # Only the edit shelf asks for a contact sheet. Bound the join before aggregation
        # and keep the clip identity even when two clips reuse the same shot.
        clips = (
            _pictures(project_id)
            .add_columns(
                TimelineItem.id,
                TimelineItem.ordinal,
                TimelineItem.duration_ms,
                func.coalesce(Shot.title, TimelineItem.note).label("title"),
            )
            .limit(8)
            .correlate(Timeline)
            .subquery()
        )
        frame = func.jsonb_build_object(
            "id",
            clips.c.id,
            "title",
            clips.c.title,
            "duration_ms",
            clips.c.duration_ms,
            "poster_hash",
            clips.c.poster_hash,
        )
        frames_query = select(
            func.jsonb_agg(aggregate_order_by(frame, clips.c.ordinal, clips.c.id))
        ).scalar_subquery()
        query = query.add_columns(
            func.coalesce(frames_query, func.jsonb_build_array()).label("frames")
        )
    return db.execute(query).mappings().all()


def _pictures(project_id: uuid.UUID):
    """Use each clip's pinned take, otherwise the selected take for that shot."""
    return (
        select(
            func.coalesce(
                Generation.thumbnail_hash,
                case((Generation.output_type == "image", Generation.output_blob_hash)),
            ).label("poster_hash")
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
    )


def timeline_cards(project_id: uuid.UUID):
    """Narrow timeline summaries, also usable for a filtered set of works."""
    clip_count = (
        select(func.count(TimelineItem.id))
        .where(TimelineItem.timeline_id == Timeline.id)
        .scalar_subquery()
    )
    poster = _pictures(project_id).limit(1).scalar_subquery()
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
    return query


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
    loaded = editing.capture(db, t)
    current = loaded.document
    data = schemas.TimelineDocumentIn(
        revision=t.revision if revision is None else revision,
        items=items,
        audio=current["audio"],
        subtitles=current["subtitles"],
    )
    return editing.save_locked(db, ctx, editing.prepare_edit(db, ctx, loaded, data))[1]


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


def _replace_items(db: Session, t, previous, items, sources):
    """Apply the exact clip list and sources checked by editing.prepare_edit."""
    for it, g in zip(items, sources, strict=True):
        if g:
            if g.output_type not in ("image", "video"):
                raise CapabilityUnsupported(msg('timeline.theVideoClipOnlySupportsImagesOrVideos'))
            if it.shot_id and (g.target_type != "shot" or g.target_id != it.shot_id):
                raise CapabilityUnsupported(msg('timeline.theMaterialDoesNotBelongToThisShot'))
        if it.out_point_ms and it.out_point_ms <= it.in_point_ms:
            raise CapabilityUnsupported(msg('timeline.theOutputPointMustBeLaterThanTheInputPoint'))
    # prepare_document already checked clip ID uniqueness and ownership
    # in this transaction, including IDs supplied by another editor.
    existing = {it.id: it for it in previous}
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
            still_motion=(
                it.still_motion.stored()
                if it.still_motion and sources[i] and sources[i].output_type == "image" else None
            ),
            note=it.note,
        )
        for key, value in values.items():
            setattr(ti, key, value)
        created.append(ti)
    for removed in existing.values():
        db.delete(removed)
    db.flush()
    return created


def list_items(
    db: Session, project_id: uuid.UUID, timeline_id: uuid.UUID, *, refresh=False
) -> list[TimelineItem]:
    _get_timeline(db, project_id, timeline_id)
    return list(
        db.scalars(
            select(TimelineItem)
            .where(TimelineItem.timeline_id == timeline_id)
            .order_by(TimelineItem.ordinal, TimelineItem.id)
            .execution_options(populate_existing=refresh)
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


@dataclass
class CutSnapshot:
    cut: Cut
    timeline: Timeline
    document: dict
    shots: dict[uuid.UUID, Shot]
    versions: dict[tuple[str, uuid.UUID], dict]
    transaction: object | None


def prepare_cut(db, ctx, cut_id, *, lock=False):
    """Read the exact material to freeze. A proposal performs no writes or locking."""
    from app.modules.timeline import editing

    cut = _get_cut(db, ctx.project.id, cut_id)
    if lock:
        db.refresh(cut, with_for_update=True)
    if cut.status == VersionStatus.locked:
        raise Conflict(msg("timeline.thisFilmHasBeenFinalized"))
    timeline = (
        editing.lock(db, ctx.project.id, cut.timeline_id)
        if lock else _get_timeline(db, ctx.project.id, cut.timeline_id)
    )
    items, document = editing.document_with_items(db, ctx.project.id, timeline.id)
    if not items:
        raise CapabilityUnsupported(msg("timeline.theTimelineIsEmptyAndCannotBeDetermined"))
    by_shot = defaultdict(list)
    for row, clip in zip(items, document["items"], strict=True):
        if row.shot_id:
            by_shot[row.shot_id].append((row.ordinal, clip))
    shots = {}
    if by_shot:
        query = (
            select(Shot)
            .where(Shot.project_id == ctx.project.id, Shot.id.in_(by_shot.keys()))
            .order_by(Shot.id)
            .execution_options(populate_existing=True)
        )
        shots = {s.id: s for s in db.scalars(query.with_for_update() if lock else query)}
        if shots.keys() != by_shot.keys():
            raise NotFound(msg("generation.theTargetDoesNotExist"))
    versions = {("timeline", timeline.id): document}
    for ident, clips in by_shot.items():
        shot = shots[ident]
        selected = str(shot.selected_generation_id) if shot.selected_generation_id else None
        occurrences = []
        for ordinal, clip in clips:
            # Legacy timelines could still refer to the live shot selection.
            # Freeze it in both places, leaving the editable timeline untouched.
            clip["generation_id"] = clip["generation_id"] or selected
            occurrences.append({
                "ordinal": ordinal,
                **({"still_motion": clip["still_motion"]} if clip.get("still_motion") else {}),
                **{k: clip[k] for k in (
                    "generation_id", "in_point_ms", "out_point_ms", "duration_ms",
                    "gap_before_ms", "gap_after_ms", "transition",
                )},
            })
        versions["shot", ident] = {
            "code": shot.code,
            "title": shot.title,
            "description": shot.description,
            "production_status": shot.production_status,
            "selected_generation_id": selected,
            **{k: v for k, v in occurrences[0].items() if k != "transition"},
            "timeline_items": occurrences,
        }
    return CutSnapshot(
        cut, timeline, document, shots, versions, db.get_transaction() if lock else None
    )


def finalize_cut(db: Session, ctx: ProjectContext, cut_id: uuid.UUID) -> Baseline:
    """定剪时将完整时间线和所有镜头的实际使用版本固定在同一个基线中。"""
    return freeze_prepared_cut(db, ctx, prepare_cut(db, ctx, cut_id, lock=True))


def freeze_prepared_cut(db, ctx, prepared: CutSnapshot) -> Baseline:
    # Only consume the rows acquired in this transaction. An old chat preview
    # cannot be passed here as an authorization or a replacement for a lock.
    cut = prepared.cut
    if (
        not prepared.transaction or prepared.transaction is not db.get_transaction()
        or cut.project_id != ctx.project.id or cut.status == VersionStatus.locked
    ):
        raise Conflict(msg("projectTools.changed"))
    kind = cut.kind.value if isinstance(cut.kind, CutKind) else cut.kind
    baseline = Baseline(
        project_id=ctx.project.id,
        name=f"{cut.name[:127 - len(kind)]}-{kind}",
        kind=kind,
        note=f"由成片 {cut.code} 定剪冻结",
        created_by=ctx.user.id,
    )
    db.add(baseline)
    versions = VersioningService(db).freeze_batch(
        project_id=ctx.project.id,
        snapshots=prepared.versions,
        created_by=ctx.user.id,
        label=f"基线 {baseline.name}"[:128],
    )
    for (entity, key), version in versions.items():
        if entity == "shot":
            prepared.shots[key].current_version_id = version.id
        db.add(
            BaselineItem(
                baseline_id=baseline.id, entity_type=entity, entity_id=key, version_id=version.id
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
        detail={
            "baseline": str(baseline.id), "shots": len(prepared.shots),
            "clips": len(prepared.document["items"]),
        },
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
