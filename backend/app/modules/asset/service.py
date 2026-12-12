"""asset 业务逻辑:CRUD + 版本 + 参考图 + 回收站 + 影响分析。"""
import uuid

from sqlalchemy import cast, func, select
from sqlalchemy import update as sql_update
from sqlalchemy.dialects.postgresql import ARRAY, UUID
from sqlalchemy.orm import Session

from app.core import audit
from app.core.deps import ProjectContext
from app.core.errors import Conflict, Locked, NotFound
from app.core.localization import msg
from app.kernel.graph import GraphService, active_asset_shot_refs
from app.kernel.versioning import VersioningService
from app.models.asset import Asset, AssetReferenceImage
from app.models.consistency import VisualIdentity
from app.models.enums import AssetType, RefMode, VersionStatus
from app.models.generation import Generation, GenerationJob
from app.models.material import GeneratedMaterialState
from app.models.versioning import Version
from app.modules.asset import schemas
from app.modules.asset.usage_scope import StoryScope
from app.platform import coding
from app.storage import cas

ENTITY = "asset"


def _snapshot(a: Asset) -> dict:
    from sqlalchemy.orm import object_session

    from app.modules.shot.inputs import appearance
    return {
        "name": a.name,
        "summary": a.summary,
        "type": a.type if isinstance(a.type, str) else a.type.value,
        "metadata": a.meta or {},
        "tags": list(a.tags or []),
        "representative_blob_hash": a.representative_blob_hash,
        **appearance(object_session(a), a),
    }


def _get(
    db: Session, project_id: uuid.UUID, asset_id: uuid.UUID, *, with_deleted=False, for_update=False
) -> Asset:
    if for_update:
        stmt = select(Asset).where(Asset.project_id == project_id, Asset.id == asset_id)
        a = db.scalar(stmt.with_for_update().execution_options(populate_existing=True))
    else:
        a = db.get(Asset, asset_id)
    if a is None or a.project_id != project_id or (not with_deleted and a.deleted_at is not None):
        raise NotFound(msg('asset.theAssetDoesNotExist'))
    return a


def create(db: Session, ctx: ProjectContext, data: schemas.AssetIn) -> Asset:
    code = coding.next_code(db, ctx.project, data.type.value)
    a = Asset(
        project_id=ctx.project.id,
        code=code,
        type=data.type,
        name=data.name,
        summary=data.summary,
        meta=data.metadata,
        tags=data.tags,
        created_by=ctx.user.id,
    )
    db.add(a)
    db.flush()
    # 初始版本快照
    v = VersioningService(db).commit(
        project_id=ctx.project.id, entity_type=ENTITY, entity_id=a.id,
        content=_snapshot(a), created_by=ctx.user.id, label="初始版本",
    )
    a.current_version_id = v.id
    audit.record(db, action="asset.create", user_id=ctx.user.id, project_id=ctx.project.id,
                 target_type=ENTITY, target_id=a.id, detail={"code": code})
    db.flush()
    return a


def update(db: Session, ctx: ProjectContext, asset_id: uuid.UUID, data: schemas.AssetUpdate) -> Asset:
    a = _get(db, ctx.project.id, asset_id)
    db.refresh(a, with_for_update=True)
    if a.status == VersionStatus.locked:
        raise Locked(msg('asset.assetIsLockedAndCannotBeModified'))
    if data.expected_version_id and data.expected_version_id != a.current_version_id:
        raise Conflict(msg('asset.theAssetsHaveBeenUpdatedPleaseRecheckTheAffected'))
    previous = (a.name, a.summary, a.meta)
    if data.name is not None:
        a.name = data.name
    if data.summary is not None:
        a.summary = data.summary
    if data.metadata is not None:
        a.meta = data.metadata
    if data.tags is not None:
        a.tags = data.tags
    if previous != (a.name, a.summary, a.meta):
        commit_version(db, ctx, a.id, "更新资产设定")
        from app.modules.asset.story_sources import attach_pending

        attach_pending(db, a, None)
    audit.record(db, action="asset.update", user_id=ctx.user.id, project_id=ctx.project.id,
                 target_type=ENTITY, target_id=a.id)
    db.flush()
    return a


