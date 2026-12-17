"""Versioned engineering documents; the timeline adapter is one supported kind.

Immutable revisions are never updated. Working timeline rows remain the sole editing
projection; candidates and commits resolve fixed document revisions, never latest.
"""

import copy
import hashlib
import json
import uuid
from dataclasses import dataclass

from sqlalchemy import and_, column, func, select, tuple_, values

from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.models.engineering import EngineeringDocument as Document
from app.models.engineering import EngineeringDocumentRevision as Revision
from app.models.engineering import EngineeringResource as Resource
from app.models.storage import Blob
from app.models.timeline import Timeline
from app.modules.engineering import document_types

SUPPORTED = document_types.CURRENT


def digest(inputs, payload):
    return hashlib.sha256(
        json.dumps(
            {"inputs": inputs, "payload": payload},
            sort_keys=True,
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        ).encode()
    ).hexdigest()


@dataclass(frozen=True)
class Draft:
    document_id: uuid.UUID
    kind: str
    title: str
    inputs: dict
    payload: dict
    timeline_id: uuid.UUID | None = None
    schema_version: int | None = None
    preserve_unknown: bool = False


def append(
    db,
    ctx,
    work_id,
    document_id,
    kind,
    title,
    inputs,
    payload,
    timeline_id=None,
    schema_version=None,
    preserve_unknown=False,
):
    draft = Draft(
        document_id, kind, title, inputs, payload, timeline_id, schema_version, preserve_unknown
    )
    return append_batch(db, ctx, work_id, [draft])[document_id]


def _validate(draft):
    if draft.kind not in SUPPORTED and not draft.preserve_unknown:
        raise CapabilityUnsupported(
            msg("engineering.noVerifierOrExecutionAdapterRegisteredForThisEditing")
        )
    version = draft.schema_version or SUPPORTED.get(draft.kind)
    try:
        if draft.preserve_unknown:
            document_types.validate_stored(draft.kind, version, draft.inputs, draft.payload)
        else:
            document_types.adapter(draft.kind, version).validate(draft.inputs, draft.payload)
    except ValueError as exc:
        raise CapabilityUnsupported(
            msg("engineering.invalidProjectDocumentStructure"), {"reason": str(exc)}
        ) from exc
    return version, digest(draft.inputs, draft.payload)


def append_batch(db, ctx, work_id, drafts):
    """Append one dependency level under the caller's work lock; reuse exact revisions."""
    return _append_level(db, ctx, {work_id: drafts})


def _append_level(db, ctx, groups):
    """Publish one level for a bounded page of locked works, never sharing identities."""
    signatures, by_id, owners = {}, {}, {}
    for work_id, drafts in groups.items():
        for draft in drafts:
            key = draft.document_id
            signature = _validate(draft)
            if key not in by_id:
                by_id[key], signatures[key], owners[key] = draft, signature, work_id
                continue
            previous = by_id[key]
            if (
                owners[key] != work_id or previous.kind != draft.kind
                or previous.timeline_id != draft.timeline_id or signatures[key] != signature
            ):
                raise Conflict(msg("engineering.oneChangeCannotOverwriteTheSameDocument"))
            # Multiple names may reference a single immutable resource in this work.
    if not by_id:
        return {}
    wanted = values(
        column("id", Document.id.type), column("version", Revision.schema_version.type),
        column("digest", Revision.content_hash.type), name="wanted",
    ).data([(key, *signature) for key, signature in signatures.items()])
    # Join the requested keys only. Avoid loading any previous JSON or scanning
    # all revisions into Python to allocate numbers and find prior exact matches.
    match = and_(
        Revision.schema_version == wanted.c.version, Revision.content_hash == wanted.c.digest
    )
    query = (
        select(
            Document.id, Document.work_id, Document.kind, Document.source_timeline_id,
            func.max(Revision.revision).label("latest"),
            func.max(Revision.revision).filter(match).label("prior"),
        )
        .select_from(Document)
        .join(wanted, Document.id == wanted.c.id)
        .outerjoin(Revision, Revision.document_id == Document.id)
        .group_by(Document.id)
    )
    stored = {row.id: row for row in db.execute(query)}
    documents, revisions, output = [], [], {}
    for key, draft in by_id.items():
        work_id = owners[key]
        doc = stored.get(key)
        if doc and (
            doc.work_id != work_id or doc.kind != draft.kind
            or doc.source_timeline_id != draft.timeline_id
        ):
            raise Conflict(msg("engineering.theDocumentIdentityDoesNotMatchTheTypeOrAffiliation"))
        if not doc:
            documents.append(Document(
                id=key, work_id=work_id, kind=draft.kind,
                title=draft.title, source_timeline_id=draft.timeline_id,
            ))
        number = doc.prior if doc else None
        if number is None:
            number = ((doc.latest if doc else None) or 0) + 1
            version, fingerprint = signatures[key]
            revisions.append(Revision(
                document_id=key, revision=number, schema_version=version, content_hash=fingerprint,
                pinned_resource_id=(
                    uuid.UUID(str(draft.payload["resource_id"]))
                    if draft.kind == "resource" else None
                ),
                inputs=copy.deepcopy(draft.inputs), payload=copy.deepcopy(draft.payload),
                created_by=ctx.user.id,
            ))
        output[key] = {"id": str(key), "revision": number}
    if documents:
        db.add_all(documents)
        db.flush()
    if revisions:
        db.add_all(revisions)
        db.flush()
    return output


