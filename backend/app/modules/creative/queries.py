"""One page query. No packages, covers, private drafts or user records in lists."""

import hashlib
import uuid
from types import SimpleNamespace

from sqlalchemy import String, and_, case, cast, func, or_, select, tuple_
from sqlalchemy.orm import undefer

from app.core.errors import NotFound
from app.core.localization import msg
from app.models.creative import Collection as C
from app.models.creative import Edition as E
from app.models.creative import Resource as R
from app.models.identity import User
from app.modules.creative.catalog_v1 import CATALOG

# The bundled illustrations belong to the original catalog, not to future uploads.
_ILLUSTRATED = {
    uuid.uuid5(uuid.NAMESPACE_URL, "inspiration/creative/v1/" + item[1]) for item in CATALOG
}


def missing():
    return NotFound(msg("creative.notFound"))


def account_key():
    return func.md5("creative-v1-" + cast(R.owner_id, String))


def visible(actor_id):
    return or_(
        R.owner_id == actor_id,
        and_(
            R.published.is_not(None),
            E.approved,
            or_(
                E.revision == R.published,
                E.revision == C.saved,
                E.revision == C.enabled,
            ),
        ),
    )


def joined(*columns, actor_id, archived=False):
    return (
        select(*columns)
        .select_from(R)
        .outerjoin(C, and_(C.resource_id == R.id, C.user_id == actor_id))
        .join(E, E.resource_id == R.id)
        .where(R.archived.is_(archived))
    )


def base(actor_id, archived=False):
    return joined(
        R, E, C, User.display_name, account_key(), actor_id=actor_id, archived=archived
    ).outerjoin(User, User.id == R.owner_id)


def describe(row, actor_id, *, detail=False, moderator=False, share=False):
    resource, edition, flags, author, code = row
    owner = resource.owner_id == actor_id
    if author and ("@" in author or author.replace("+", "").isdigit()):
        author = None
    result = {
        "id": resource.id,
        "kind": resource.kind,
        "revision": edition.revision,
        "title": edition.title,
        "description": edition.description,
        "category": edition.category,
        "official": resource.official,
        "has_video": bool(edition.video_hash and edition.preview_hash),
        "illustrated": edition.revision == 1 and resource.id in _ILLUSTRATED,
        "featured": resource.featured,
        "owned": owner,
        "author": author,
        "creator": code,
        "published": resource.published,
        "published_at": resource.published_at,
        "updated_at": edition.created_at,
        "used_by": resource.used_by,
        "favorites": resource.favorites,
        "helpful": resource.helpful,
        "favorite": bool(flags and flags.favorite),
        "voted": bool(flags and flags.helpful),
        "saved": flags.saved if flags else None,
        "enabled": flags.enabled if flags else None,
        "last_used": flags.last_used if flags else None,
        "sample": edition.example[:220],
    }
    if owner or moderator:
        result.update(
            pending=resource.pending, submitted_at=resource.submitted_at, review=resource.review
        )
    if moderator and resource.official:
        result["latest"] = resource.revision
    if owner:
        result.update(linked=resource.linked, latest=resource.revision, archived=resource.archived)
    if detail:
        doc = edition.document
        result.update(
            body=doc.get("instructions") or doc.get("text") or doc.get("positive") or "",
            negative=doc.get("negative", ""),
            tags=doc.get("tags", []),
            cover_image=doc.get("cover_image", ""),
            sample_video=doc.get("sample_video", ""),
            example=edition.example,
            required_tools=doc.get("required_tools", []),
            files=doc.get("files", []),
        )
    if share:
        result["from_link"] = True
    return result


