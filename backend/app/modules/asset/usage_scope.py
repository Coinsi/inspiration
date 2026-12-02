"""Read cast membership and visual references in the same story scope as the library."""

from collections import defaultdict
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import and_, func, null, or_, select
from sqlalchemy.orm import Session

from app.kernel.graph import active_asset_shot_refs
from app.models.asset import Asset, AssetReferenceImage
from app.models.narrative import Chapter, Novel, Scene, SceneElement, Script
from app.models.shot import Shot, ShotAssetRef
from app.models.versioning import Version
from app.modules.asset.schemas import AssetScopeLook, AssetUsageScope
from app.modules.shot.inputs import selected_reference_hashes


@dataclass(frozen=True)
class StoryScope:
    project_id: UUID
    novel_id: UUID | None = None
    chapter_id: UUID | None = None
    script_id: UUID | None = None
    scene_id: UUID | None = None

    @property
    def filtered(self):
        return any((self.novel_id, self.chapter_id, self.script_id, self.scene_id))

    def scene_ids(self, *, current_only=False):
        query = (
            select(Scene.id)
            .join(Script, and_(Script.id == Scene.script_id, Script.project_id == self.project_id))
            .where(Scene.project_id == self.project_id, Scene.deleted_at.is_(None))
        )
        if current_only or (self.filtered and not self.scene_id):
            query = query.where(
                Script.deleted_at.is_(None),
                or_(Scene.script_anchor.is_(None), Scene.script_position.is_not(None)),
            )
        if self.scene_id:
            query = query.where(Scene.id == self.scene_id)
        if self.script_id:
            query = query.where(Scene.script_id == self.script_id)
        if self.chapter_id or self.novel_id:
            query = (
                query.join(
                    Chapter,
                    Chapter.id
                    == func.coalesce(Scene.adapted_from_chapter_id, Script.source_chapter_id),
                )
                .join(
                    Novel, and_(Novel.id == Chapter.novel_id, Novel.project_id == self.project_id)
                )
                .where(Novel.deleted_at.is_(None))
            )
            if self.chapter_id:
                query = query.where(Chapter.id == self.chapter_id)
            if self.novel_id:
                query = query.where(Novel.id == self.novel_id)
        return query.correlate(None)

    def links(self, asset_ids=None):
        members = select(
            SceneElement.asset_id, SceneElement.scene_id, null().label("shot_id")
        ).where(
            SceneElement.active.is_(True),
            SceneElement.asset_id.is_not(None),
            SceneElement.scene_id.in_(self.scene_ids(current_only=True)),
        )
        shots = active_asset_shot_refs(
            ShotAssetRef.asset_id, Shot.scene_id, ShotAssetRef.shot_id
        ).where(Shot.scene_id.in_(self.scene_ids()))
        if asset_ids is not None:
            members = members.where(SceneElement.asset_id.in_(asset_ids))
            shots = shots.where(ShotAssetRef.asset_id.in_(asset_ids))
        return members.union_all(shots).subquery()


def summarize(db: Session, scope: StoryScope, assets: list[Asset]) -> dict[UUID, AssetUsageScope]:
    result = {asset.id: AssetUsageScope() for asset in assets}
    if not result:
        return result
    links = scope.links(list(result))
    totals = select(
        links.c.asset_id,
        func.count(func.distinct(links.c.scene_id)),
        func.count(func.distinct(links.c.shot_id)),
    ).group_by(links.c.asset_id)
    for asset_id, scenes, shots in db.execute(totals):
        result[asset_id] = AssetUsageScope(scene_count=scenes, shot_count=shots)
    if scope.scene_id:
        for asset_id, groups in scene_look_groups(db, scope, assets).items():
            result[asset_id].looks = [look for look, _ in groups]
    return result


def scene_look_groups(
    db: Session,
    scope: StoryScope,
    assets: list[Asset],
) -> dict[UUID, list[tuple[AssetScopeLook, set[UUID]]]]:
    by_id = {asset.id: asset for asset in assets}
    # Roster definitions can exist before any shots. A floating shot opts into one
    # via scene_element_id; a direct legacy or pinned reference does not inherit it.
    members = {}
    uses = defaultdict(lambda: defaultdict(set))
    for member_id, asset_id, reference, direction, current in db.execute(
        select(
            SceneElement.id,
            SceneElement.asset_id,
            SceneElement.reference_hash,
            SceneElement.direction,
            SceneElement.scene_id.in_(scope.scene_ids(current_only=True)).label("current"),
        )
        .where(
            SceneElement.asset_id.in_(by_id),
            SceneElement.active.is_(True),
            SceneElement.scene_id.in_(scope.scene_ids()),
        )
        .order_by(SceneElement.name, SceneElement.id)
    ):
        direction = direction or None
        members[str(member_id)] = (asset_id, reference, direction)
        # A retained shot still resolves its linked member after a screenplay edit.
        # A removed scene no longer supplies independent roster appearances.
        if not current:
            continue
        asset = by_id[asset_id]
        look = (
            ("scene", None, reference, direction)
            if reference
            else ("shared", None, asset.representative_blob_hash, direction)
        )
        uses[asset_id][look] = set()

    live_images = defaultdict(list)
    for asset_id, image in db.execute(
        select(AssetReferenceImage.asset_id, AssetReferenceImage.blob_hash)
        .where(AssetReferenceImage.asset_id.in_(by_id))
        .order_by(AssetReferenceImage.ordinal, AssetReferenceImage.created_at)
    ):
        live_images[asset_id].append(image)

    refs = (
        active_asset_shot_refs(ShotAssetRef, Version.version_no, Version.content)
        .outerjoin(
            Version,
            and_(
                Version.id == ShotAssetRef.pinned_version_id,
                Version.entity_id == Asset.id,
                Version.project_id == scope.project_id,
                Version.entity_type == "asset",
            ),
        )
        .where(Shot.scene_id == scope.scene_id, Asset.id.in_(by_id))
        .order_by(Shot.ordinal, ShotAssetRef.ordinal)
    )
    for ref, version_no, snapshot in db.execute(refs):
        asset = by_id[ref.asset_id]
        usage = ref.usage or {}
        named = usage.get("look") or None
        reference = None
        direction = None
        if ref.ref_mode == "pinned":
            kind = "pinned"
            label = (
                " · ".join(filter(None, (f"v{version_no}" if version_no else None, named))) or None
            )
            data = snapshot or {}
        else:
            member = members.get(usage.get("scene_element_id"))
            if member and member[0] == asset.id:
                reference, direction = member[1:]
            kind = "scene" if reference else "named" if named else "shared"
            label = named
            data = {
                "metadata": asset.meta,
                "reference_hashes": [asset.representative_blob_hash, *live_images[asset.id]],
            }
        hashes = selected_reference_hashes(data, named, reference)
        image = next((h for h in hashes if h), None)
        uses[asset.id][kind, label, image, direction].add(ref.shot_id)

    return {
        asset_id: [
            (
                AssetScopeLook(
                    kind=kind,
                    name=name,
                    reference_hash=image,
                    direction=direction,
                    shot_count=len(shots),
                ),
                shots,
            )
            for (kind, name, image, direction), shots in looks.items()
        ]
        for asset_id, looks in uses.items()
    }
