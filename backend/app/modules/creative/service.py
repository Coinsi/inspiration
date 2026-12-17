"""All mutations are fenced by an owner, a revision and a row lock."""

import base64
import hashlib
import hmac
import json
import re
import uuid
from datetime import UTC, datetime

from sqlalchemy import func, select, update

from app.core import audit
from app.core.config import settings
from app.core.errors import Conflict, Forbidden
from app.core.localization import msg
from app.models.creative import Collection, Edition, Resource
from app.models.identity import AuditLog, User
from app.modules.creative import queries
from app.modules.creative.catalog_v1 import digest


def locked(db, ident, *, owner=None, archived=False, official=False):
    stmt = select(Resource).where(Resource.id == ident)
    if official:
        stmt = stmt.where(Resource.official)
    if owner:
        stmt = stmt.where(Resource.owner_id == owner)
    if not archived:
        stmt = stmt.where(~Resource.archived)
    item = db.scalar(stmt.with_for_update().execution_options(populate_existing=True))
    if not item:
        raise queries.missing()
    return item


def record(db, actor, resource, action, revision, **extra):
    audit.record(
        db,
        action="creative." + action,
        user_id=actor.id,
        target_type="creative_resource",
        target_id=resource.id,
        detail={"revision": revision, **extra},
    )
    db.flush()


def changed():
    return Conflict(msg("creative.changed"))


def _command(db, actor, item, data, *, review=False):
    """The resource is locked. A replay cannot re-share, unlist or approve again."""
    key = uuid.uuid5(item.id, f"creative:{actor.id}:{data.request_key}")
    action = "creative." + ("review." if review else "") + data.action
    signature = digest(data.model_dump(mode="json"))
    saved = db.get(AuditLog, key)
    if saved:
        if (
            saved.action != action
            or saved.user_id != actor.id
            or saved.target_id != item.id
            or saved.detail.get("signature") != signature
        ):
            raise changed()
        result = {"id": item.id, **saved.detail["response"]}
        if data.action == "share":
            token = _link(item.id, data.revision, data.request_key)
            if item.link_digest != hashlib.sha256(token.encode()).hexdigest():
                raise changed()
            result["token"] = token
        return result
    detail = {"revision": data.revision, "signature": signature}
    if review:
        detail["reason"] = data.reason
    entry = AuditLog(
        id=key,
        user_id=actor.id,
        action=action,
        target_type="creative_resource",
        target_id=item.id,
        detail=detail,
    )
    return entry


def _complete(db, entry, result):
    # A share secret belongs only in the original user's response, never the audit log.
    entry.detail = {
        **entry.detail,
        "response": {k: v for k, v in result.items() if k not in {"id", "token"}},
    }
    db.add(entry)
    db.flush()
    return result


def _disable_pins(db, item):
    # An unlisted resource must neither occupy an invisible slot nor silently
    # reactivate on re-publication. Project copies and saved bookmarks stay put.
    clause = update(Collection).where(
        Collection.resource_id == item.id, Collection.enabled.is_not(None)
    )
    if not item.archived and item.owner_id:
        clause = clause.where(Collection.user_id != item.owner_id)
    db.execute(clause.values(enabled=None))


def _thumbnail(cover):
    if not cover.startswith("data:image/jpeg;base64,"):
        return None
    import io

    from PIL import Image

    try:
        with Image.open(
            io.BytesIO(base64.b64decode(cover.split(",", 1)[1])), formats=("JPEG",)
        ) as img:
            if img.width * img.height > 12000000:
                raise ValueError
            img.thumbnail((360, 240))
            out = io.BytesIO()
            img.convert("RGB").save(out, format="JPEG", quality=75)
            return "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode()
    except (ValueError, OSError, Image.DecompressionBombError):
        raise Conflict(msg("creative.cover")) from None


