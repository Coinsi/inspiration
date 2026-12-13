"""Read the directory page and two displayable versions per item in one snapshot."""

from datetime import timedelta

from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import defer

from app.models.library import LibraryMedia, MediaUsage, MediaVersion


def page(db, conditions, order, offset, limit):
    from app.modules.library.service import version_out

    media, version = LibraryMedia, MediaVersion
    # A single media can have hundreds of versions. Only aggregate narrow keys
    # for this page, then materialize the latest and last usable versions.
    visible = (
        select(media.id, func.count().over().label("total"))
        .where(*conditions)
        .order_by(order, media.id)
        .offset(offset)
        .limit(limit)
        .cte("visible_media")
    )
    versions = (
        select(version.media_id, version.id, version.ordinal, version.status, version.updated_at)
        .join(visible, visible.c.id == version.media_id)
        .cte("visible_versions")
    )
    v = versions.c
    # Interrupted uploads may remain resumable for weeks. Keep live transfers
    # responsive without running a fast refresh indefinitely for abandoned ones.
    pending = or_(
        v.status.in_(("queued", "processing")),
        and_(v.status == "uploading", v.updated_at > func.now() - timedelta(minutes=2)),
    )
    stats = (
        select(
            v.media_id,
            func.count().label("version_count"),
            func.max(v.ordinal).label("latest"),
            func.max(v.ordinal).filter(v.status == "ready").label("ready"),
            func.bool_or(pending).label("busy"),
            func.max(v.updated_at).label("last_change"),
        )
        .group_by(v.media_id)
        .subquery()
    )
    uses = (
        select(v.media_id, func.count().label("uses"))
        .select_from(versions)
        .join(MediaUsage, MediaUsage.version_id == v.id)
        .group_by(v.media_id)
        .subquery()
    )
    statement = (
        select(
            media, visible.c.total, stats.c.version_count, stats.c.busy,
            stats.c.last_change, uses.c.uses, version,
        )
        .options(defer(version.chunk_hashes), defer(media.description), defer(media.tags))
        .join_from(media, visible, visible.c.id == media.id)
        .outerjoin(stats, stats.c.media_id == media.id)
        .outerjoin(uses, uses.c.media_id == media.id)
        .outerjoin(
            version,
            and_(
                version.media_id == media.id,
                or_(version.ordinal == stats.c.latest, version.ordinal == stats.c.ready),
            ),
        )
        .order_by(order, media.id, version.ordinal.desc())
    )
    items = {}
    total = 0
    for item, size, count, busy, changed, references, current in db.execute(statement):
        total = size
        if item.id not in items:
            items[item.id] = {
                "id": item.id,
                "name": item.name,
                "folder_id": item.folder_id,
                "deleted_at": item.deleted_at,
                "metadata_revision": item.metadata_revision,
                "version_count": count or 0,
                "usage_count": references or 0,
                "busy": bool(busy),
                "versions_updated_at": changed,
                "versions": [],
            }
        if current is not None:
            items[item.id]["versions"].append(version_out(current))
    # After a move or deletion, the current page can lie beyond the last item.
    if offset and not items:
        total = db.scalar(select(func.count()).select_from(media).where(*conditions))
    return {"items": list(items.values()), "total": total, "limit": limit, "offset": offset}