def read_revision(db, work_id, document_id, revision):
    doc = db.get(Document, document_id)
    if not doc or doc.work_id != work_id:
        raise NotFound(msg('engineering.theProjectDocumentDoesNotExistOrDoesNotBelong'))
    row = db.get(Revision, (document_id, revision))
    if not row:
        raise NotFound(msg('engineering.noDocumentRevisionsExist'))
    return verified_revision(doc, row)


def verified_revision(doc, row):
    document_types.validate_stored(doc.kind, row.schema_version, row.inputs, row.payload)
    if digest(row.inputs, row.payload) != row.content_hash:
        raise Conflict(msg('engineering.engineeringDocumentContentVerificationFailed'))
    return doc, row


def _key(reference):
    return uuid.UUID(str(reference["id"])), reference["revision"]


def _fixed(db, work_id, keys):
    """Load exactly the referenced revisions in this work, validating each only once."""
    keys = set(keys)
    if not keys:
        return {}
    if len(keys) > 2000:
        raise CapabilityUnsupported(
            msg("engineering.thisProjectRequiresMoreResourcesThanCurrentlyAvailable")
        )
    query = (
        select(Document, Revision)
        .join(Revision, Document.id == Revision.document_id)
        .where(
            Document.work_id == work_id,
            tuple_(Revision.document_id, Revision.revision).in_(keys),
        )
        .execution_options(populate_existing=True)
    )
    rows = {
        (doc.id, row.revision): verified_revision(doc, row) for doc, row in db.execute(query)
    }
    if len(rows) != len(keys):
        # Distinguish a missing revision without exposing a foreign document.
        missing, _ = next(iter(keys - rows.keys()))
        if db.scalar(
            select(Document.id).where(Document.id == missing, Document.work_id == work_id)
        ):
            raise NotFound(msg("engineering.noDocumentRevisionsExist"))
        raise NotFound(msg("engineering.theProjectDocumentDoesNotExistOrDoesNotBelong"))
    return rows


def store_snapshot(db, ctx, work_id, snapshot, aspects=None):
    """Create resource leaves then sequence roots atomically with the candidate."""
    return _store_page(db, ctx, {work_id: (snapshot, aspects)})[work_id]


def _resource_drafts(work_id, snapshot):
    leaves, roots = [], {}
    for item in snapshot["resources"]:
        resource_id = uuid.uuid5(
            work_id, "resource:" + item["source_kind"] + ":" + item["source_id"]
        )
        roots[item["usage_id"]] = resource_id
        leaves.append(Draft(
            resource_id, "resource", item["name"], {},
            {key: item[key] for key in (
                "source_kind", "source_id", "resource_id", "blob_hash", "media_type"
            )},
        ))
    return leaves, roots