def write(db, actor, data, ident=None, *, official=False, clip=None):
    draft = data.draft
    owner = None if official else actor.id
    namespace = "creative:official:" if official else "creative:"
    if (clip or draft.video_revision) and not official:
        raise Forbidden(msg("creative.videoSource"))
    upload = draft.model_dump(exclude={"video_revision"})
    if clip:
        upload["video_digest"] = clip.digest
    if draft.video_revision:
        if not ident:
            raise changed()
        # Only reuse an existing immutable revision of this very resource.
        upload["video_revision"] = draft.video_revision
    fingerprint = digest(upload)
    if not ident:
        # Serialize first-use of a request key, even if two requests arrive before insert.
        ident = uuid.uuid5(actor.id, namespace + str(data.request_key))
        db.scalar(select(User.id).where(User.id == actor.id).with_for_update())
        item = db.get(Resource, ident)
        if item:
            if item.owner_id != owner or db.get(Edition, (ident, 1)).digest != fingerprint:
                raise changed()
            return {"id": ident, "revision": 1}
        item = Resource(id=ident, kind=draft.kind, owner_id=owner, official=official)
        db.add(item)
        db.flush()
    else:
        item = locked(db, ident, owner=owner, official=official)
        if item.kind != draft.kind:
            raise changed()
        latest = db.get(Edition, (ident, item.revision))
        if latest.digest == fingerprint and data.revision in (item.revision - 1, item.revision):
            return {"id": ident, "revision": item.revision}
        if data.revision != item.revision:
            raise changed()
        if (
            draft.video_revision == item.revision and latest.video_hash
            and latest.title == draft.title and latest.category == draft.category
            and latest.example == draft.example and latest.description == draft.description
            and latest.document == draft.document()
        ):
            return {"id": ident, "revision": item.revision}
        item.revision += 1
    document = draft.document()
    if clip and not draft.cover_image:
        document["cover_image"] = clip.poster
    edition = Edition(
        resource_id=ident,
        revision=item.revision,
        title=draft.title,
        description=draft.description,
        category=draft.category,
        example=draft.example,
        document=document,
        digest=fingerprint,
        thumbnail=_thumbnail(document.get("cover_image")),
    )
    if official:
        check_distribution(edition)
    if clip:
        clip.store(db, edition)
    elif draft.video_revision:
        source = db.get(Edition, (ident, draft.video_revision))
        if not source or not source.video_hash or not source.preview_hash:
            raise changed()
        edition.video_hash, edition.preview_hash = source.video_hash, source.preview_hash
    db.add(edition)
    record(db, actor, item, "write_official" if official else "write", item.revision)
    return {"id": ident, "revision": item.revision}


def collect(db, actor, ident, data):
    if data.action == "enable":
        db.scalar(select(User.id).where(User.id == actor.id).with_for_update())
    resource = locked(db, ident)
    _, edition, flags, *_ = queries.fetch(db, actor, ident, data.revision)
    if not flags:
        flags = Collection(resource_id=ident, user_id=actor.id)
        db.add(flags)
    action = data.action
    if action in {"favorite", "unfavorite", "helpful", "unhelpful"}:
        field = "favorite" if action.endswith("favorite") else "helpful"
        counter = "favorites" if field == "favorite" else "helpful"
        desired = not action.startswith("un")
        if field == "helpful" and (resource.owner_id == actor.id or resource.published is None):
            raise Conflict(msg("creative.publicOnly"))
        if bool(getattr(flags, field)) != desired:
            setattr(flags, field, desired)
            setattr(resource, counter, max(0, getattr(resource, counter) + (1 if desired else -1)))
    elif action == "save":
        if flags.saved and flags.saved > data.revision:
            raise changed()
        flags.saved = edition.revision
    elif action == "remove":
        flags.saved = flags.enabled = None
    elif action == "enable":
        if (
            resource.kind != "skill"
            or sum(len(f["content"]) for f in edition.document.get("files", [])) > 60000
        ):
            raise Conflict(msg("creative.enableSmall"))
        if (
            not flags.enabled
            and db.scalar(
                select(func.count())
                .select_from(Collection)
                .where(
                    Collection.user_id == actor.id,
                    Collection.enabled.is_not(None),
                )
            )
            >= 8
        ):
            raise Conflict(msg("creative.enableLimit"))
        flags.enabled = edition.revision
        if resource.owner_id != actor.id:
            flags.saved = edition.revision
    elif action == "disable":
        flags.enabled = None
    else:
        if not flags.last_used:
            resource.used_by += 1
        flags.last_used = datetime.now(UTC)
    if action != "use":
        record(db, actor, resource, action, data.revision)
    db.flush()
    return {
        "id": resource.id,
        "revision": edition.revision,
        "enabled": flags.enabled,
        "saved": flags.saved,
    }


_SENSITIVE = re.compile(
    r"(?i)(?:-----BEGIN [A-Z ]*PRIVATE KEY|(?:sk-|ghp_|github_pat_)[a-z0-9_\-]{16,}"
    r"|(?:api[_\-]?key|password|secret|authorization|access_token|signature|x-amz-credential)"
    r"""[\\'"]*\s*[:=]\s*[\\'"]*(?:Bearer\s+)?[^\s'"\\]{5,}"""
    r"|\bBearer\s+[a-z0-9_\-\.]{12,}"
    r"|https?://[^/\s]+:[^/\s]+@|(?:file|blob)://|/api/v1/projects/)"
)