def list_assets(
    db: Session, project_id: uuid.UUID, *, type_: AssetType | None = None,
    status: VersionStatus | None = None, q: str | None = None, tag: str | None = None,
    deleted: bool = False, scope: StoryScope | None = None,
) -> list[Asset]:
    stmt = select(Asset).where(Asset.project_id == project_id)
    stmt = stmt.where(Asset.deleted_at.is_not(None)) if deleted else stmt.where(Asset.deleted_at.is_(None))
    if type_ is not None:
        stmt = stmt.where(Asset.type == type_)
    if status is not None:
        stmt = stmt.where(Asset.status == status)
    if q:
        stmt = stmt.where(Asset.name.icontains(q, autoescape=True))
    if tag:
        stmt = stmt.where(Asset.tags.any(tag))
    if scope and scope.filtered:
        stmt = stmt.where(Asset.id.in_(select(scope.links().c.asset_id)))
    return list(db.scalars(stmt.order_by(Asset.created_at.desc(), Asset.id)))


def asset_counts(db: Session, asset_ids: list[uuid.UUID]) -> dict[uuid.UUID, tuple[int, int, int]]:
    """批量取每个资产的(参考图数, 概念图数, 引用镜头数),供列表/图谱角标。"""
    from app.models.shot import ShotAssetRef

    if not asset_ids:
        return {}
    # One array parameter avoids large repeated IN lists. Aggregate separately
    # before joining so an asset's reference images never multiply its shot count.
    ids = select(
        func.unnest(cast(list(dict.fromkeys(asset_ids)), ARRAY(UUID))).label("asset_id")
    ).cte("requested_assets")
    refs = (
        select(AssetReferenceImage.asset_id, func.count().label("n"))
        .join(ids, ids.c.asset_id == AssetReferenceImage.asset_id)
        .group_by(AssetReferenceImage.asset_id)
        .subquery()
    )
    gens = (
        select(Generation.target_id, func.count().label("n"))
        .join(ids, ids.c.asset_id == Generation.target_id)
        .where(Generation.target_type == "asset")
        .group_by(Generation.target_id)
        .subquery()
    )
    shots = (
        active_asset_shot_refs(
            ShotAssetRef.asset_id, func.count(func.distinct(ShotAssetRef.shot_id)).label("n")
        )
        .join(ids, ids.c.asset_id == ShotAssetRef.asset_id)
        .group_by(ShotAssetRef.asset_id)
        .subquery()
    )
    counts = (
        select(ids.c.asset_id, refs.c.n, gens.c.n, shots.c.n)
        .select_from(ids)
        .outerjoin(refs, refs.c.asset_id == ids.c.asset_id)
        .outerjoin(gens, gens.c.target_id == ids.c.asset_id)
        .outerjoin(shots, shots.c.asset_id == ids.c.asset_id)
    )
    return {
        aid: (images or 0, outputs or 0, uses or 0)
        for aid, images, outputs, uses in db.execute(counts)
    }


def get(db: Session, project_id: uuid.UUID, asset_id: uuid.UUID) -> Asset:
    return _get(db, project_id, asset_id)


def soft_delete(db: Session, ctx: ProjectContext, asset_id: uuid.UUID) -> None:
    a = _get(db, ctx.project.id, asset_id, with_deleted=True, for_update=True)
    if a.deleted_at is not None:
        return
    if a.status == VersionStatus.locked:
        raise Locked(msg('asset.assetIsLockedAndCannotBeMovedToThe'))
    a.deleted_at = func.now()
    audit.record(db, action="asset.delete", user_id=ctx.user.id, project_id=ctx.project.id,
                 target_type=ENTITY, target_id=a.id)
    db.flush()


def trash_preview(db: Session, project_id: uuid.UUID, ids: list[uuid.UUID]) -> dict:
    from app.models.shot import ShotAssetRef

    eligible = list(db.scalars(
        select(Asset.id).where(
            Asset.project_id == project_id, Asset.id.in_(ids),
            Asset.deleted_at.is_(None), Asset.status != VersionStatus.locked,
        )
    ))
    shot_count = func.count(func.distinct(ShotAssetRef.shot_id))
    total, floating, pinned = db.execute(
        active_asset_shot_refs(
            shot_count,
            shot_count.filter(ShotAssetRef.ref_mode == RefMode.floating),
            shot_count.filter(ShotAssetRef.ref_mode == RefMode.pinned),
        ).where(ShotAssetRef.asset_id.in_(eligible))
    ).one()
    return {
        "eligible_ids": eligible, "shot_count": total,
        "floating_shots": floating, "pinned_shots": pinned,
    }