def _sequence_drafts(db, work_id, snapshot, aspects, names):
    refs = copy.deepcopy(snapshot.get("document_roots", {}))
    resource_refs = snapshot["resource_roots"]
    captures = snapshot.get("timeline_captures", {})
    prior = _fixed(db, work_id, (
        _key(refs[tid]) for tid in captures if tid in refs and not (aspects or {}).get(tid)
    ))
    by_timeline = {}
    for item in snapshot["resources"]:
        if tid := item.get("timeline_capture"):
            by_timeline.setdefault(tid, {})[item["usage_id"]] = {
                "target": resource_refs[item["usage_id"]],
                "media_type": item["media_type"],
            }
    sequences, keys = [], {}
    for tid, capture in captures.items():
        timeline_id = uuid.UUID(tid)
        editor = copy.deepcopy(capture["document"])
        editor.pop("revision", None)
        frozen = copy.deepcopy(capture["render_snapshot"])
        frozen["tracks"].pop("timeline_revision", None)
        aspect = (aspects or {}).get(tid)
        if not aspect and tid in refs:
            _, previous = prior[_key(refs[tid])]
            aspect = previous.payload["aspect_ratio"]
        keys[tid] = uuid.uuid5(work_id, "sequence:" + tid)
        sequences.append(Draft(
            keys[tid], "sequence.timeline", names.get(timeline_id, "剪辑文档"),
            by_timeline.get(tid, {}),
            {"editor": editor, "render_snapshot": frozen, "aspect_ratio": aspect or "16:9"},
            timeline_id,
        ))
    return sequences, refs, keys


def _manifest_draft(db, work_id, snapshot):
    refs = snapshot["document_roots"]
    resource_refs = snapshot["resource_roots"]
    inputs = {
        "sequence:" + tid: {"target": ref, "accepts": "sequence.timeline"}
        for tid, ref in refs.items()
    }
    inputs.update(
        {
            "resource:" + usage: {"target": ref, "accepts": "resource"}
            for usage, ref in resource_refs.items()
        }
    )
    outputs = {tid: {"input": "sequence:" + tid, "streams": ["picture", "sound"]} for tid in refs}
    native = snapshot.get("native_roots", {})
    fixed = _fixed(db, work_id, (_key(ref) for ref in native.values()))
    for key, ref in native.items():
        doc, content = fixed[_key(ref)]
        port = "document:" + key
        inputs[port] = {"target": ref, "accepts": doc.kind}
        outputs[key] = {
            "input": port,
            "streams": list(document_types.adapter(doc.kind, content.schema_version).output_streams)
            if document_types.available(doc.kind, content.schema_version)
            else snapshot.get("preserved_output_streams", {}).get(key, []),
        }
        snapshot.setdefault("preserved_output_streams", {})[key] = outputs[key]["streams"]
    return Draft(
        uuid.uuid5(work_id, "manifest"), "work.manifest", "作品工程清单", inputs,
        {"format": 1, "outputs": outputs},
    )


def _store_page(db, ctx, page):
    """Use the same document format for standalone commits and linked timeline saves."""
    leaves, roots = {}, {}
    timeline_ids = set()
    for wid, (snapshot, _) in page.items():
        leaves[wid], roots[wid] = _resource_drafts(wid, snapshot)
        timeline_ids.update(uuid.UUID(tid) for tid in snapshot.get("timeline_captures", {}))
    resources = _append_level(db, ctx, leaves)
    names = {}
    if timeline_ids:
        names = dict(db.execute(
            select(Timeline.id, Timeline.name)
            .where(Timeline.id.in_(timeline_ids), Timeline.project_id == ctx.project.id)
        ).all())
    drafts, refs, keys = {}, {}, {}
    for wid, (snapshot, aspects) in page.items():
        snapshot["resource_roots"] = {use: resources[key] for use, key in roots[wid].items()}
        drafts[wid], refs[wid], keys[wid] = _sequence_drafts(db, wid, snapshot, aspects, names)
    sequences = _append_level(db, ctx, drafts)
    manifests = {}
    for wid, (snapshot, _) in page.items():
        refs[wid].update({tid: sequences[key] for tid, key in keys[wid].items()})
        snapshot["document_roots"] = refs[wid]
        manifests[wid] = [_manifest_draft(db, wid, snapshot)]
    saved = _append_level(db, ctx, manifests)
    for wid, (snapshot, _) in page.items():
        snapshot["manifest_ref"] = saved[manifests[wid][0].document_id]
        snapshot["document_format"] = 1
    return refs


