"""Conservative candidate prerequisites and replay checks.

Read/write scopes are server derived and may only be widened by callers. They are
not an authorization mechanism. Timed, restoration and migration operations are
kept reviewable but deliberately excluded from automatic replay.
"""

import copy
import uuid

from sqlalchemy import select, tuple_

from app.core.errors import Conflict, NotFound
from app.core.localization import msg
from app.models.timeline import Timeline, TimelineRevision
from app.modules.engineering import documents, schemas
from app.modules.timeline import editing


def nodes(db, work_id, snapshot):
    return (
        documents.closure(db, work_id, snapshot["manifest_ref"])
        if snapshot.get("manifest_ref")
        else []
    )


def _document_versions(db, work_id, snapshot):
    versions = {}
    for node in nodes(db, work_id, snapshot):
        versions.setdefault(node["id"], []).append({
            "revision": node["revision"], "content_hash": node["content_hash"],
        })
    for entries in versions.values():
        entries.sort(key=lambda item: item["revision"])
    return versions


def _usages(snapshot):
    return {item["usage_id"]: copy.deepcopy(item) for item in snapshot["resources"]}


def _timeline_revisions(db, ctx, identities):
    if not identities:
        return {}
    from app.models.identity import Project

    # Same lock order and visibility as editing.lock, without loading timeline JSON.
    db.scalar(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
    locked = dict(db.execute(
        select(Timeline.id, Timeline.revision)
        .where(
            Timeline.id.in_(identities), Timeline.project_id == ctx.project.id,
            Timeline.deleted_at.is_(None),
        )
        .order_by(Timeline.id)
        .with_for_update()
    ).all())
    if set(locked) != identities:
        raise NotFound(msg("timeline.theTimelineDoesNotExist"))
    return locked


def _check_baselines(db, ctx, declared):
    """Declared read checks need existence only, never editable timeline contents."""
    locked = _timeline_revisions(db, ctx, {ident for ident, _ in declared})
    historical = {(ident, rev) for ident, rev in declared if rev != locked[ident]}
    if historical:
        revisions = db.execute(
            select(TimelineRevision.timeline_id, TimelineRevision.revision).where(
                tuple_(TimelineRevision.timeline_id, TimelineRevision.revision).in_(historical)
            )
        ).all()
        if len(revisions) != len(historical):
            raise Conflict(msg("engineering.unableToFindAFixedTimelineBaselinePleaseKeep"))


def timeline_baseline(db, ctx, timeline_id, revision):
    current = editing.lock(db, ctx.project.id, timeline_id)
    if revision == current.revision:
        return editing.document(db, ctx.project.id, timeline_id)
    old = db.scalar(
        select(TimelineRevision).where(
            TimelineRevision.timeline_id == timeline_id,
            TimelineRevision.revision == revision,
        )
    )
    if not old:
        raise Conflict(msg('engineering.unableToFindAFixedTimelineBaselinePleaseKeep'))
    return copy.deepcopy(old.snapshot)


def capture_contract(db, ctx, work_id, base, data, timeline_updates):
    versions = _document_versions(db, work_id, base)
    usages = _usages(base)
    reads, writes = {}, {}
    dependencies, timelines = {}, set()

    def add(kind, identity, value, origin):
        key = (kind, str(identity))
        if key in reads:
            if reads[key]["value"] != value:
                raise Conflict(
                    msg("engineering.theReadingConditionsForTheSameObjectAreInconsistent")
                )
            reads[key]["origins"] = sorted(set([*reads[key]["origins"], origin]))
        else:
            reads[key] = {"kind": kind, "id": str(identity), "value": value, "origins": [origin]}

    def dependency(reference, origin):
        dependencies.setdefault(origin, []).append(reference)

    def write(kind, identity, value):
        writes[(kind, str(identity))] = {
            "kind": kind,
            "id": str(identity),
            "value": copy.deepcopy(value),
        }

    for command in data.commands:
        if isinstance(command, (schemas.Add, schemas.Remove)):
            value = usages.get(str(command.usage_id))
            add("resource_usage", command.usage_id, value, "command")
            write("resource_usage", command.usage_id, value)
        elif isinstance(command, schemas.PutNativeDocument):
            prior = base.get("native_roots", {}).get(str(command.document_id))
            write("native_root", command.document_id, prior)
            if prior:
                dependency(prior, "edited_document")
            for link in command.inputs.values():
                target = link.get("target") if isinstance(link, dict) else None
                if isinstance(target, dict) and "id" in target:
                    dependency(target, "input_dependency")
        else:
            # These commands can involve restores, path copies or shared time domains.
            add("work", work_id, data.base_revision, "conservative_command")
            write("work", work_id, data.base_revision)
    for update in timeline_updates:
        tid, revision = uuid.UUID(update["timeline_id"]), update["expected_revision"]
        add("timeline", tid, revision, "timeline_edit")
        write("timeline", tid, revision)
    for declared in data.read_preconditions:
        identity = str(declared.id)
        if declared.kind == "work":
            if declared.id != work_id or declared.revision not in (None, data.base_revision):
                raise Conflict(msg('engineering.theBaselineOfTheWorksReadFromIsInconsistent'))
            value = data.base_revision
        elif declared.kind == "document":
            value = versions.get(identity, [])
            if declared.revision is not None:
                dependency({"id": identity, "revision": declared.revision}, "declared_dependency")
            elif not value:
                raise NotFound(msg('engineering.theDocumentBeingReadIsNotWithinTheFixed'))
            else:
                for ref in value:
                    dependency({"id": identity, "revision": ref["revision"]}, "declared_dependency")
        elif declared.kind == "timeline":
            if declared.revision is None:
                raise Conflict(msg('engineering.theTimelineReadingMustSpecifyAFixedRevision'))
            timelines.add((declared.id, declared.revision))
            value = declared.revision
        else:
            if declared.revision is not None:
                raise Conflict(msg('engineering.theUseOfMaterialsRequiresTheUseOfTheProject'))
            value = usages.get(identity)
            if value is None:
                raise NotFound(msg('engineering.theMaterialReadIsNotPartOfTheProject'))
        add(declared.kind, declared.id, value, "declared")
        revisions = reads[(declared.kind, identity)].setdefault("declared_revisions", [])
        if declared.revision not in revisions:
            revisions.append(declared.revision)
    _check_baselines(db, ctx, timelines)
    # The same layer may feed dozens of outputs. One traversal per origin keeps
    # all reference versions and attribution while coalescing shared dependencies.
    for origin, references in dependencies.items():
        for node in documents.dependencies(db, work_id, references):
            identity = node["id"]
            add("document", identity, versions.get(identity, []), origin)
            fixed = {"revision": node["revision"], "content_hash": node["content_hash"]}
            kept = reads[("document", identity)].setdefault("fixed_references", [])
            if fixed not in kept:
                kept.append(fixed)
    for read in reads.values():
        if "fixed_references" in read:
            read["fixed_references"].sort(key=lambda item: item["revision"])
    return sorted(reads.values(), key=lambda x: (x["kind"], x["id"])), sorted(
        writes.values(), key=lambda x: (x["kind"], x["id"])
    )


def conflicts(db, ctx, work, change, current):
    versions = _document_versions(db, work.id, current)
    usages = _usages(current)
    timelines = _timeline_revisions(
        db, ctx,
        {uuid.UUID(r["id"]) for r in change.read_preconditions if r["kind"] == "timeline"},
    )
    result = []
    for read in change.read_preconditions:
        kind, identity = read["kind"], read["id"]
        if kind == "work":
            value = work.engineering_revision
        elif kind == "document":
            value = versions.get(identity, [])
        elif kind == "resource_usage":
            value = usages.get(identity)
        else:
            value = timelines[uuid.UUID(identity)]
        if value != read["value"]:
            result.append(
                {
                    "kind": kind,
                    "id": identity,
                    "reason": "read_changed",
                    "expected": read["value"],
                    "actual": value,
                }
            )
    for scope in change.write_scopes:
        if scope["kind"] == "native_root":
            value = current.get("native_roots", {}).get(scope["id"])
            if value != scope["value"]:
                result.append(
                    {
                        "kind": "document",
                        "id": scope["id"],
                        "reason": "write_changed",
                        "expected": scope["value"],
                        "actual": value,
                    }
                )
    return result


def replay_commands(db, work, change, current):
    if not change.canonical_commands or not change.write_scopes:
        raise Conflict(msg('engineering.theOldCandidateDoesNotHaveACompleteOperation'))
    data = schemas.Propose.model_validate(
        {
            "request_key": str(uuid.uuid4()),
            "base_revision": work.engineering_revision,
            "commands": change.canonical_commands,
        }
    )
    allowed = (schemas.Add, schemas.Remove, schemas.PutNativeDocument)
    if any(not isinstance(command, allowed) for command in data.commands):
        raise Conflict(
            msg('engineering.thisOperationInvolvesAdjustmentsToTheTimelineRestorationOr'),
            {"reason": "replay_unsupported"},
        )
    if any(isinstance(command, schemas.PutNativeDocument) for command in data.commands):
        graph = [*nodes(db, work.id, current), *nodes(db, work.id, change.snapshot)]
        if any(
            node["kind"] == "sync.document" or node["payload"].get("sync") for node in graph
        ) or any(
            isinstance(command, schemas.PutNativeDocument)
            and command.kind in {"audio.document", "composition.document", "sync.document"}
            for command in data.commands
        ):
            raise Conflict(
                msg('engineering.thereAreTemporalOrSynchronizationDependenciesWhichRequireRechecking'),
                {"reason": "temporal_review_required"},
            )
        if any(
            isinstance(command, schemas.PutNativeDocument) and not command.publish_output
            for command in data.commands
        ):
            raise Conflict(
                msg("engineering.theDerivedHiddenDocumentsMustBeProcessedByA"),
                {"reason": "replay_unsupported"},
            )
    return data.commands