def batch_soft_delete(db: Session, ctx: ProjectContext, ids: list[uuid.UUID]) -> dict:
    """批量软删除;锁定资产与不存在/已删的跳过,返回 {deleted, skipped}。"""
    changed = db.scalars(
        sql_update(Asset)
        .where(Asset.id.in_(ids), Asset.project_id == ctx.project.id,
               Asset.deleted_at.is_(None), Asset.status != VersionStatus.locked)
        .values(deleted_at=func.now())
        .returning(Asset.id)
    ).all()
    deleted, skipped = len(changed), len(ids) - len(changed)
    audit.record(db, action="asset.batch_delete", user_id=ctx.user.id, project_id=ctx.project.id,
                 target_type=ENTITY, target_id=None,
                 detail={"deleted": deleted, "skipped": skipped, "total": len(ids)})
    db.flush()
    return {"deleted": deleted, "skipped": skipped}


def restore(db: Session, ctx: ProjectContext, asset_id: uuid.UUID) -> Asset:
    a = _get(db, ctx.project.id, asset_id, with_deleted=True, for_update=True)
    if a.deleted_at is None:
        return a
    a.deleted_at = None
    audit.record(db, action="asset.restore", user_id=ctx.user.id, project_id=ctx.project.id,
                 target_type=ENTITY, target_id=a.id)
    db.flush()
    return a


def add_reference_image(
    db: Session, ctx: ProjectContext, asset_id: uuid.UUID, data: bytes, mime: str,
    role: str = "ref", note: str | None = None,
) -> AssetReferenceImage:
    a = _get(db, ctx.project.id, asset_id)
    db.refresh(a, with_for_update=True)
    blob = cas.put_bytes(db, data, mime)
    ref = AssetReferenceImage(asset_id=a.id, blob_hash=blob.hash, role=role, note=note)
    db.add(ref)
    if a.representative_blob_hash is None:  # 首张设为代表图
        a.representative_blob_hash = blob.hash
    db.flush()
    commit_version(db, ctx, a.id, "添加参考图")
    return ref


def set_portrait(
    db: Session, ctx: ProjectContext, asset_id: uuid.UUID, source: schemas.PortraitSource | None,
) -> None:
    asset = _get(db, ctx.project.id, asset_id, for_update=True)
    if asset.status == VersionStatus.locked:
        raise Locked(msg('asset.assetLockedCannotChangeTheCover'))
    blob_hash = None
    if source:
        if source.source == "reference":
            query = select(AssetReferenceImage.blob_hash).where(
                AssetReferenceImage.asset_id == asset.id, AssetReferenceImage.id == source.id,
            )
        else:
            query = (
                select(Generation.output_blob_hash)
                .join(GenerationJob, Generation.job_id == GenerationJob.id)
                .outerjoin(GeneratedMaterialState, GeneratedMaterialState.generation_id == Generation.id)
                .where(
                    Generation.id == source.id, Generation.project_id == ctx.project.id,
                    Generation.target_type == "asset", Generation.target_id == asset.id,
                    Generation.output_type == "image", GenerationJob.status == "succeeded",
                    GeneratedMaterialState.deleted_at.is_(None),
                )
            )
        blob_hash = db.scalar(query)
        if not blob_hash:
            raise NotFound(msg('asset.noImagesFoundForTheCurrentAsset'))
    if asset.portrait_blob_hash == blob_hash:
        return
    asset.portrait_blob_hash = blob_hash
    audit.record(db, action="asset.portrait", user_id=ctx.user.id, project_id=ctx.project.id,
                 target_type=ENTITY, target_id=asset.id, detail=source.model_dump(mode="json") if source else {})
    db.flush()


def list_reference_images(db: Session, project_id: uuid.UUID, asset_id: uuid.UUID) -> list[AssetReferenceImage]:
    _get(db, project_id, asset_id)
    return list(
        db.scalars(
            select(AssetReferenceImage)
            .where(AssetReferenceImage.asset_id == asset_id)
            .order_by(AssetReferenceImage.ordinal)
        )
    )