def compile_sequence(db, work_id, reference):
    doc, row = read_revision(db, work_id, uuid.UUID(reference["id"]), reference["revision"])
    if doc.kind != "sequence.timeline":
        raise CapabilityUnsupported(
            msg("engineering.thisDocumentDoesNotSupportEditingAndRendering")
        )
    frozen = copy.deepcopy(row.payload["render_snapshot"])
    leaves = [*frozen["clips"], *frozen["tracks"]["audio"], *frozen["tracks"]["visuals"]]
    used = set()
    resources = _fixed(db, work_id, (_key(link["target"]) for link in row.inputs.values()))
    for item in leaves:
        usage = item.get("usage_id")
        link = row.inputs.get(usage)
        if not link:
            raise Conflict(msg('engineering.theEngineeringDocumentLacksReferencesToFixedMaterials'))
        child, resource = resources[_key(link["target"])]
        if child.kind != "resource" or resource.inputs:
            raise CapabilityUnsupported(
                msg("engineering.theCurrentEditingAdapterOnlyAcceptsInputFromFixed")
            )
        if (
            item["blob_hash"] != resource.payload["blob_hash"]
            or link["media_type"] != resource.payload["media_type"]
        ):
            raise Conflict(msg('engineering.theResourceTypeOrFileDoesNotMatchTheDocument'))
        used.add(usage)
    if used != set(row.inputs):
        raise Conflict(msg('engineering.theDocumentContainsMediaDependenciesThatAreNotDeclared'))
    return frozen, row.payload["aspect_ratio"]


def sequence_view(db, work_id, document_id, revision):
    return _view(*read_revision(db, work_id, document_id, revision))


def _view(doc, row):
    return {
        "id": str(doc.id),
        "title": doc.title,
        "kind": doc.kind,
        "source_timeline_id": str(doc.source_timeline_id) if doc.source_timeline_id else None,
        "revision": row.revision,
        "schema_version": row.schema_version,
        "adapter_available": document_types.available(doc.kind, row.schema_version),
        "content_hash": row.content_hash,
        "inputs": row.inputs,
        "payload": row.payload,
        "created_at": row.created_at,
    }


def index(db, work_id):
    """The revision picker needs neither document payloads nor their input graphs."""
    from app.models.work import WorkTimeline

    # Join the revision's scoped pin without touching any JSON, even for large timelines.
    query = (
        select(
            Document.id, Document.title, Document.kind, Document.source_timeline_id,
            WorkTimeline.document_revision, Revision.revision, Revision.schema_version,
            Revision.content_hash, Revision.created_at, Resource.media_type,
            Blob.hash.label("blob_hash"), Blob.width, Blob.height, Blob.duration_ms,
        )
        .outerjoin(Revision, Revision.document_id == Document.id)
        .outerjoin(
            Resource,
            and_(
                Document.kind == "resource",
                Resource.work_id == Document.work_id,
                Resource.id == Revision.pinned_resource_id,
            ),
        )
        .outerjoin(Blob, Blob.hash == Resource.blob_hash)
        .outerjoin(
            WorkTimeline,
            and_(
                WorkTimeline.work_id == Document.work_id,
                WorkTimeline.timeline_id == Document.source_timeline_id,
            ),
        )
        .where(Document.work_id == work_id)
        .order_by(Document.created_at, Document.id, Revision.revision.desc())
    )
    documents = {}
    for row in db.execute(query):
        if row.id not in documents:
            documents[row.id] = {
                "working_revision": row.document_revision,
                "id": str(row.id),
                "title": row.title,
                "kind": row.kind,
                "source_timeline_id": (
                    str(row.source_timeline_id) if row.source_timeline_id else None
                ),
                "revisions": [],
            }
        if row.revision is not None:
            documents[row.id]["revisions"].append({
                "revision": row.revision,
                "schema_version": row.schema_version,
                "adapter_available": document_types.available(row.kind, row.schema_version),
                "content_hash": row.content_hash,
                "created_at": row.created_at,
            })
            if row.blob_hash:
                documents[row.id]["revisions"][-1]["media"] = {
                    "blob_hash": row.blob_hash,
                    "media_type": row.media_type,
                    "width": row.width,
                    "height": row.height,
                    "duration_ms": row.duration_ms,
                }
    return list(documents.values())


