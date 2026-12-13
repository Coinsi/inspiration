"""Prepare shot references without mutating project state until save."""

from dataclasses import dataclass
from datetime import UTC, datetime

from app.core.errors import Conflict, NotFound
from app.core.localization import msg
from app.models.shot import Shot, ShotAssetRef
from app.modules.asset.story_sources import match_scene_use
from app.modules.shot import schemas
from app.modules.shot.inputs import checked_version


@dataclass
class ReferenceChanges:
    shot: Shot
    previous: dict
    desired: list[dict]
    board_patch: dict

    def save(self, db, *, update_root=True) -> list[ShotAssetRef]:
        remaining = self.previous.copy()
        saved = []
        changed = False
        for item in self.desired:
            key = item["asset_id"], item["role"]
            ref = remaining.pop(key, None)
            if ref is None:
                ref = ShotAssetRef(shot_id=self.shot.id, **item)
                db.add(ref)
                changed = True
            else:
                for field, value in item.items():
                    if value != getattr(ref, field):
                        setattr(ref, field, value)
                        changed = True
            saved.append(ref)
        for removed in remaining.values():
            db.delete(removed)
        if update_root and self.board_patch:
            self.shot.storyboard = {**(self.shot.storyboard or {}), **self.board_patch}
        if update_root and (changed or remaining):
            # A change of casting or pin changes the actual production input,
            # even when no visible text was edited.
            self.shot.updated_at = datetime.now(UTC)
        return saved


def prepare(project_id, shot, refs, previous, assets, versions, members):
    """Validate a complete editor selection against its own saved provenance."""
    requested = {(r.asset_id, r.role) for r in refs}
    if len(requested) != len(refs):
        raise Conflict(msg("shot.theSameAssetIsUsedInMultipleShots"))
    board = shot.storyboard or {}
    pending = list(board.get("unresolved_subjects") or [])
    desired = []
    for ordinal, r in enumerate(refs):
        asset = assets.get(r.asset_id)
        if not asset:
            raise NotFound(msg("shot.theReferencedAssetDoesNotExist"))
        prior = previous.get((r.asset_id, r.role))
        usage = dict(prior.usage or {}) if prior else {}
        if asset.deleted_at:
            if prior is None:
                raise NotFound(msg("shot.referenceAssetsHaveBeenMovedToTheRecycleBin"))
            if (
                r.resolves_subject or r.ref_mode != prior.ref_mode
                or r.pinned_version_id != prior.pinned_version_id
                or (r.usage is not None and r.usage != schemas.AssetUsage.model_validate(usage))
            ):
                raise Conflict(msg("shot.restoreTheAssetBeforeEditingThisReference"))
        else:
            if r.ref_mode == "pinned":
                checked_version(versions.get(r.pinned_version_id), project_id, asset.id)
            # Public fields may be edited. Internal scene provenance comes
            # exclusively from the prior reference or the active scene roster.
            if r.usage is not None:
                usage.update(r.usage.model_dump(exclude_unset=True))
            if r.resolves_subject:
                _resolve(pending, r.resolves_subject, asset, members, usage)
        desired.append({
            "asset_id": r.asset_id, "role": r.role, "ordinal": ordinal,
            "ref_mode": r.ref_mode,
            "pinned_version_id": r.pinned_version_id if r.ref_mode == "pinned" else None,
            "usage": usage,
        })
    suppressed = (
        set(board.get("suppressed_asset_ids", [])) | {str(aid) for aid, _ in previous}
    ) - {str(r.asset_id) for r in refs}
    patch = {}
    if pending != board.get("unresolved_subjects", []) or suppressed != set(
        board.get("suppressed_asset_ids", [])
    ):
        patch = {"unresolved_subjects": pending, "suppressed_asset_ids": sorted(suppressed)}
    return ReferenceChanges(shot, previous, desired, patch)


def _resolve(pending, name, asset, members, usage):
    subject = next(
        (x for x in pending if x.get("name") == name and x.get("type") == asset.type), None,
    )
    if subject is None:
        raise Conflict(msg("shot.theMainSubjectOfTheShotHasChangedPleaseRefresh"))
    pending.remove(subject)
    for key in ("look", "evidence", "aspects"):
        if subject.get(key) and not usage.get(key):
            usage[key] = subject[key]
    member = match_scene_use(members, asset.type, name, asset.id)
    if member and member.asset_id == asset.id and not usage.get("scene_element_id"):
        usage["scene_element_id"] = str(member.id)
    usage["subject_names"] = list(dict.fromkeys([*usage.get("subject_names", []), name]))