# ── 版本 ──
def commit_version(db: Session, ctx: ProjectContext, asset_id: uuid.UUID, label: str | None) -> Version:
    a = _get(db, ctx.project.id, asset_id)
    db.flush()
    db.refresh(a, with_for_update=True)
    v = VersioningService(db).commit(
        project_id=ctx.project.id, entity_type=ENTITY, entity_id=a.id,
        content=_snapshot(a), created_by=ctx.user.id, label=label,
    )
    a.current_version_id = v.id
    audit.record(db, action="asset.version.commit", user_id=ctx.user.id, project_id=ctx.project.id,
                 target_type=ENTITY, target_id=a.id, detail={"version_no": v.version_no})
    db.flush()
    return v


def list_versions(db: Session, project_id: uuid.UUID, asset_id: uuid.UUID) -> list[Version]:
    _get(db, project_id, asset_id)
    return VersioningService(db).list_versions(ENTITY, asset_id)


def rollback(db: Session, ctx: ProjectContext, asset_id: uuid.UUID, version_id: uuid.UUID) -> Version:
    a = _get(db, ctx.project.id, asset_id)
    if a.status == VersionStatus.locked:
        raise Locked(msg('asset.assetLockedCannotBeRolledBack'))
    vs = VersioningService(db)
    from app.modules.shot.inputs import pinned
    content = pinned(db, ctx.project.id, a.id, version_id).content
    # 写回 Live 行
    a.name = content.get("name", a.name)
    a.summary = content.get("summary")
    a.meta = content.get("metadata", {})
    a.tags = content.get("tags", [])
    a.representative_blob_hash = content.get("representative_blob_hash")
    # 回滚也产生新版本(可追溯)
    new_v = vs.commit(
        project_id=ctx.project.id, entity_type=ENTITY, entity_id=a.id,
        content=_snapshot(a), created_by=ctx.user.id, label=f"回滚自版本 {version_id}",
    )
    a.current_version_id = new_v.id
    audit.record(db, action="asset.rollback", user_id=ctx.user.id, project_id=ctx.project.id,
                 target_type=ENTITY, target_id=a.id, detail={"to_version": str(version_id)})
    db.flush()
    return new_v


def lock(db: Session, ctx: ProjectContext, asset_id: uuid.UUID) -> Asset:
    a = _get(db, ctx.project.id, asset_id, for_update=True)
    a.status = VersionStatus.locked
    if a.current_version_id:
        VersioningService(db).lock(a.current_version_id)
    audit.record(db, action="asset.lock", user_id=ctx.user.id, project_id=ctx.project.id,
                 target_type=ENTITY, target_id=a.id)
    db.flush()
    return a


# ── 反查 / 影响分析 ──
def usages(db: Session, project_id: uuid.UUID, asset_id: uuid.UUID) -> list[dict]:
    _get(db, project_id, asset_id)
    return GraphService(db).asset_usages(asset_id)


def impact(db: Session, project_id: uuid.UUID, asset_id: uuid.UUID) -> dict:
    _get(db, project_id, asset_id)
    return GraphService(db).asset_impact(asset_id)


# ── 视觉身份(一致性配置) ──
def set_visual_identity(db: Session, ctx: ProjectContext, asset_id: uuid.UUID, data) -> VisualIdentity:
    a = _get(db, ctx.project.id, asset_id)
    db.refresh(a, with_for_update=True)
    vi = db.scalar(select(VisualIdentity).where(VisualIdentity.asset_id == a.id))
    if vi is None:
        vi = VisualIdentity(asset_id=a.id)
        db.add(vi)
    vi.strategy = data.strategy
    vi.prompt_fragment_id = data.prompt_fragment_id
    vi.lora_ref = data.lora_ref
    vi.reference_set = data.reference_set
    vi.config = data.config
    audit.record(db, action="asset.visual_identity.set", user_id=ctx.user.id, project_id=ctx.project.id,
                 target_type=ENTITY, target_id=a.id, detail={"strategy": data.strategy})
    db.flush()
    commit_version(db, ctx, a.id, "更新视觉身份")
    return vi


def get_visual_identity(db: Session, project_id: uuid.UUID, asset_id: uuid.UUID) -> VisualIdentity | None:
    _get(db, project_id, asset_id)
    return db.scalar(select(VisualIdentity).where(VisualIdentity.asset_id == asset_id))
