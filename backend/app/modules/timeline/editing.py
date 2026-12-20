"""Atomic timeline documents: revision checks, source ownership and restorable history."""

import copy
import uuid
from collections import defaultdict, deque
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert

from app.core import audit
from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.models.storage import Blob
from app.models.timeline import AudioTrack, Timeline, TimelineItem, TimelineRevision
from app.modules.timeline import schemas, service


def lock(db, project_id, timeline_id):
    from app.models.identity import Project

    # Match adoption's lock order so replacing a shot cannot race a timeline save.
    db.scalar(select(Project).where(Project.id == project_id).with_for_update())
    t = db.scalar(
        select(Timeline)
        .where(
            Timeline.id == timeline_id,
            Timeline.project_id == project_id,
            Timeline.deleted_at.is_(None),
        )
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if not t:
        raise NotFound(msg('timeline.theTimelineDoesNotExist'))
    return t


def document(db, project_id, timeline_id):
    return document_with_items(db, project_id, timeline_id)[1]


def document_with_items(db, project_id, timeline_id):
    """Return the ordered source rows alongside the canonical JSON for cut snapshots."""
    loaded = capture(db, service._get_timeline(db, project_id, timeline_id))
    return loaded.items, loaded.document


@dataclass(frozen=True)
class Captured:
    timeline: Timeline
    items: list[TimelineItem]
    audio: list[AudioTrack]
    document: dict


def capture(db, t):
    # A worker may hold identities from a preflight before the lock. A fresh
    # revision must never be combined with those stale clips or audio configs.
    items = service.list_items(db, t.project_id, t.id, refresh=True)
    audio = list(db.scalars(
        select(AudioTrack)
        .where(AudioTrack.timeline_id == t.id)
        .execution_options(populate_existing=True)
        .order_by(AudioTrack.config["_ordinal"].as_integer().asc().nullslast(), AudioTrack.id)
    ))
    return Captured(t, items, audio, _snapshot(t, items, audio))


def _snapshot(t, items, audio):
    return {
        "revision": t.revision,
        "items": [
            schemas.TimelineItemIn.model_validate(it, from_attributes=True).model_dump(mode="json")
            for it in items
        ],
        "audio": [
            schemas.AudioIn.model_validate({**a.config, "id": str(a.id)}).model_dump(mode="json")
            for a in audio
        ],
        "subtitles": [
            {**c, "id": c.get("id") or str(uuid.uuid5(t.id, f"subtitle:{i}"))}
            for i, c in enumerate(t.subtitles)
        ],
        "visuals": copy.deepcopy(t.visuals),
    }


def remember_batch(db, timelines, user_id, label):
    """Record one bounded page of locked timelines using the normal editor format."""
    if not timelines:
        return
    ids = [t.id for t in timelines]
    clips, tracks = defaultdict(list), defaultdict(list)
    for item in db.scalars(
        select(TimelineItem)
        .where(TimelineItem.timeline_id.in_(ids))
        .order_by(TimelineItem.timeline_id, TimelineItem.ordinal)
        .execution_options(populate_existing=True)
    ):
        clips[item.timeline_id].append(item)
    for audio in db.scalars(
        select(AudioTrack)
        .where(AudioTrack.timeline_id.in_(ids))
        .order_by(
            AudioTrack.timeline_id,
            AudioTrack.config["_ordinal"].as_integer().asc().nullslast(),
            AudioTrack.id,
        )
        .execution_options(populate_existing=True)
    ):
        tracks[audio.timeline_id].append(audio)
    db.execute(
        pg_insert(TimelineRevision)
        .values([
            dict(
                timeline_id=t.id, revision=t.revision, label=label, created_by=user_id,
                snapshot=_snapshot(t, clips[t.id], tracks[t.id]),
            )
            for t in timelines
        ])
        .on_conflict_do_nothing(index_elements=["timeline_id", "revision"])
    )


def _remember_save(db, t, user_id, before, after, label):
    # A legitimate prior revision is immutable. Autosave usually already
    # recorded it, so skip the extra payload and write only the new snapshot.
    exists = db.scalar(select(TimelineRevision.id).where(
        TimelineRevision.timeline_id == t.id,
        TimelineRevision.revision == before["revision"],
    ))
    entries = [(after, label)]
    if not exists:
        entries.insert(0, (before, "初始状态"))
    for doc, name in entries:
        db.add(TimelineRevision(
            timeline_id=t.id, revision=doc["revision"], snapshot=doc,
            label=name, created_by=user_id,
        ))
    db.flush()


def track_sources(db, project_id, tracks):
    """Validate audio and overlays (including hidden layers) in bounded queries."""
    from app.modules.generation import jobs

    sources = service.generation_sources(db, project_id, {track.generation_id for track in tracks})
    if not sources:
        return {}, {}
    visible = jobs.available_targets(db, project_id, sources.values())
    if any((g.target_type, g.target_id) not in visible for g in sources.values()):
        raise NotFound(msg("generation.theTargetDoesNotExist"))
    hashes = {g.output_blob_hash for g in sources.values()}
    blobs = {blob.hash: blob for blob in db.scalars(select(Blob).where(Blob.hash.in_(hashes)))}
    return sources, blobs


def prepare_document(db, ctx, timeline_id, data, *, current=None, allow_probe=True):
    """Validate and normalize without persisting; shared by drafts and accepted saves."""
    if current is None:
        current = document(db, ctx.project.id, timeline_id)
    data = data.model_copy(deep=True)
    for field, key in (("items", "shot_id"), ("audio", "generation_id"), ("subtitles", None)):
        # Older clients omit IDs. Match each occurrence once, in track order,
        # even for documents with thousands of subtitle cues.
        available = defaultdict(deque)
        used = {str(item.id) for item in getattr(data, field) if item.id}
        for old in current[field]:
            if old.get("id") and str(old["id"]) not in used:
                available[str(old[key]) if key else None].append(old["id"])
        for item in getattr(data, field):
            if item.id is None:
                choices = available[str(getattr(item, key)) if key else None]
                item.id = uuid.UUID(str(choices.popleft())) if choices else uuid.uuid4()
        ids = [item.id for item in getattr(data, field)]
        if len(ids) != len(set(ids)):
            raise CapabilityUnsupported(msg('timeline.theUsageMarkersWithinTheSameTrackCannotBe'))
        model = {"items": TimelineItem, "audio": AudioTrack}.get(field)
        if model and ids:
            rows = {row.id: row for row in db.scalars(select(model).where(model.id.in_(ids)))}
            for item in getattr(data, field):
                existing = rows.get(item.id)
                if existing and existing.timeline_id != timeline_id:
                    raise Conflict(msg('timeline.theClipOrAudioTrackDoesNotBelongToThis'))
                if field == "items" and existing:
                    # An absent field comes from an older client. Explicit null removes a move.
                    if ("still_motion" not in item.model_fields_set and existing.still_motion
                            and item.shot_id == existing.shot_id
                            and item.generation_id == existing.generation_id):
                        item.still_motion = schemas.StillMotion.model_validate(existing.still_motion)
                    # Clients predating picture gaps can still edit the other tracks.
                    for gap in ("gap_before_ms", "gap_after_ms"):
                        if gap not in item.model_fields_set:
                            setattr(item, gap, getattr(existing, gap))
    from app.modules.media.timing import duration

    try:
        total = duration([i.model_dump() for i in data.items])
    except ValueError as exc:
        raise CapabilityUnsupported(str(exc)) from exc
    if total > 1_800_000:
        raise CapabilityUnsupported(msg('timeline.theTimelineIsUpTo30MinutesLong'))
    # Older clients updating other tracks must not silently erase visual layers.
    visuals = (
        data.visuals
        if "visuals" in data.model_fields_set
        else [schemas.VisualIn.model_validate(v) for v in current["visuals"]]
    )
    sources, blobs = track_sources(db, ctx.project.id, [*visuals, *data.audio])
    spans = _durations(db, ctx.project.id, sources, blobs)
    resolved_visuals = resolve_visuals(
        db, ctx, visuals, total, loaded=(sources, blobs, spans), allow_probe=allow_probe
    )
    cues = [c.model_dump(mode="json", exclude_none=True) for c in data.subtitles]
    if any(
        c["end_ms"] - c["start_ms"] < 100
        or c["end_ms"] > total
        or not c["text"].strip()
        or "\ufffd" in c["text"]
        for c in cues
    ):
        raise CapabilityUnsupported(msg('timeline.theSubtitlesMustBeWithinTheTimelineContainNo'))
    if sum(len(c["text"]) for c in cues) > 1_000_000:
        raise CapabilityUnsupported(msg('timeline.theSubtitlesAreTooLong'))
    tracks = []
    for a in data.audio:
        g = sources[a.generation_id]
        if g.output_type != "audio":
            raise CapabilityUnsupported(msg('timeline.forAudioTracksPleaseSelectTheAudioMaterial'))
        blob = blobs.get(g.output_blob_hash)
        span = spans.get(g.id)
        if not blob or not span:
            raise CapabilityUnsupported(
                msg("timeline.theAudioLacksDurationInformationPleaseReUploadOrExtract")
            )
        if a.in_point_ms + a.duration_ms > span or a.start_ms + a.duration_ms > total:
            raise CapabilityUnsupported(
                msg("timeline.theAudioTrackDurationExceedsTheSourceAudioOr")
            )
        if a.fade_in_ms + a.fade_out_ms > a.duration_ms:
            raise CapabilityUnsupported(msg('timeline.theTotalDurationOfFadeInAndFadeOutCannot'))
        tracks.append((a, blob))
    data.visuals = visuals
    return data, cues, tracks, resolved_visuals


@dataclass(frozen=True)
class Prepared:
    current: Captured
    data: schemas.TimelineDocumentIn
    cues: list
    tracks: list
    overlays: list
    sources: list


def prepare_edit(db, ctx, current, data, *, allow_probe=True):
    t = current.timeline
    if t.project_id != ctx.project.id or t.deleted_at:
        raise NotFound(msg("timeline.theTimelineDoesNotExist"))
    if data.revision != t.revision or current.document["revision"] != t.revision:
        raise Conflict(msg("timeline.theTimelineHasBeenModifiedOnAnotherPagePlease"))
    draft, cues, tracks, overlays = prepare_document(
        db, ctx, t.id, data, current=current.document, allow_probe=allow_probe
    )
    sources = service.clip_sources(db, ctx.project.id, draft.items)
    return Prepared(current, draft, cues, tracks, overlays, sources)


def save_document(db, ctx, timeline_id, data, label="保存剪辑"):
    t = lock(db, ctx.project.id, timeline_id)
    edit = prepare_edit(db, ctx, capture(db, t), data)
    return save_locked(db, ctx, edit, label)[0]


def save_locked(db, ctx, edit, label="保存剪辑"):
    """Apply a validated edit in the transaction holding the project and timeline locks."""
    current, data = edit.current, edit.data
    t = current.timeline
    if t.project_id != ctx.project.id or t.deleted_at:
        raise NotFound(msg("timeline.theTimelineDoesNotExist"))
    if data.revision != t.revision or current.document["revision"] != t.revision:
        raise Conflict(msg("timeline.theTimelineHasBeenModifiedOnAnotherPagePlease"))
    clips = service._replace_items(db, t, current.items, data.items, edit.sources)
    existing_audio = {a.id: a for a in current.audio}
    tracks, ordered = edit.tracks, []
    for ordinal, (a, blob) in enumerate(tracks):
        track = existing_audio.pop(a.id, None)
        if track is None:
            track = AudioTrack(id=a.id, timeline_id=t.id)
            db.add(track)
        ordered.append(track)
        track.kind = a.kind
        track.blob_hash = blob.hash
        track.config = {**a.model_dump(mode="json"), "_ordinal": ordinal}
    for removed in existing_audio.values():
        db.delete(removed)
    t.subtitles = sorted(edit.cues, key=lambda c: (c["start_ms"], c["end_ms"]))
    t.visuals = [v.model_dump(mode="json") for v in data.visuals]
    t.revision += 1
    db.flush()
    document = _snapshot(t, clips, ordered)
    _remember_save(db, t, ctx.user.id, current.document, document, label)
    audit.record(
        db,
        action="timeline.save",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="timeline",
        target_id=t.id,
        detail={"revision": t.revision, "label": label},
    )
    from app.modules.engineering.documents import sync_linked
    sync_linked(db, ctx, t.id, document=document, edit=edit)
    return document, clips


def history(db, ctx, timeline_id, offset=0):
    service._get_timeline(db, ctx.project.id, timeline_id)
    rows = db.scalars(
        select(TimelineRevision)
        .where(TimelineRevision.timeline_id == timeline_id)
        .order_by(TimelineRevision.revision.desc())
        .offset(offset)
        .limit(51)
    ).all()
    return {
        "items": [
            {
                "revision": r.revision,
                "label": r.label,
                "created_at": r.created_at,
                "clips": len(r.snapshot["items"]),
                "audio": len(r.snapshot["audio"]),
                "subtitles": len(r.snapshot["subtitles"]),
                "visuals": len(r.snapshot.get("visuals", [])),
            }
            for r in rows[:50]
        ],
        "has_more": len(rows) > 50,
    }


def restore(db, ctx, timeline_id, target_revision, current_revision):
    lock(db, ctx.project.id, timeline_id)
    row = db.scalar(
        select(TimelineRevision).where(
            TimelineRevision.timeline_id == timeline_id,
            TimelineRevision.revision == target_revision,
        )
    )
    if not row:
        raise NotFound(msg('timeline.historicalVersionsDoNotExist'))
    # Snapshots created before picture gaps always represented contiguous clips.
    items = [
        {"gap_before_ms": 0, "gap_after_ms": 0, "still_motion": None, **clip}
        for clip in row.snapshot["items"]
    ]
    data = schemas.TimelineDocumentIn.model_validate(
        {
            **row.snapshot,
            "items": items,
            "visuals": row.snapshot.get("visuals", []),
            "revision": current_revision,
        }
    )
    return save_document(db, ctx, timeline_id, data, label=f"恢复到版本 {target_revision}")


def render_tracks(db, ctx, timeline_id):
    from app.modules.media.timing import duration

    doc = document(db, ctx.project.id, timeline_id)
    tracks = db.scalars(select(AudioTrack).where(AudioTrack.timeline_id == timeline_id)).all()
    return {
        "timeline_revision": doc["revision"],
        "subtitles": doc["subtitles"],
        "audio": [{**a.config, "blob_hash": a.blob_hash} for a in tracks],
        "visuals": resolve_visuals(
            db,
            ctx,
            [schemas.VisualIn.model_validate(v) for v in doc["visuals"]],
            duration(doc["items"]),
        ),
    }


def _durations(db, project_id, sources, blobs):
    from app.modules.harness.technical_validation import source_durations

    return source_durations(
        db, project_id,
        ((g.id, g.output_type, blobs.get(g.output_blob_hash)) for g in sources.values()),
    )


def resolve_visuals(db, ctx, visuals, total, *, loaded=None, allow_probe=True):
    """Validate ownership and freeze media hashes at submission, including hidden layers."""
    if loaded is None:
        sources, blobs = track_sources(db, ctx.project.id, visuals)
        spans = _durations(db, ctx.project.id, sources, blobs)
    else:
        sources, blobs, spans = loaded

    if len({v.id for v in visuals}) != len(visuals):
        raise CapabilityUnsupported(msg('timeline.theOverlayMarkersCannotBeRepeated'))
    result = []
    for v in visuals:
        if v.start_ms + v.duration_ms > total:
            raise CapabilityUnsupported(msg('timeline.theOverlayShouldNotExceedTheDurationOfThe'))
        if any(
            other.id != v.id
            and other.track == v.track
            and max(v.start_ms, other.start_ms)
            < min(v.start_ms + v.duration_ms, other.start_ms + other.duration_ms)
            for other in visuals
        ):
            raise CapabilityUnsupported(
                msg("timeline.theSameSceneTrackCannotOverlapPleaseUseAnother")
            )
        g = sources[v.generation_id]
        if g.output_type not in ("image", "video"):
            raise CapabilityUnsupported(msg('timeline.pleaseSelectAnImageOrVideoToOverlayThe'))
        blob = blobs.get(g.output_blob_hash)
        if not blob:
            raise CapabilityUnsupported(msg('timeline.theMaterialIsNotAvailable'))
        if g.output_type == "video":
            span = blob.duration_ms or spans.get(g.id)
            if not span:
                if not allow_probe:
                    # Agent planning must never decode remote media or mutate a blob.
                    raise CapabilityUnsupported(msg("timelineTools.metadata"))
                # Legacy uploads and rendered films may predate duration metadata.
                from app.modules.generation.video_tools import probe_video_blob

                span = blob.duration_ms = probe_video_blob(blob)["duration_ms"]
            if v.in_point_ms + v.duration_ms > span:
                raise CapabilityUnsupported(
                    msg("timeline.theOverlayClipExceedsTheDurationOfTheSourceVideo")
                )
        result.append(
            {
                **v.model_dump(mode="json"),
                "blob_hash": g.output_blob_hash,
                "output_type": g.output_type,
            }
        )
    return result
