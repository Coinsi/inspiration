"""Read a screenplay as a board without creating folders or changing any production data."""

from collections import defaultdict
from uuid import UUID

from sqlalchemy import and_, or_, select
from sqlalchemy.orm import Session

from app.core.errors import NotFound
from app.core.localization import msg
from app.models.asset import Asset, AssetReferenceImage
from app.models.generation import Generation
from app.models.library import LibraryMedia, MediaUsage, MediaVersion
from app.models.narrative import Scene, SceneElement, Script
from app.models.shot import Shot, ShotAssetRef
from app.models.storage import Blob
from app.models.versioning import Version
from app.modules.shot.inputs import selected_reference_hashes


def visible_scene(project_id):
    """Match the board's membership, excluding removed scenes and preambles."""
    return and_(
        Scene.project_id == project_id, Scene.deleted_at.is_(None),
        or_(
            Scene.script_anchor.is_(None),
            and_(Scene.script_position.is_not(None), Scene.script_anchor != "preamble"),
        ),
    )


def overview(db: Session, project_id: UUID, script_id: UUID):
    script = db.scalar(
        select(Script.id).where(
            Script.id == script_id,
            Script.project_id == project_id,
            Script.deleted_at.is_(None),
        )
    )
    if not script:
        raise NotFound(msg('shot.theScriptDoesNotExist'))

    scenes = {
        row.id: {"id": row.id, "title": row.title, "shots": [], "items": {}}
        for row in db.execute(
            select(Scene.id, Scene.title)
            .where(
                visible_scene(project_id),
                Scene.script_id == script_id,
            )
            .order_by(Scene.script_position.nulls_last(), Scene.ordinal, Scene.id)
        )
    }
    if not scenes:
        return []

    def add(scene_id, key, name, kind, image=None, *, shot=None, **details):
        item = scenes[scene_id]["items"].setdefault(
            key,
            {
                "key": key,
                "name": name,
                "kind": kind,
                "image": image,
                "shot_ids": [],
                **details,
            },
        )
        if shot and shot not in item["shot_ids"]:
            item["shot_ids"].append(shot)
        return item

    shots = {}
    for row in db.execute(
        select(
            Shot.id,
            Shot.scene_id,
            Shot.title,
            Shot.ordinal,
            Shot.description,
            Shot.storyboard["duration_sec"].astext.label("seconds"),
            Shot.selected_generation_id,
            Shot.storyboard["unresolved_subjects"].label("subjects"),
        )
        .where(Shot.project_id == project_id, Shot.scene_id.in_(scenes), Shot.deleted_at.is_(None))
        .order_by(Shot.ordinal, Shot.created_at, Shot.id)
    ):
        shots[row.id] = row
        scenes[row.scene_id]["shots"].append(
            {
                "id": row.id,
                "title": row.title,
                "ordinal": row.ordinal,
                "description": row.description,
                "seconds": row.seconds,
                "selected_key": f"output:{row.selected_generation_id}"
                if row.selected_generation_id
                else None,
            }
        )

    members = {}
    for member, asset in db.execute(
        select(SceneElement, Asset)
        .outerjoin(
            Asset,
            and_(
                Asset.id == SceneElement.asset_id,
                Asset.project_id == project_id,
                Asset.deleted_at.is_(None),
            ),
        )
        .where(SceneElement.scene_id.in_(scenes), SceneElement.active.is_(True))
        .order_by(SceneElement.kind, SceneElement.name, SceneElement.id)
    ):
        members[str(member.id)] = member
        key = f"asset:{asset.id}" if asset else f"element:{member.id}"
        add(
            member.scene_id,
            key,
            asset.name if asset else member.name,
            member.kind,
            member.reference_hash or (asset.representative_blob_hash if asset else None),
        )

    from app.modules.asset.story_sources import spelling_key

    for shot in shots.values():
        for detail in shot.subjects or []:
            if not isinstance(detail, dict) or not detail.get("render_as_text") or not detail.get("name"):
                continue
            member = members.get(detail.get("scene_element_id"))
            if member and member.scene_id == shot.scene_id:
                key = f"element:{member.id}"
                if member.asset_id and f"asset:{member.asset_id}" in scenes[shot.scene_id]["items"]:
                    key = f"asset:{member.asset_id}"
                add(shot.scene_id, key, member.name, member.kind, shot=shot.id)
            else:
                kind, name = detail["type"], detail["name"]
                key = f"detail:{shot.scene_id}:{kind}:{spelling_key(name)}"
                add(shot.scene_id, key, name, kind, shot=shot.id)

    if shots:
        refs = db.execute(
            select(ShotAssetRef, Asset, Version.content, Version.version_no)
            .join(Asset, Asset.id == ShotAssetRef.asset_id)
            .outerjoin(
                Version,
                and_(
                    Version.id == ShotAssetRef.pinned_version_id,
                    Version.entity_id == Asset.id,
                    Version.entity_type == "asset",
                    Version.project_id == project_id,
                ),
            )
            .where(ShotAssetRef.shot_id.in_(shots), Asset.project_id == project_id)
            .order_by(ShotAssetRef.ordinal, ShotAssetRef.id)
        ).all()
        images = defaultdict(list)
        for asset_id, digest in db.execute(
            select(AssetReferenceImage.asset_id, AssetReferenceImage.blob_hash)
            .where(AssetReferenceImage.asset_id.in_({asset.id for _, asset, _, _ in refs}))
            .order_by(AssetReferenceImage.ordinal, AssetReferenceImage.created_at)
        ):
            images[asset_id].append(digest)
        for ref, asset, snapshot, version_no in refs:
            scene_id = shots[ref.shot_id].scene_id
            usage = ref.usage or {}
            look = usage.get("look") or ""
            member = members.get(usage.get("scene_element_id"))
            local_hash = (
                member.reference_hash
                if member and member.scene_id == scene_id and member.asset_id == asset.id
                else None
            )
            pinned = ref.ref_mode == "pinned"
            if pinned:
                local_hash = None
            data = (
                (snapshot or {})
                if pinned
                else {
                    "metadata": asset.meta,
                    "reference_hashes": [asset.representative_blob_hash, *images[asset.id]],
                }
            )
            hashes = selected_reference_hashes(data, look, local_hash)
            image = next((h for h in hashes if h), None)
            # Folder membership follows the asset identity. A director's note belongs to
            # this shot and must not turn into a new asset, even when its wording differs.
            cover = image or (None if pinned else asset.representative_blob_hash)
            item = add(
                scene_id, f"asset:{asset.id}", asset.name, asset.type, cover, shot=ref.shot_id
            )
            if not item["image"]:
                item["image"] = cover
            item.setdefault("uses", []).append(
                {
                    "shot_id": ref.shot_id,
                    "look": look,
                    "image": image,
                    "version": version_no if pinned else None,
                    "version_id": ref.pinned_version_id if pinned else None,
                }
            )

        for shot_id, name, version in db.execute(
            select(MediaUsage.shot_id, LibraryMedia.name, MediaVersion)
            .join(MediaVersion, MediaVersion.id == MediaUsage.version_id)
            .join(LibraryMedia, LibraryMedia.id == MediaVersion.media_id)
            .where(
                MediaUsage.shot_id.in_(shots),
                LibraryMedia.project_id == project_id,
                LibraryMedia.deleted_at.is_(None),
            )
            .order_by(LibraryMedia.name, MediaVersion.ordinal)
        ):
            image = version.original_hash if version.media_type == "image" else version.poster_hash
            add(
                shots[shot_id].scene_id,
                f"media:{version.id}",
                name,
                version.media_type,
                image,
                shot=shot_id,
                duration_ms=version.duration_ms,
                blob=version.original_hash,
            )

        for row in db.execute(
            select(
                Generation.id,
                Generation.target_id,
                Generation.output_type,
                Generation.output_blob_hash,
                Generation.thumbnail_hash,
                Blob.duration_ms,
                Blob.width,
                Blob.height,
            )
            .outerjoin(Blob, Blob.hash == Generation.output_blob_hash)
            .where(
                Generation.target_type == "shot",
                Generation.target_id.in_(shots),
                Generation.project_id == project_id,
                Generation.output_blob_hash.is_not(None),
                Generation.output_type.in_(("image", "video")),
            )
            .order_by(Generation.created_at.desc(), Generation.id)
        ):
            shot = shots[row.target_id]
            image = row.thumbnail_hash or row.output_blob_hash
            add(
                shot.scene_id,
                f"output:{row.id}",
                shot.title or str(shot.ordinal),
                row.output_type,
                image,
                shot=shot.id,
                blob=row.output_blob_hash,
                duration_ms=row.duration_ms,
                width=row.width,
                height=row.height,
                output=True,
                selected=row.id == shot.selected_generation_id,
            )

    return [{**scene, "items": list(scene["items"].values())} for scene in scenes.values()]
