"""Resolve the exact version and visible details consumed by a shot."""

from sqlalchemy import and_, select
from sqlalchemy.orm import load_only

from app.adapters.contracts import ConsistencyContext, consistency_registry
from app.core.errors import Conflict, NotFound
from app.core.localization import msg
from app.models.asset import Asset, AssetReferenceImage
from app.models.consistency import VisualIdentity
from app.models.prompt import PromptFragment
from app.models.shot import ShotAssetRef
from app.models.versioning import Version

ASPECTS = {
    "face": "面部",
    "wardrobe": "衣着",
    "layout": "空间布局",
    "light": "光线",
    "appearance": "外观",
}


def dependencies(inputs, references, composed):
    result = []
    used = {ref.blob_hash for ref in references}
    for item in inputs:
        hashes = [h for h in item["hashes"] if h in used]
        if composed or hashes:
            result.append(
                {
                    **{k: v for k, v in item.items() if k not in {"hashes", "parts"}},
                    "prompt_parts": item["parts"] if composed else [],
                    "reference_hashes": hashes,
                }
            )
    return result


def appearances(db, assets):
    by_id = {asset.id: asset for asset in assets}
    if not by_id:
        return {}

    parts = {}
    identities = db.execute(
        select(VisualIdentity, PromptFragment.project_id, PromptFragment.text)
        .outerjoin(
            PromptFragment,
            and_(
                PromptFragment.id == VisualIdentity.prompt_fragment_id,
                PromptFragment.deleted_at.is_(None),
            ),
        )
        .where(VisualIdentity.asset_id.in_(by_id))
    )
    for identity, project_id, text in identities:
        asset = by_id[identity.asset_id]
        context = ConsistencyContext(
            asset_name=asset.name,
            prompt_fragment_text=text if project_id == asset.project_id else None,
            lora_ref=identity.lora_ref,
            reference_set=identity.reference_set,
        )
        parts[asset.id] = consistency_registry.create(identity.strategy).prompt_parts(context)

    hashes = {aid: [asset.representative_blob_hash] for aid, asset in by_id.items()}
    for aid, blob_hash in db.execute(
        select(AssetReferenceImage.asset_id, AssetReferenceImage.blob_hash)
        .where(AssetReferenceImage.asset_id.in_(by_id))
        .order_by(
            AssetReferenceImage.asset_id, AssetReferenceImage.ordinal,
            AssetReferenceImage.created_at, AssetReferenceImage.id,
        )
    ):
        hashes[aid].append(blob_hash)
    return {
        aid: {
            "visual_parts": parts.get(aid, []),
            "reference_hashes": list(dict.fromkeys(h for h in values if h)),
        }
        for aid, values in hashes.items()
    }


def appearance(db, asset):
    return appearances(db, [asset])[asset.id]


def pinned_versions(db, project_id, refs, *, include_content=True, lock=False):
    ids = {r.pinned_version_id for r in refs if r.ref_mode == "pinned" and r.pinned_version_id}
    if not ids:
        return {}
    stmt = select(Version).where(
        Version.project_id == project_id, Version.entity_type == "asset", Version.id.in_(ids)
    )
    if not include_content:
        stmt = stmt.options(load_only(
            Version.project_id, Version.entity_id, Version.entity_type, Version.version_no,
        ))
    if lock:
        stmt = stmt.order_by(Version.id).with_for_update(read=True)
    return {version.id: version for version in db.scalars(stmt)}


def pinned(db, project_id, asset_id, version_id):
    version = db.get(Version, version_id) if version_id else None
    return checked_version(version, project_id, asset_id)


def checked_version(version, project_id, asset_id):
    if (
        not version
        or version.entity_id != asset_id
        or version.entity_type != "asset"
        or version.project_id != project_id
    ):
        raise Conflict(msg('shot.theSelectedVersionDoesNotBelongToThisAsset'))
    return version


def visual_traits(meta, look):
    base = meta.get("visual_traits")
    looks = meta.get("looks")
    named = looks.get(look) if isinstance(looks, dict) else None
    return {
        **(base if isinstance(base, dict) else {}),
        **(named if isinstance(named, dict) else {}),
    }


def look_image(meta, look):
    images = meta.get("look_images")
    return images.get(look) if isinstance(images, dict) else None


def selected_reference_hashes(data, look, scene_reference=None):
    if scene_reference:
        return [scene_reference]
    hashes = data.get("reference_hashes")
    if hashes is None:
        cover = data.get("representative_blob_hash")
        hashes = [cover] if cover else []
    if not look:
        return hashes
    chosen = look_image(data.get("metadata") or {}, look)
    return [chosen] if chosen and chosen in hashes else []


