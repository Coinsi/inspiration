"""Bounded, project-scoped work summaries. Live cuts and takes are not adopted revisions."""

from sqlalchemy import and_, func, literal, select, union_all

from app.core.errors import NotFound
from app.core.localization import msg
from app.models.creation import Creation
from app.models.generation import Generation as Take
from app.models.narrative import Scene, Script
from app.models.shot import Shot
from app.models.timeline import Timeline
from app.models.work import CreativeWork as Work
from app.models.work import WorkTimeline
from app.modules.shot.script_board import visible_scene
from app.modules.timeline.service import timeline_cards

PAGE_SIZE = 24


def _board(db, project_id, cards, detail):
    by_script = {w["script_id"]: w for w in cards.values() if w["script_id"]}
    if not by_script:
        return
    active_shots = and_(
        Shot.scene_id == Scene.id, Shot.project_id == project_id, Shot.deleted_at.is_(None)
    )
    visible = and_(visible_scene(project_id), Scene.script_id.in_(by_script))
    totals = (
        select(
            Scene.script_id, func.count(func.distinct(Scene.id)).label("scenes"),
            func.count(Shot.id).label("shots"),
            func.count(Take.id).label("selected"),
        )
        .select_from(Scene)
        .outerjoin(Shot, active_shots)
        .outerjoin(Take, and_(
            Take.id == Shot.selected_generation_id, Take.target_type == "shot",
            Take.target_id == Shot.id, Take.project_id == project_id,
            Take.output_blob_hash.is_not(None), Take.output_type.in_(("image", "video")),
        ))
        .where(visible)
        .group_by(Scene.script_id)
    )
    for row in db.execute(totals):
        by_script[row.script_id].update(scenes=row.scenes, shots=row.shots, selected=row.selected)
    if not detail:
        return
    # Only the first strip of actual frames, with a scene jump even before
    # the first breakdown. No script blocks, prompts or lists of references.
    rows = db.execute(
        select(
            Scene.script_id, Scene.id.label("scene_id"), Scene.title.label("scene"),
            Shot.id, Shot.title, Shot.ordinal, Shot.code, Shot.selected_generation_id,
            func.left(Shot.description, 100).label("description"),
            Shot.storyboard["duration_sec"].astext.label("seconds"),
        )
        .select_from(Scene)
        .outerjoin(Shot, active_shots)
        .where(visible)
        .order_by(
            Shot.id.is_(None), Scene.script_position.nulls_last(), Scene.ordinal, Scene.id,
            Shot.ordinal, Shot.created_at, Shot.id,
        )
        .limit(8)
    ).mappings().all()
    if not rows:
        return
    card = by_script[rows[0].script_id]
    card["first_scene_id"] = rows[0].scene_id
    ids = [s.selected_generation_id for s in rows if s.selected_generation_id]
    posters = {
        (g.target_id, g.id): g.thumbnail_hash or g.output_blob_hash
        for g in db.execute(select(
            Take.id, Take.target_id, Take.thumbnail_hash, Take.output_blob_hash
        ).where(
            Take.project_id == project_id, Take.id.in_(ids), Take.target_type == "shot",
            Take.output_type.in_(("image", "video")), Take.output_blob_hash.is_not(None),
        ))
    } if ids else {}
    card["frames"] = [
        {**s, "poster": posters.get((s.id, s.selected_generation_id))}
        for s in rows if s.id
    ]


def _media_query(project_id, cards):
    # Resolve both shot results and standalone creations explicitly linked to
    # these works. The preview and the full gallery share the same visibility.
    targets = union_all(
        select(
            Work.id.label("work_id"), Shot.id.label("target_id"), literal("shot").label("kind"),
            func.coalesce(Shot.title, Shot.code).label("title"), Shot.selected_generation_id,
        )
        .select_from(Work)
        .join(Script, and_(
            Script.id == Work.script_id, Script.project_id == project_id, Script.deleted_at.is_(None)
        ))
        .join(Scene, and_(Scene.script_id == Script.id, visible_scene(project_id)))
        .join(Shot, and_(
            Shot.scene_id == Scene.id, Shot.project_id == project_id, Shot.deleted_at.is_(None)
        ))
        .where(Work.id.in_(cards), Work.project_id == project_id),
        select(Creation.work_id, Creation.id, literal("creation"), Creation.title, literal(None))
        .where(Creation.project_id == project_id, Creation.work_id.in_(cards)),
    ).subquery("targets")
    t = targets.c
    selected = Take.id.is_not_distinct_from(t.selected_generation_id)
    query = (
        select(
            t.work_id, t.title, t.target_id, t.kind, Take.id, Take.output_type,
            Take.output_blob_hash, Take.thumbnail_hash, Take.created_at, selected.label("selected"),
        )
        .select_from(targets)
        .join(Take, and_(Take.target_type == t.kind, Take.target_id == t.target_id))
        .where(
            Take.project_id == project_id, Take.output_blob_hash.is_not(None),
            Take.output_type.in_(("image", "video", "audio")),
        )
    )
    return query, t.work_id, (selected.desc(), Take.created_at.desc(), Take.id)