def check_distribution(edition):
    document = edition.document
    for f in document.get("files", []):
        if (
            f["encoding"] != "utf-8"
            or not f["path"].lower().endswith((".txt", ".md", ".json", ".yaml", ".yml", ".csv"))
            or f["path"].lower().startswith("scripts/")
        ):
            raise Conflict(msg("creative.unsafeFile"))
    cover = document.get("cover_image", "")
    if cover and not cover.startswith("data:image/jpeg;base64,"):
        raise Conflict(msg("creative.cover"))
    values = [
        edition.title,
        edition.example,
        edition.description,
        json.dumps({k: v for k, v in document.items() if k != "cover_image"}, ensure_ascii=False),
    ]
    if any(_SENSITIVE.search(field) for field in values):
        raise Conflict(msg("creative.sensitive"))


def _link(ident, revision, key):
    material = f"creative.share.v1:{ident}:{revision}:{key}"
    token = hmac.digest(settings.secret_key.encode(), material.encode(), "sha256")
    return base64.urlsafe_b64encode(token).decode().rstrip("=")


def manage(db, actor, ident, data):
    action = data.action
    item = locked(db, ident, owner=actor.id, archived=True)
    entry = _command(db, actor, item, data)
    if isinstance(entry, dict):
        return entry
    if item.archived != (action == "restore") or data.revision != item.revision:
        raise changed()
    result = {"id": ident, "revision": item.revision}
    if action in ("submit", "share"):
        edition = db.get(Edition, (item.id, item.revision))
        check_distribution(edition)
        if action == "submit":
            if not edition.description or item.published == item.revision:
                raise Conflict(msg("creative.needSummary"))
            if item.pending != item.revision:
                item.pending, item.submitted_at, item.review = (
                    item.revision,
                    datetime.now(UTC),
                    None,
                )
        else:
            result["token"] = _link(item.id, item.revision, data.request_key)
            item.linked = item.revision
            item.link_digest = hashlib.sha256(result["token"].encode()).hexdigest()
    elif action == "withdraw":
        item.pending = item.submitted_at = None
    elif action == "revoke":
        item.link_digest = item.linked = None
    elif action == "unlist":
        item.published = item.published_at = item.pending = item.submitted_at = None
        item.featured = False
        _disable_pins(db, item)
    elif action == "archive":
        item.archived = True
        item.published = item.published_at = item.pending = item.submitted_at = None
        item.link_digest = item.linked = None
        item.featured = False
        _disable_pins(db, item)
    elif action == "restore":
        item.archived = False
    return _complete(db, entry, result)


def publish_official(db, actor, ident, data):
    item = locked(db, ident, official=True)
    entry = _command(db, actor, item, data)
    if isinstance(entry, dict):
        return entry
    if (
        data.revision != item.revision
        or item.published_at != data.expected_at
        or item.published == data.revision
    ):
        raise changed()
    edition = db.get(Edition, (ident, item.revision))
    check_distribution(edition)
    if not edition.description:
        raise Conflict(msg("creative.needSummary"))
    edition.approved = True
    item.published = item.revision
    item.published_at = datetime.now(UTC)
    item.review = None
    return _complete(db, entry, {"id": ident, "published": item.published})


def review(db, actor, ident, data):
    item = locked(db, ident)
    if actor.id == item.owner_id:
        raise Forbidden(msg("creative.independent"))
    entry = _command(db, actor, item, data, review=True)
    if isinstance(entry, dict):
        return entry
    if data.action in ("reject", "remove") and not data.reason:
        raise Conflict(msg("creative.needReason"))
    if data.action in ("approve", "reject"):
        if item.pending != data.revision or item.submitted_at != data.expected_at:
            raise changed()
        if data.action == "approve":
            edition = db.get(Edition, (ident, data.revision))
            check_distribution(edition)
            edition.approved = True
            item.published = data.revision
            item.published_at = datetime.now(UTC)
        item.pending = item.submitted_at = None
        item.review = data.reason or None
    else:
        if item.published != data.revision or item.published_at != data.expected_at:
            raise changed()
        if data.action == "remove":
            item.published = item.published_at = item.link_digest = item.linked = None
            item.review = data.reason
            db.get(Edition, (ident, data.revision)).approved = False
            _disable_pins(db, item)
        item.featured = data.action == "feature"
    return _complete(db, entry, {"id": ident, "published": item.published})