def _working_snapshot(db, ctx, timeline_id, document, edit=None):
    from app.modules.engineering import timeline
    from app.modules.generation.jobs import document_render_snapshot, resolved_render_snapshot
    from app.modules.timeline.schemas import TimelineDocumentIn

    if document["items"]:
        dto = TimelineDocumentIn.model_validate(document)
        if edit is None:
            document, frozen = document_render_snapshot(db, ctx, timeline_id, dto, current=document)
        else:
            document, frozen = resolved_render_snapshot(
                dto, document["subtitles"], edit.tracks, edit.overlays, edit.sources
            )
    else:
        if document["audio"] or document["visuals"] or document["subtitles"]:
            raise CapabilityUnsupported(
                msg("engineering.theCurrentSequenceAdapterDoesNotSupportAudioOr")
            )
        frozen = {"clips": [], "tracks": {"audio": [], "visuals": [], "subtitles": []}}
    snapshot = {"resources": []}
    timeline.store(snapshot, timeline_id, document, frozen)
    return snapshot


def _working_aspects(db, links, tid):
    # Working aspect ratios belong to each work, even for a shared timeline.
    wanted = {
        (uuid.uuid5(link.work_id, "sequence:" + tid), link.document_revision): link.work_id
        for link in links if link.document_revision
    }
    if not wanted:
        return {}
    stored = db.execute(
        select(Document, Revision)
        .join(Revision, Revision.document_id == Document.id)
        .where(tuple_(Revision.document_id, Revision.revision).in_(wanted))
        .execution_options(populate_existing=True)
    )
    aspects = {}
    for doc, revision in stored:
        owner = wanted[doc.id, revision.revision]
        if (
            doc.work_id != owner or doc.kind != "sequence.timeline"
            or str(doc.source_timeline_id) != tid
        ):
            raise Conflict(msg("engineering.theDocumentIdentityDoesNotMatchTheTypeOrAffiliation"))
        verified_revision(doc, revision)
        aspects[owner] = {tid: revision.payload["aspect_ratio"]}
    if len(aspects) != len(wanted):
        raise NotFound(msg("engineering.noDocumentRevisionsExist"))
    return aspects


def _sync_page(db, ctx, links, timeline_id, template):
    from app.modules.engineering import service

    tid = str(timeline_id)
    works = [link.work_id for link in links]
    aspects = _working_aspects(db, links, tid)
    by_work = service.pin_shared_items(db, ctx, works, template["resources"])
    page = {}
    for wid in works:
        # Capture and usage IDs are common. Resource identities and document
        # hashes depend on the destination work, never copy another work's pins.
        resources = []
        for item, src in zip(template["resources"], by_work[wid], strict=True):
            if src.blob_hash != item["blob_hash"]:
                raise Conflict(msg("engineering.theWorkingDocumentMediaSourceHasChanged"))
            resources.append({**item, "resource_id": str(src.id), "media_type": src.media_type})
        page[wid] = ({**template, "resources": resources}, aspects.get(wid))
    refs = _store_page(db, ctx, page)
    for link in links:
        link.document_revision = refs[link.work_id][tid]["revision"]
    db.flush()
    return refs


