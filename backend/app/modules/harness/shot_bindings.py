"""Batch validation of casting edits. A model cannot replace the entire roster."""

import uuid
from collections import defaultdict
from itertools import chain
from typing import Literal

from pydantic import Field
from sqlalchemy import select

from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.models.asset import Asset
from app.models.narrative import SceneElement
from app.models.shot import ShotAssetRef
from app.modules.harness import file_pins
from app.modules.harness.authoring import Model
from app.modules.shot import inputs, reference_changes, schemas


class Binding(Model):
    action: Literal["link", "pin", "unpin", "remove"]
    asset_id: uuid.UUID
    version_id: uuid.UUID | None = None
    resolves_subject: str | None = Field(default=None, min_length=1, max_length=255)


def _limited(db, query, limit, lock):
    if lock:
        query = query.with_for_update(read=True)
    rows = db.execute(query.limit(limit + 1)).all()
    if len(rows) > limit:
        raise CapabilityUnsupported(msg("tools.theToolParametersAreTooLarge"))
    return rows


def _rosters(db, scenes, lock):
    members = defaultdict(list)
    if scenes:
        query = select(
            SceneElement.id, SceneElement.scene_id, SceneElement.kind, SceneElement.name,
            SceneElement.name_key, SceneElement.asset_id,
        ).where(
            SceneElement.scene_id.in_(scenes), SceneElement.active.is_(True),
        ).order_by(SceneElement.id)
        for row in _limited(db, query, 1024, lock):
            members[row.scene_id].append(row)
    return members


def _requested(changes, assets, existing):
    # Unmentioned references stay in place with the original usage and order.
    desired = {
        key: schemas.AssetRefIn(
            asset_id=r.asset_id, role=r.role, ref_mode=r.ref_mode,
            pinned_version_id=r.pinned_version_id,
        )
        for key, r in existing.items()
    }
    seen = set()
    for change in changes:
        asset = assets.get(change.asset_id)
        if asset is None:
            raise NotFound(msg("shot.theReferencedAssetDoesNotExist"))
        key = asset.id, asset.type
        if key in seen:
            raise Conflict(msg("shot.theSameAssetIsUsedInMultipleShots"))
        seen.add(key)
        prior = existing.get(key)
        if change.action != "link" and prior is None:
            raise Conflict(msg("projectTools.changed"))
        if (
            change.action != "link" and change.resolves_subject
            or change.action == "pin" and change.version_id is None
            or change.action in {"unpin", "remove"} and change.version_id
        ):
            raise CapabilityUnsupported(msg("shotChanges.binding"))
        if change.action == "remove":
            del desired[key]
            continue
        if asset.deleted_at:
            raise Conflict(msg("shot.restoreTheAssetBeforeEditingThisReference"))
        if prior and change.action == "link":
            if not change.resolves_subject or change.version_id:
                raise Conflict(msg("shotChanges.alreadyLinked"))
            desired[key].resolves_subject = change.resolves_subject
            continue
        desired[key] = schemas.AssetRefIn(
            asset_id=asset.id, role=asset.type, resolves_subject=change.resolves_subject,
            ref_mode="pinned" if change.version_id else "floating",
            pinned_version_id=change.version_id,
        )
    return list(desired.values())


def _mode(mode, ident, versions):
    version = versions.get(ident)
    return {
        "mode": mode, "version_id": ident,
        "version_no": version.version_no if version else None,
    }


def _diff(changes, result, assets, versions):
    after = {(r["asset_id"], r["role"]): r for r in result.desired}
    diff = []
    for op in changes:
        asset = assets[op.asset_id]
        key = asset.id, asset.type
        prior, current = result.previous.get(key), after.get(key)
        before = _mode(prior.ref_mode, prior.pinned_version_id, versions) if prior else None
        updated = (
            _mode(current["ref_mode"], current["pinned_version_id"], versions) if current else None
        )
        if before == updated and not op.resolves_subject:
            raise CapabilityUnsupported(msg("tools.theProposalHasNotChangedAnything"))
        diff.append({
            "action": op.action, "id": asset.id, "role": asset.type, "name": asset.name,
            "before": before, "after": updated, "subject": op.resolves_subject,
        })
    return diff


def prepare(db, ctx, context, rows, edits, *, lock):
    operations = {key: item.references for key, item in edits.items() if item.references}
    if not operations:
        return {}
    if sum(map(len, operations.values())) > 96:
        raise CapabilityUnsupported(msg("tools.theToolParametersAreTooLarge"))
    project_id = ctx.project.id
    references = defaultdict(dict)
    query = select(ShotAssetRef).where(ShotAssetRef.shot_id.in_(operations)).order_by(
        ShotAssetRef.shot_id, ShotAssetRef.ordinal, ShotAssetRef.id,
    ).execution_options(populate_existing=True)
    ids = {op.asset_id for changes in operations.values() for op in changes}
    for (r,) in _limited(db, query, 480, lock):
        references[r.shot_id][r.asset_id, r.role] = r
        ids.add(r.asset_id)
    query = select(
        Asset.id, Asset.name, Asset.type, Asset.deleted_at, Asset.updated_at,
        Asset.current_version_id,
    ).where(Asset.id.in_(ids), Asset.project_id == project_id).order_by(Asset.id)
    assets = {a.id: a for a in _limited(db, query, 576, lock)}
    if set(assets) != ids:
        raise NotFound(msg("shot.theReferencedAssetDoesNotExist"))
    for asset in assets.values():
        file_pins.require_current(context, "asset", asset)
    requested = {
        key: _requested(changes, assets, references[key]) for key, changes in operations.items()
    }
    versions = inputs.pinned_versions(
        db, project_id,
        chain(
            (r for refs in requested.values() for r in refs),
            (r for refs in references.values() for r in refs.values()),
        ),
        include_content=False, lock=lock,
    )
    scenes = {
        rows[key][0].scene_id for key, changes in operations.items()
        if any(op.resolves_subject for op in changes)
    }
    members = _rosters(db, scenes, lock)
    prepared = {}
    for key, changes in operations.items():
        shot, _ = rows[key]
        result = reference_changes.prepare(
            project_id, shot, requested[key], references[key],
            assets, versions, members[shot.scene_id],
        )
        proof = (
            [(r.id, r.asset_id, r.role, r.ref_mode, r.pinned_version_id, r.ordinal, r.usage)
             for r in references[key].values()],
            [tuple(assets[op.asset_id]) for op in changes],
            result.desired, result.board_patch,
        )
        prepared[key] = result, _diff(changes, result, assets, versions), proof
    return prepared