def listing(
    db,
    user,
    *,
    shelf,
    kind=None,
    category=None,
    creator=None,
    q="",
    sort="recommended",
    offset=0,
    limit=24,
    moderation=None,
    covers=True,
):
    query = base(user.id, shelf == "archived")
    if covers:
        query = query.options(undefer(E.thumbnail))
    own = R.owner_id == user.id
    current = case((own, R.revision), else_=func.coalesce(C.saved, R.published))
    order = (E.created_at.desc(),)
    if moderation:
        if moderation == "official":
            query = query.where(R.official, E.revision == R.revision)
        elif moderation == "pending":
            query = query.where(E.revision == R.pending)
            order = (R.submitted_at.asc(),)
        else:
            query = query.where(E.revision == R.published)
            order = (R.published_at.desc(),)
    elif shelf in {"market", "official", "featured"}:
        query = query.where(E.revision == R.published, E.approved)
        if shelf != "market":
            query = query.where(R.official if shelf == "official" else R.featured)
        if creator:
            query = query.where(account_key() == creator)
        popularity = (R.helpful * 3 + R.favorites * 2 + R.used_by).desc()
        order = {
            "recommended": (R.featured.desc(), popularity),
            "popular": (popularity,),
            "latest": (),
        }[sort] + (R.published_at.desc(),)
    else:
        # A creator's private head never becomes another account's saved version.
        query = query.where(visible(user.id))
        if shelf == "enabled":
            query = query.where(E.revision == C.enabled)
        else:
            query = query.where(E.revision == current)
        if shelf in {"mine", "drafts", "published", "archived"}:
            query = query.where(own)
            if shelf == "drafts":
                query = query.where(R.revision.is_distinct_from(R.published))
            elif shelf == "published":
                query = query.where(R.published.is_not(None))
        elif shelf == "library":
            query = query.where(or_(own, C.saved.is_not(None), C.favorite, C.enabled.is_not(None)))
            order = (C.last_used.desc().nullslast(), *order)
        elif shelf == "favorites":
            query = query.where(C.favorite)
        elif shelf == "recent":
            query = query.where(C.last_used.is_not(None))
            order = (C.last_used.desc(),)
    if kind:
        query = query.where(R.kind == kind)
    if category:
        query = query.where(E.category == category)
    if q := q.strip():
        query = query.where(
            or_(E.title.icontains(q, autoescape=True), E.description.icontains(q, autoescape=True))
        )
    rows = db.execute(query.order_by(*order, R.id).offset(offset).limit(limit + 1)).all()
    return {
        "items": [
            {
                **describe(r, user.id, moderator=bool(moderation)),
                **({"thumbnail": r[1].thumbnail} if covers and r[1].thumbnail else {}),
            }
            for r in rows[:limit]
        ],
        "more": len(rows) > limit,
        "offset": offset,
    }


def fetch(db, actor, ident=None, revision=None, *, token=None, moderator=False):
    query = base(actor.id).options(undefer(E.document))
    if token:
        query = query.where(
            R.link_digest == hashlib.sha256(token.encode()).hexdigest(), E.revision == R.linked
        )
    else:
        query = query.where(R.id == ident, E.revision == revision)
        if moderator:
            query = query.where(or_(R.official, E.revision == R.pending, E.revision == R.published))
        else:
            query = query.where(visible(actor.id))
    if not (row := db.execute(query).one_or_none()):
        raise missing()
    return row


def skill_versions(db, actor_id, keys=None):
    """Read only authorized snapshots. Optional automatic matches carry no new tool grants."""
    if not actor_id or keys == set():
        return {}
    payload = E.document.op("-")("cover_image").op("-")("sample_video").label("document")
    query = joined(E.resource_id, E.revision, payload, actor_id=actor_id).where(
        R.kind == "skill",
        visible(actor_id),
    )
    if keys is not None:
        query = query.where(tuple_(E.resource_id, E.revision).in_(keys))
    else:
        query = (
            query.where(E.revision == C.enabled)
            .order_by(C.last_used.desc().nullslast(), R.id)
            .limit(8)
        )
    return {
        (entry.resource_id, entry.revision): SimpleNamespace(
            archived=False,
            document={
                k: v for k, v in entry.document.items() if k not in {"cover_image", "sample_video"}
            },
        )
        for entry in db.execute(query)
    }