def sync_working(db, ctx, work_id, timeline_id):
    """Persist an editable revision without promoting it to adopted content."""
    from app.models.work import WorkTimeline
    from app.modules.engineering import service
    from app.modules.timeline import editing

    service.work(db, ctx, work_id, lock=True)
    document = editing.document(db, ctx.project.id, timeline_id)
    template = _working_snapshot(db, ctx, timeline_id, document)
    link = db.get(WorkTimeline, (work_id, timeline_id))
    if not link:
        link = WorkTimeline(work_id=work_id, timeline_id=timeline_id)
        db.add(link)
    return _sync_page(db, ctx, [link], timeline_id, template)[work_id][str(timeline_id)]


def sync_linked(db, ctx, timeline_id, *, document, edit):
    """Fan out the locked editor capture without re-reading it per linked work."""
    from app.models.work import CreativeWork, WorkTimeline

    links = list(db.scalars(
        select(WorkTimeline)
        .where(WorkTimeline.timeline_id == timeline_id)
        .order_by(WorkTimeline.work_id)
        .execution_options(populate_existing=True)
    ))
    if not links:
        return
    template = _working_snapshot(db, ctx, timeline_id, document, edit)
    # The caller already owns the project lock. Lock works in UUID order,
    # rechecking every association, and bound memory for large subtitle tracks.
    for start in range(0, len(links), 16):
        batch = links[start : start + 16]
        owners = list(db.scalars(
            select(CreativeWork.id)
            .where(
                CreativeWork.project_id == ctx.project.id,
                CreativeWork.id.in_([link.work_id for link in batch]),
            )
            .order_by(CreativeWork.id)
            .with_for_update()
        ))
        if len(owners) != len(batch):
            raise NotFound(msg("engineering.theWorkDoesNotExist"))
        _sync_page(db, ctx, batch, timeline_id, template)


def initialize(db, ctx, work_id):
    return append(
        db,
        ctx,
        work_id,
        uuid.uuid5(work_id, "manifest"),
        "work.manifest",
        "作品工程清单",
        {},
        {"format": 1, "outputs": {}},
    )


def closure(db, work_id, reference):
    return dependencies(db, work_id, [reference])


def dependencies(db, work_id, references):
    """Fetch dependencies by depth, then check edges in the original post-order."""
    roots = list(dict.fromkeys(_key(ref) for ref in references))
    pending, nodes = set(roots), {}
    for _ in range(32):
        if not pending:
            break
        if len(nodes) + len(pending) > 2000:
            raise CapabilityUnsupported(
                msg("engineering.thisProjectRequiresMoreResourcesThanCurrentlyAvailable")
            )
        level = _fixed(db, work_id, pending)
        nodes.update(level)
        pending = {
            _key(link["target"]) for _, row in level.values() for link in row.inputs.values()
        } - nodes.keys()
    if pending:
        raise CapabilityUnsupported(
            msg("engineering.thisProjectRequiresMoreResourcesThanCurrentlyAvailable")
        )
    valid_media = {
        "image.document": {"image"},
        "audio.document": {"audio", "video"},
        "composition.document": {"image", "video"},
    }
    result, active, seen = [], set(), set()

    def visit(key):
        if key in active:
            raise Conflict(msg("engineering.theProjectDependenciesHaveLoops"))
        if key in seen:
            return
        if len(active) >= 32:
            raise CapabilityUnsupported(
                msg("engineering.thisProjectRequiresMoreResourcesThanCurrentlyAvailable")
            )
        active.add(key)
        doc, row = nodes[key]
        for link in row.inputs.values():
            target = _key(link["target"])
            child, resource = nodes[target]
            if link.get("accepts") and child.kind != link["accepts"]:
                raise Conflict(msg("engineering.theProjectDependencyTypeDoesNotMatch"))
            if (
                child.kind == "resource"
                and doc.kind in valid_media
                and resource.payload["media_type"] not in valid_media[doc.kind]
            ):
                raise Conflict(msg("engineering.theMediaStreamTypeIsNotApplicableToThis"))
            visit(target)
        active.remove(key)
        seen.add(key)
        result.append(_view(doc, row))

    for root in roots:
        visit(root)
    return result