def resolved(db, shot, *, preview=False):
    return resolved_many(db, shot.project_id, [shot], preview=preview)[shot.id]


def resolved_many(db, project_id, shots, *, preview=False, revisions=None):
    """The board and the assistant use the same version/look rules in one batch."""
    from app.models.narrative import SceneElement

    shots = {s.id: s for s in shots if s.project_id == project_id}
    groups = {ident: [] for ident in shots}
    if not shots:
        return groups
    rows = db.execute(
        select(ShotAssetRef, Asset)
        .join(Asset, Asset.id == ShotAssetRef.asset_id)
        .where(ShotAssetRef.shot_id.in_(shots.keys()), Asset.project_id == project_id)
        .order_by(ShotAssetRef.shot_id, ShotAssetRef.ordinal, ShotAssetRef.id)
        .execution_options(populate_existing=revisions is not None)
    ).all()
    if revisions is not None:
        revisions.update((str(asset.id), asset.updated_at) for _, asset in rows)
    if not rows:
        return groups
    floating = [asset for ref, asset in rows if ref.ref_mode != "pinned" and not asset.deleted_at]
    visuals = appearances(db, floating)
    versions = pinned_versions(db, project_id, (ref for ref, _ in rows))
    scenes = {}
    for ref, asset in rows:
        groups[ref.shot_id].append((ref, asset))
        if ref.ref_mode != "pinned" and (ref.usage or {}).get("scene_element_id"):
            scenes.setdefault(shots[ref.shot_id].scene_id, {})
    if scenes:
        for element in db.scalars(
            select(SceneElement).where(
                SceneElement.scene_id.in_(scenes.keys()), SceneElement.active.is_(True)
            ).execution_options(populate_existing=revisions is not None)
        ):
            scenes[element.scene_id][str(element.id)] = element
    return {
        ident: _resolve(
            shot, groups[ident], visuals, versions, scenes.get(shot.scene_id, {}), preview
        )
        for ident, shot in shots.items()
    }


def _resolve(shot, rows, visuals, versions, elements, preview):
    result = []
    for ref, asset in rows:
        if preview and asset.deleted_at and ref.ref_mode != "pinned":
            result.append({"asset_id": str(asset.id), "name": asset.name, "role": ref.role,
                           "ref_mode": ref.ref_mode, "unavailable": True})
            continue
        if ref.ref_mode == "pinned":
            version = checked_version(
                versions.get(ref.pinned_version_id), shot.project_id, asset.id
            )
            data = version.content
            version_id = version.id
        else:
            if asset.deleted_at:
                raise NotFound(msg('shot.theAssetReferencedInTheShotNameHasBeen', name=asset.name))
            data = {
                "name": asset.name,
                "summary": asset.summary,
                "metadata": asset.meta,
                **visuals[asset.id],
            }
            version_id = asset.current_version_id
        usage = ref.usage or {}
        local = elements.get(usage.get("scene_element_id")) if ref.ref_mode != "pinned" else None
        if local and local.asset_id != asset.id:
            local = None
        aspects = usage.get("aspects") or list(ASPECTS)
        meta = data.get("metadata") or {}
        look = usage.get("look", "")
        traits = visual_traits(meta, look)
        hashes = selected_reference_hashes(data, look, local.reference_hash if local else None)
        # A broad description may belong to another period or include off-camera details.
        use_description = not look and not (usage.get("aspects") and traits)
        parts = [data["name"]]
        designations = [n for n in usage.get("subject_names", []) if n != data["name"]]
        if designations:
            parts.append("本镜称呼：" + "、".join(designations))
        if use_description:
            parts.extend([data.get("summary"), *data.get("visual_parts", [])])
        if look:
            parts.append(f"造型：{look}")
        if local:
            parts.append(local.direction or local.prompt)
        parts.extend(
            f"{ASPECTS[a]}：{traits[a]}" for a in aspects if a in ASPECTS and traits.get(a)
        )
        result.append(
            {
                "asset_id": str(asset.id),
                "name": data["name"],
                "role": ref.role,
                "version_id": str(version_id) if version_id else None,
                "ref_mode": ref.ref_mode,
                "look": look,
                "aspects": usage.get("aspects") or [],
                "evidence": usage.get("evidence", ""),
                **({"scene_element_id": str(local.id)} if local else {}),
                "uses_description": use_description,
                "parts": list(dict.fromkeys(p for p in parts if p)),
                "hashes": hashes,
                **({
                    "reference_hash": next((h for h in hashes if h), None),
                    "asset_cover": asset.representative_blob_hash if local else None,
                    "scene_direction": (local.direction or local.prompt) if local else "",
                    "scene_reference": bool(local and local.reference_hash),
                } if preview else {}),
            }
        )
    return result
