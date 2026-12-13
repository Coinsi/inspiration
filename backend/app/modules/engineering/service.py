"""Append-only work snapshots and reviewed changes through existing domain writers.

Timeline snapshots are frozen records; editing.save_document remains the sole writer.
This bridge does not implement the full future composition format.
"""

import copy
import hashlib
import json
import uuid

from sqlalchemy import select, tuple_

from app.core import audit
from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.core.permissions import require
from app.models.engineering import EngineeringChange, EngineeringCommit, EngineeringResource
from app.models.generation import Generation
from app.models.storage import Blob
from app.models.work import CreativeWork
from app.modules.conversation.works import get as get_work
from app.modules.engineering import schemas


def work(db, ctx, work_id, lock=False):
    if lock:
        # Timeline editing also locks project first. Keep one order across entry points.
        from app.models.identity import Project

        db.scalar(select(Project).where(Project.id == ctx.project.id).with_for_update())
    row = (
        db.scalar(
            select(CreativeWork)
            .where(CreativeWork.id == work_id, CreativeWork.project_id == ctx.project.id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if lock
        else get_work(db, ctx.project.id, work_id)
    )
    if not row:
        raise NotFound(msg('engineering.theWorkDoesNotExist'))
    get_work(db, ctx.project.id, work_id)
    return row


def commit_at(db, work_id, revision):
    row = db.scalar(
        select(EngineeringCommit).where(
            EngineeringCommit.work_id == work_id, EngineeringCommit.revision == revision
        )
    )
    if not row:
        raise NotFound(msg('engineering.theProjectVersionDoesNotExist'))
    return row


def snapshot_at(db, work_id, revision):
    if revision == 0:
        from app.models.engineering import EngineeringDocumentRevision

        initial = db.get(EngineeringDocumentRevision, (uuid.uuid5(work_id, "manifest"), 1))
        snapshot = {"schema": "studio.resource_manifest@1", "resources": []}
        if initial and not initial.inputs:
            snapshot.update(
                document_format=1,
                document_roots={},
                resource_roots={},
                manifest_ref={"id": str(initial.document_id), "revision": 1},
            )
        return snapshot
    return copy.deepcopy(commit_at(db, work_id, revision).snapshot)


def read(db, ctx, work_id):
    row = work(db, ctx, work_id)
    return {
        "work_id": row.id,
        "revision": row.engineering_revision,
        "snapshot": snapshot_at(db, row.id, row.engineering_revision),
        "capabilities": [
            "resource.add",
            "resource.remove",
            "restore",
            "timeline.capture",
            "timeline.edit",
            "timeline.restore",
            "candidate.preview",
            "document.put",
            "document.migrate",
            "document.retarget",
            "instance.retarget",
            "instance.retarget_path",
            "time.locate",
            "package.import",
            "package.export",
            "change.impact",
        ],
        "renderable": False,
    }


def pin(db, ctx, work_id, command):
    return _pin_many(db, ctx, work_id, [command])[0]


def _pin_many(db, ctx, work_id, commands, *, existing_only=False):
    return _pin_page(db, ctx, [work_id], commands, existing_only=existing_only)[work_id]


def _pin_page(db, ctx, work_ids, commands, *, existing_only=False):
    """Resolve one shared source set while holding all destination work locks."""
    from app.models.library import MediaVersion
    from app.modules.library.service import lock_version_roots

    if not commands:
        return {wid: [] for wid in work_ids}
    keys = [(c.source_kind, c.source_id) for c in commands]
    versions = {ident for kind, ident in keys if kind == "library"}
    generations = {ident for kind, ident in keys if kind == "generation"}
    sources = {}
    if versions:
        locked = lock_version_roots(db, ctx.project.id, versions)
        query = (
            select(MediaVersion.id, MediaVersion.status, MediaVersion.original_hash,
                   MediaVersion.media_type, Blob.hash)
            .outerjoin(Blob, Blob.hash == MediaVersion.original_hash)
            .where(MediaVersion.id.in_(versions), MediaVersion.media_id.in_(locked))
        )
        for ident, status, original, kind, blob in db.execute(query):
            if status != "ready" or not original:
                raise CapabilityUnsupported(msg("engineering.theMaterialsAreNotReadyYet"))
            sources["library", ident] = blob, kind
        if len(sources) != len(versions):
            raise NotFound(msg("library.theMaterialVersionDoesNotExist"))
    if generations:
        query = (
            select(Generation.id, Generation.output_type, Blob.hash)
            .outerjoin(Blob, Blob.hash == Generation.output_blob_hash)
            .where(Generation.project_id == ctx.project.id, Generation.id.in_(generations))
        )
        for ident, kind, blob in db.execute(query):
            sources["generation", ident] = blob, kind
        if len(sources) != len(versions) + len(generations):
            raise NotFound(msg("engineering.theGeneratedResultDoesNotExist"))
    Resource = EngineeringResource
    resource_query = (
        select(Resource)
        .where(
            Resource.work_id.in_(work_ids),
            tuple_(Resource.source_kind, Resource.source_id).in_(sources.keys()),
        )
        .execution_options(populate_existing=True)
    )
    found = {
        (r.work_id, (r.source_kind, r.source_id)): r for r in db.scalars(resource_query)
    }
    created = []
    for work_id in work_ids:
        for key in dict.fromkeys(keys):
            source_kind, source_id = key
            blob_hash, media_type = sources[key]
            if not blob_hash:
                raise CapabilityUnsupported(msg("engineering.theSourceFileIsUnavailable"))
            if row := found.get((work_id, key)):
                if row.blob_hash != blob_hash or row.media_type != media_type:
                    raise Conflict(msg("engineering.theSourceVersionContentHasChangedAndCannotBe"))
                continue
            if existing_only:
                raise Conflict(msg("engineering.projectReferenceAndFixedSourcesDoNotMatch"))
            found[work_id, key] = Resource(
                work_id=work_id,
                source_kind=source_kind,
                source_id=source_id,
                blob_hash=blob_hash,
                media_type=media_type,
                media_version_id=source_id if source_kind == "library" else None,
                generation_id=source_id if source_kind == "generation" else None,
            )
            created.append(found[work_id, key])
    if created:
        db.add_all(created)
        db.flush()
    return {wid: [found[wid, key] for key in keys] for wid in work_ids}


def pin_items(db, ctx, work_id, items, *, existing_only=False):
    return pin_shared_items(db, ctx, [work_id], items, existing_only=existing_only)[work_id]


def pin_shared_items(db, ctx, work_ids, items, *, existing_only=False):
    commands = [
        schemas.Add(
            operation="resource.add",
            **{k: item[k] for k in ("usage_id", "source_kind", "source_id", "name")},
        )
        for item in items
    ]
    return _pin_page(db, ctx, work_ids, commands, existing_only=existing_only)


def validate_sources(db, ctx, work_id, snapshot, *, reachable=None):
    # A nested document may retain sources no longer listed at the top level.
    if reachable is None:
        from app.modules.engineering.documents import closure

        ref = snapshot.get("manifest_ref")
        reachable = closure(db, work_id, ref) if ref else []
    items = list(snapshot["resources"])
    items.extend(
        {**node["payload"], "usage_id": node["id"], "name": node["title"]}
        for node in reachable if node["kind"] == "resource"
    )
    rows = pin_items(db, ctx, work_id, items, existing_only=True)
    for item, row in zip(items, rows, strict=True):
        if (
            str(row.id) != item["resource_id"] or row.blob_hash != item["blob_hash"]
            or row.media_type != item.get("media_type", row.media_type)
        ):
            raise Conflict(msg("engineering.projectReferenceAndFixedSourcesDoNotMatch"))
    return reachable


def change_out(row):
    return {
        "id": row.id,
        "created_at": row.created_at,
        "base_revision": row.base_revision,
        "fingerprint": row.fingerprint,
        "status": row.status,
        "committed_revision": row.committed_revision,
        "decision_note": row.decision_note,
        "snapshot": row.snapshot,
        "timeline_update": row.timeline_update,
        "preview_job_id": row.preview_job_id,
        "canonical_commands": row.canonical_commands,
        "read_preconditions": row.read_preconditions,
        "write_scopes": row.write_scopes,
        "provenance": row.provenance,
        "rebased_from_id": row.rebased_from_id,
    }


def proposal_fingerprint(data):
    """Shared by the writer and recovery of a lost tool receipt."""
    # Keep fingerprints of requests made before the collaboration contract stable.
    request_content = data.model_dump(mode="json", exclude={"read_preconditions", "provenance"})
    if data.read_preconditions:
        request_content["read_preconditions"] = [
            item.model_dump(mode="json") for item in data.read_preconditions
        ]
    if any(data.provenance.model_dump().values()):
        request_content["provenance"] = data.provenance.model_dump(mode="json")
    return hashlib.sha256(
        json.dumps(
            request_content, sort_keys=True, ensure_ascii=False, separators=(",", ":")
        ).encode()
    ).hexdigest()


def propose(db, ctx, work_id, data):
    require(ctx.role, "engineering.edit")
    row = work(db, ctx, work_id, lock=True)
    fp = proposal_fingerprint(data)
    prior = db.scalar(
        select(EngineeringChange).where(
            EngineeringChange.work_id == row.id,
            EngineeringChange.created_by == ctx.user.id,
            EngineeringChange.request_key == data.request_key,
        )
    )
    if prior:
        if prior.fingerprint != fp:
            raise Conflict(
                msg("engineering.theRequestIdentifierHasBeenUsedForDifferentModifications")
            )
        return change_out(prior)
    if data.base_revision > row.engineering_revision:
        raise Conflict(msg('engineering.theProjectBaselineVersionDoesNotExistYet'))
    if any(isinstance(c, schemas.Restore) for c in data.commands) and len(data.commands) != 1:
        raise CapabilityUnsupported(
            msg("engineering.theRestorationOperationRequiresIndividualReview")
        )
    base = snapshot_at(db, row.id, data.base_revision)
    candidate = copy.deepcopy(base)
    imports = [c for c in data.commands if isinstance(c, schemas.ImportPackage)]
    if imports:
        if len(data.commands) != 1 or row.engineering_revision != 0:
            raise Conflict(msg('engineering.theProjectPackageMustBeImportedSeparatelyForNew'))
        from app.models.engineering import EngineeringDocument

        if db.scalar(
            select(EngineeringDocument.id)
            .where(
                EngineeringDocument.work_id == row.id,
                EngineeringDocument.kind != "work.manifest",
            )
            .limit(1)
        ):
            raise Conflict(
                msg("engineering.theWorkAlreadyHasWorkingDocumentsPleaseImportThemAfter")
            )
    update = {}
    timeline_updates = []
    editing_commands = [
        c
        for c in data.commands
        if isinstance(c, (schemas.EditTimeline, schemas.RestoreTimeline, schemas.EditDocument))
    ]
    if editing_commands and any(isinstance(c, schemas.CaptureTimeline) for c in data.commands):
        raise CapabilityUnsupported(
            msg("engineering.editingModificationsCannotBeCombinedWithRewindingPleaseMaintain")
        )
    native_commands = []
    for c in data.commands:
        if isinstance(c, schemas.RetargetInstancePath):
            from app.modules.engineering.instances import retarget_path

            edits, forks = retarget_path(db, row.id, c)
            native_commands.extend(edits)
            candidate.setdefault("derived_documents", []).extend(forks)
            continue
        if isinstance(c, schemas.RetargetInstances):
            from app.modules.engineering.instances import retarget

            native_commands.append(retarget(db, row.id, c))
            continue
        if isinstance(c, schemas.RetargetDocument):
            from app.modules.engineering import documents

            doc, fixed = documents.read_revision(db, row.id, c.document_id, c.expected_revision)
            inputs = copy.deepcopy(fixed.inputs)
            aliases = set()
            for replacement in c.inputs:
                if replacement.alias in aliases:
                    raise Conflict(msg('engineering.oneChangeCannotReplaceTheSameInputRepeatedly'))
                aliases.add(replacement.alias)
                link = inputs.get(replacement.alias)
                if not link or link.get("target") != replacement.expected.model_dump(mode="json"):
                    raise Conflict(msg('engineering.theOriginalReferenceAtThisPositionHasChanged'))
                link["target"] = replacement.target.model_dump(mode="json")
            native_commands.append(
                schemas.PutNativeDocument(
                    operation="document.put",
                    document_id=doc.id,
                    expected_revision=c.expected_revision,
                    kind=doc.kind,
                    schema_version=fixed.schema_version,
                    title=doc.title,
                    inputs=inputs,
                    payload=copy.deepcopy(fixed.payload),
                )
            )
            continue
        if isinstance(c, schemas.MigrateDocument):
            from app.modules.engineering import document_types, documents

            doc, fixed = documents.read_revision(db, row.id, c.document_id, c.document_revision)
            if not document_types.adapter(doc.kind, c.target_schema_version).editable:
                raise CapabilityUnsupported(
                    msg("engineering.thisTypeRequiresADedicatedMigrationAdapter")
                )
            inputs, payload, steps = document_types.migrate(
                doc.kind, fixed.schema_version, c.target_schema_version, fixed.inputs, fixed.payload
            )
            native_commands.append(
                schemas.PutNativeDocument(
                    operation="document.put",
                    document_id=doc.id,
                    expected_revision=c.expected_revision,
                    kind=doc.kind,
                    schema_version=c.target_schema_version,
                    title=doc.title,
                    inputs=inputs,
                    payload=payload,
                )
            )
            candidate.setdefault("migrations", []).append(
                {
                    "document_id": str(doc.id),
                    "source_revision": fixed.revision,
                    "steps": steps,
                }
            )
            continue
        if isinstance(c, schemas.ImportPackage):
            from app.modules.engineering.packages import import_snapshot

            candidate = import_snapshot(db, ctx, row.id, c.package)
            continue
        if isinstance(c, schemas.PutNativeDocument):
            # Resolve the entire batch after resources have been pinned.
            native_commands.append(c)
            continue
        if isinstance(c, (schemas.EditTimeline, schemas.RestoreTimeline, schemas.EditDocument)):
            from app.modules.engineering.review import propose_timeline

            if isinstance(c, schemas.EditDocument):
                from app.modules.engineering.documents import read_revision

                doc, fixed = read_revision(db, row.id, c.document_id, c.document_revision)
                if doc.kind != "sequence.timeline" or not doc.source_timeline_id:
                    raise CapabilityUnsupported(
                        msg("engineering.thisDocumentHasNotBeenConnectedToTheEditorYet")
                    )
                editor = (
                    c.document.model_dump(mode="json")
                    if c.document
                    else copy.deepcopy(fixed.payload["editor"])
                )
                if c.document and c.document.revision != c.timeline_revision:
                    raise Conflict(
                        msg("engineering.theVersionsOfTheTimelineHaveInconsistentPrerequisites")
                    )
                editor["revision"] = c.timeline_revision
                c = schemas.EditTimeline(
                    operation="timeline.edit",
                    timeline_id=doc.source_timeline_id,
                    document=editor,
                    aspect_ratio=c.aspect_ratio or fixed.payload["aspect_ratio"],
                )
            update = propose_timeline(db, ctx, row, candidate, c)
            if any(u["timeline_id"] == update["timeline_id"] for u in timeline_updates):
                raise Conflict(
                    msg("engineering.oneEngineeringChangeCannotInvolveRepeatedModificationsToThe")
                )
            timeline_updates.append(update)
            continue
        if isinstance(c, schemas.CaptureTimeline):
            from app.modules.engineering.timeline import capture

            capture(db, ctx, candidate, c)
            continue
        if isinstance(c, schemas.Restore):
            candidate = snapshot_at(db, row.id, c.revision)
            continue
        usage = str(c.usage_id)
        found = next((i for i in candidate["resources"] if i["usage_id"] == usage), None)
        if isinstance(c, schemas.Remove):
            if not found:
                raise NotFound(msg('engineering.theMaterialsUsedInTheWorkDoNotExist'))
            if found.get("timeline_capture"):
                raise Conflict(msg('engineering.theMaterialsInTheTimelineSnapshotCannotBeRemoved'))
            candidate["resources"].remove(found)
        else:
            if found:
                raise Conflict(msg('engineering.thisUsageIdAlreadyExists'))
            candidate["resources"].append(
                {
                    "usage_id": usage,
                    "source_kind": c.source_kind,
                    "source_id": str(c.source_id),
                    "name": c.name,
                }
            )
    if len(candidate["resources"]) > 1000:
        raise CapabilityUnsupported(msg('engineering.atThisStageAMaximumOf1000MaterialsCan'))
    if len({i["usage_id"] for i in candidate["resources"]}) != len(candidate["resources"]):
        raise Conflict(msg('engineering.materialUsageIdentifiersAreDuplicated'))
    pins = pin_items(db, ctx, row.id, candidate["resources"])
    for item, src in zip(candidate["resources"], pins, strict=True):
        if "resource_id" in item and (
            item["resource_id"] != str(src.id) or item["blob_hash"] != src.blob_hash
        ):
            raise Conflict(msg('engineering.projectReferenceAndFixedSourcesDoNotMatch'))
        if "blob_hash" in item and item["blob_hash"] != src.blob_hash:
            raise Conflict(msg('engineering.theTimelineReferencesDoNotMatchTheFixedSources'))
        item.update(resource_id=str(src.id), blob_hash=src.blob_hash, media_type=src.media_type)
    from app.modules.engineering import batch
    from app.modules.engineering.documents import closure, store_snapshot

    batch.apply(
        db,
        ctx,
        row.id,
        candidate,
        native_commands,
    )

    roots = store_snapshot(
        db,
        ctx,
        row.id,
        candidate,
        {u["timeline_id"]: u["aspect_ratio"] for u in timeline_updates} or None,
    )
    reachable = closure(db, row.id, candidate["manifest_ref"])
    reachable_ids = {node["id"] for node in reachable}
    if any(
        not c.publish_output and str(c.document_id) not in reachable_ids for c in native_commands
    ):
        raise Conflict(msg('engineering.theDependentDocumentationMustBeCitedInTheWork'))
    validate_sources(db, ctx, row.id, candidate, reachable=reachable)
    from app.modules.engineering.native_v2 import review_items

    candidate["sync_reviews"] = review_items(reachable)
    for item in timeline_updates:
        item["document_ref"] = roots[item["timeline_id"]]
    if timeline_updates:
        update = timeline_updates[0]
        if len(timeline_updates) > 1:
            update["additional_updates"] = timeline_updates[1:]
            update["summary"].append(
                f"本候选共修改 {len(timeline_updates)} 条剪辑，全部预览完成后一起采用"
            )
        if native_commands:
            update["summary"].extend(
                f"同时采用工程文档：{command.title}（{command.kind}）；剪辑预览不代表该文档已完成渲染验收"
                for command in native_commands
            )
    from app.modules.engineering.collaboration import capture_contract

    reads, writes = capture_contract(db, ctx, row.id, base, data, timeline_updates)
    change = EngineeringChange(
        work_id=row.id,
        created_by=ctx.user.id,
        request_key=data.request_key,
        fingerprint=fp,
        base_revision=data.base_revision,
        snapshot=candidate,
        timeline_update=update,
        canonical_commands=[command.model_dump(mode="json") for command in data.commands],
        read_preconditions=reads,
        write_scopes=writes,
        provenance=data.provenance.model_dump(mode="json", exclude_none=True),
    )
    db.add(change)
    db.flush()
    return change_out(change)


def _decision(db, ctx, work_id, change_id, data, status):
    require(ctx.role, "engineering.adopt")
    waiting = data.waiting
    if waiting:
        # Acquire the run before the project/work, like the agent action path.
        from app.modules.harness import candidate_wait
        from app.modules.harness.service import get_run

        run = get_run(db, ctx, waiting.run_id, lock=True)
    row = work(db, ctx, work_id, lock=True)
    change = db.scalar(
        select(EngineeringChange)
        .where(EngineeringChange.id == change_id, EngineeringChange.work_id == row.id)
        .execution_options(populate_existing=True)
    )
    if not change:
        raise NotFound(msg("engineering.noModificationCandidatesExist"))
    if change.fingerprint != data.fingerprint:
        raise Conflict(msg("engineering.reviewContentDoesNotMatch"))
    if change.status == status:
        if status == "rejected" and (change.decision_note or "") != data.note.strip():
            raise Conflict(msg("engineering.alreadyReviewed"))
        return row, change
    if change.status != "proposed":
        raise Conflict(msg("engineering.alreadyReviewed"))
    if waiting:
        candidate_wait.check_waiter(db, run, waiting, change)
    return row, change


def reject(db, ctx, work_id, change_id, data):
    from app.modules.harness import wake

    row, change = _decision(db, ctx, work_id, change_id, data, "rejected")
    if change.status != "rejected":
        change.status = "rejected"
        change.decision_note = data.note.strip() or None
        change.decision_by = ctx.user.id
        audit.record(
            db, action="engineering.reject", user_id=ctx.user.id,
            project_id=ctx.project.id, target_id=row.id, detail={"change_id": str(change.id)},
        )
        db.flush()
        wake.candidate_decided(db, row.id, change.id)
    return change_out(change)


def accept(db, ctx, work_id, change_id, data):
    from app.modules.harness import wake

    row, change = _decision(db, ctx, work_id, change_id, data, "accepted")
    if change.status == "accepted":
        return change_out(change)
    if change.base_revision != row.engineering_revision:
        raise Conflict(msg('engineering.projectHasBeenUpdatedOldCandidatesAreRetainedBut'))
    from app.modules.engineering.collaboration import conflicts

    changed = conflicts(db, ctx, row, change, snapshot_at(db, row.id, row.engineering_revision))
    if changed:
        raise Conflict(
            msg("engineering.theSelectedReadOrWritePremiseHasChangedPlease"), {"conflicts": changed}
        )
    reachable = validate_sources(db, ctx, row.id, change.snapshot)

    if change.snapshot.get("manifest_ref"):
        from app.modules.engineering.native_v2 import review_items

        issues = review_items(reachable)
        required = {item["key"] for item in issues}
        if required - set(data.acknowledged_reviews):
            raise Conflict(
                msg("engineering.thereAreSynchronizationChangesThatNeedReviewPleaseCheckAnd")
            )
    committed_snapshot = copy.deepcopy(change.snapshot)
    from app.modules.engineering import review

    previews = (
        review.latest_previews(db, ctx, change)
        if change.timeline_update or committed_snapshot.get("native_roots") else {}
    )
    review.pin_native_artifacts(committed_snapshot, previews)
    if change.timeline_update:
        review.adopt_timeline(db, ctx, change, committed_snapshot, previews)
    revision = row.engineering_revision + 1
    db.add(
        EngineeringCommit(
            work_id=row.id,
            revision=revision,
            parent_revision=row.engineering_revision,
            snapshot=committed_snapshot,
            created_by=ctx.user.id,
        )
    )
    row.engineering_revision = revision
    change.status, change.committed_revision = "accepted", revision
    change.decision_by = ctx.user.id
    audit.record(
        db,
        action="engineering.adopt",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_id=row.id,
        detail={"change_id": str(change.id), "revision": revision},
    )
    db.flush()
    wake.candidate_decided(db, row.id, change.id)
    return change_out(change)


def rebase(db, ctx, work_id, change_id, data):
    """Create a new reviewable candidate; never mutate the old one or auto-adopt."""
    require(ctx.role, "engineering.edit")
    row = work(db, ctx, work_id, lock=True)
    from app.modules.engineering import collaboration, review

    change = review.get_change(db, row.id, change_id)
    if change.fingerprint != data.fingerprint:
        raise Conflict(msg('engineering.reviewContentDoesNotMatch'))
    prior = db.scalar(
        select(EngineeringChange).where(
            EngineeringChange.work_id == row.id,
            EngineeringChange.created_by == ctx.user.id,
            EngineeringChange.request_key == data.request_key,
        )
    )
    if prior:
        if prior.rebased_from_id != change.id or prior.base_revision != data.expected_revision:
            raise Conflict(
                msg("engineering.theRequestIdentifierHasBeenUsedForDifferentModifications")
            )
        return change_out(prior)
    if change.status != "proposed":
        raise Conflict(msg('engineering.onlyCandidatesThatHaveNotBeenAdoptedAreAllowed'))
    if row.engineering_revision != data.expected_revision:
        raise Conflict(msg('engineering.theProjectHasBeenUpdatedAgainPleaseRecheckAnd'))
    current = snapshot_at(db, row.id, row.engineering_revision)
    commands = collaboration.replay_commands(db, row, change, current)
    changed = collaboration.conflicts(db, ctx, row, change, current)
    if changed:
        raise Conflict(
            msg("engineering.theCandidateDependenciesOrModificationsConflictWithEachOther"),
            {"conflicts": changed},
        )
    declared = [
        schemas.ReadPrecondition(kind=read["kind"], id=read["id"], revision=revision)
        for read in change.read_preconditions
        if "declared" in read["origins"]
        for revision in read["declared_revisions"]
    ]
    result = propose(
        db,
        ctx,
        row.id,
        schemas.Propose(
            request_key=data.request_key,
            base_revision=data.expected_revision,
            commands=commands,
            read_preconditions=declared,
            provenance=schemas.Provenance.model_validate(change.provenance),
        ),
    )
    rebased = db.get(EngineeringChange, result["id"])
    rebased.rebased_from_id = change.id
    audit.record(
        db,
        action="engineering.rebase",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_id=row.id,
        detail={
            "from_change_id": str(change.id),
            "change_id": str(rebased.id),
            "revision": row.engineering_revision,
        },
    )
    db.flush()
    return change_out(rebased)