def media_page(db, project_id, work_id, offset):
    query, _, order = _media_query(project_id, [work_id])
    rows = db.execute(query.order_by(*order).offset(offset).limit(PAGE_SIZE + 1)).mappings().all()
    return {"items": [dict(row) for row in rows[:PAGE_SIZE]], "has_more": len(rows) > PAGE_SIZE}


def _gallery(db, project_id, cards, detail):
    query, work_id, order = _media_query(project_id, cards)
    # Limit transferred rows per format, not the totals.
    partition = (work_id, Take.output_type)
    ranked = query.add_columns(
        func.count().over(partition_by=partition).label("total"),
        func.row_number().over(partition_by=partition, order_by=order).label("position"),
    ).subquery("ranked")
    q = (
        select(ranked)
        .where(ranked.c.position <= (8 if detail else 1))
        .order_by(ranked.c.selected.desc(), ranked.c.created_at.desc(), ranked.c.id)
    )
    for item in db.execute(q).mappings():
        card = cards[item.work_id]
        card[item.output_type + "s"] = item.total
        if not card["cover"] and item.output_type != "audio":
            card["cover"] = item.thumbnail_hash or item.output_blob_hash
        if detail:
            card["media"].append({
                k: item[k] for k in (
                    "id", "title", "kind", "target_id", "output_type", "output_blob_hash",
                    "thumbnail_hash", "selected", "created_at",
                )
            })


def _cuts(db, project_id, cards, work_id):
    from app.modules.conversation.works import timeline_ids

    cuts = timeline_cards(project_id).order_by(None)
    if work_id:
        # Include legacy candidates and adopted cuts on the detail page.
        ids = timeline_ids(db, work_id)
        if not ids:
            return
        cuts = cuts.where(Timeline.id.in_(ids)).add_columns(literal(work_id).label("work_id"))
    else:
        cuts = (
            cuts.join(WorkTimeline, WorkTimeline.timeline_id == Timeline.id)
            .where(WorkTimeline.work_id.in_(cards))
            .add_columns(WorkTimeline.work_id)
            .distinct(WorkTimeline.work_id)
            .order_by(WorkTimeline.work_id)
        )
    cuts = cuts.order_by(Timeline.updated_at.desc(), Timeline.id)
    for cut in db.execute(cuts).mappings():
        card = cards[cut.work_id]
        card["timelines"].append({k: v for k, v in cut.items() if k != "work_id"})
        if not card["cover"] and cut.poster_hash:
            card["cover"] = cut.poster_hash


def overview(db, project_id, work_id=None, offset=0):
    page = (
        select(
            Work.id, Work.title, Work.engineering_revision, Work.updated_at,
            Script.id.label("script_id"), Script.title.label("script_title"),
        )
        .outerjoin(Script, and_(
            Work.script_id == Script.id, Script.project_id == project_id, Script.deleted_at.is_(None)
        ))
        .where(Work.project_id == project_id)
        .order_by(Work.created_at.desc(), Work.id)
    )
    if work_id:
        page = page.where(Work.id == work_id)
    else:
        page = page.offset(offset).limit(PAGE_SIZE + 1)
    rows = db.execute(page).mappings().all()
    if work_id and not rows:
        raise NotFound(msg("conversation.theWorkDoesNotExistOrBelongsToThe"))
    cards = {
        w.id: {
            **w, "scenes": 0, "shots": 0, "selected": 0, "images": 0, "videos": 0,
            "audios": 0, "cover": None, "first_scene_id": None,
            "timelines": [], "frames": [], "media": [],
        }
        for w in rows[:PAGE_SIZE]
    }
    if cards:
        _board(db, project_id, cards, bool(work_id))
        _gallery(db, project_id, cards, bool(work_id))
        _cuts(db, project_id, cards, work_id)
    return {"items": list(cards.values()), "has_more": len(rows) > PAGE_SIZE}
