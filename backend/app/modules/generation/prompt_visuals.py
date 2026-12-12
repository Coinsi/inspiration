"""Select and materialize actual production references for a prompt-writing model."""

import base64
import io

from PIL import Image, ImageOps
from pydantic import ValidationError
from sqlalchemy import select

from app.core.errors import CapabilityUnsupported, NotFound
from app.core.localization import msg
from app.models.asset import AssetReferenceImage
from app.models.material import GeneratedMaterialState
from app.models.storage import Blob
from app.modules.generation import jobs, prompt_context
from app.modules.harness.kernel_modalities import InputCapabilities, validate_media_parts
from app.modules.shot import inputs
from app.storage import cas

MAX_DRAFT_IMAGES = 4


def _declared_inputs(pc):
    declaration = (pc.config or {}).get("input_capabilities")
    if declaration is None:
        return None
    try:
        return InputCapabilities.model_validate(declaration)
    except ValidationError:
        raise CapabilityUnsupported(
            msg("generation.theInputCapabilityDeclarationOfTheTextModelIsInvalid")
        ) from None


def validate_explicit(pc, references):
    contract = _declared_inputs(pc)
    # Legacy profiles already support explicitly selected images. Only enforce declared limits.
    if contract is not None:
        parts = [{"type": "image_url", "image_url": {"url": url}} for _, url in references]
        validate_media_parts(contract, parts)


def image_url(db, blob_hash):
    """Only callers that have resolved a project-owned reference may read a blob."""
    return image_data_url(db.get(Blob, blob_hash))


def image_data_url(blob):
    if not blob or not blob.mime.startswith("image/"):
        raise CapabilityUnsupported(msg('generation.theReferenceImageIsUnavailable'))
    if blob.size_bytes > 20 * 1024 * 1024:
        raise CapabilityUnsupported(msg('generation.theImageForEachPromptIsUpTo20'))
    try:
        with Image.open(io.BytesIO(cas.read_bytes(blob))) as original:
            if original.width * original.height > 40_000_000:
                raise CapabilityUnsupported(
                    msg("generation.hintWordReferenceImageWithAMaximumResolutionOf")
                )
            original.thumbnail((1024, 1024))
            image = ImageOps.exif_transpose(original).convert("RGBA")
            rgb = Image.new("RGB", image.size, "white")
            rgb.paste(image, mask=image.getchannel("A"))
            out = io.BytesIO()
            rgb.save(out, "JPEG", quality=85)
    except CapabilityUnsupported:
        raise
    except Exception as exc:
        raise CapabilityUnsupported(
            msg("generation.unableToReadTheReferenceImagePleaseCheckThe")
        ) from exc
    return "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode("ascii")


def _source(kind, source_id, title, blob_hash):
    return {"kind": kind, "id": str(source_id), "title": title, "blob_hash": blob_hash}


def _shot_sources(db, shot, notes):
    if shot.selected_generation_id:
        try:
            selected = jobs.source(db, shot.project_id, shot.selected_generation_id)
            state = db.get(GeneratedMaterialState, selected.id)
            if (
                selected.target_type != "shot"
                or selected.target_id != shot.id
                or (state and state.deleted_at)
            ):
                raise NotFound(msg('generation.theSelectedShotIsNoLongerAvailable'))
            if selected.output_type == "image":
                yield _source(
                    "generation",
                    selected.id,
                    f"{shot.title} · 已选定的静帧",
                    selected.output_blob_hash,
                )
            elif selected.output_type == "video":
                notes.append("本镜选定的是视频，本次起草未读取视频帧。")
        except NotFound:
            notes.append("本镜选定画面已不可用，本次起草未读取该画面。")
    # Follow the same per-asset selection as generation, including pinned versions and local looks.
    for item in inputs.resolved(db, shot):
        hashes = item["hashes"]
        if hashes and hashes[0]:
            yield _source("shot_asset", item["asset_id"], f"{item['name']} · 镜头参考图", hashes[0])


def _asset_sources(db, asset, data, production, notes):
    if data.has_source_scope:
        if (production.get("source") or {}).get("multiple_scenes"):
            notes.append("所选范围包含多个场次，本次起草未指定其中一场的造型图。")
            return
        scoped = prompt_context.scoped_asset(db, asset.project_id, asset, data)
        for blob_hash in scoped.reference_hashes:
            yield _source("scene_asset", asset.id, f"{asset.name} · 本场造型图", blob_hash)
        if not scoped.reference_hashes:
            notes.append("本场尚无可确定的造型图，本次起草使用文字设定。")
        return
    # Global asset generation uses uploaded reference rows. A cover by itself is not an input.
    rows = db.scalars(
        select(AssetReferenceImage)
        .where(AssetReferenceImage.asset_id == asset.id)
        .order_by(
            AssetReferenceImage.ordinal, AssetReferenceImage.created_at, AssetReferenceImage.id
        )
    )
    for row in rows:
        yield _source("asset_reference", row.id, f"{asset.name} · 参考图", row.blob_hash)


def automatic(db, ctx, data, production, pc):
    """Bounded optional images for an object-based draft. Keep omissions visible to the caller."""
    if not production or data.references or data.target_type not in ("asset", "shot"):
        return [], []
    target = jobs.validate_target(db, ctx.project.id, data.target_type, data.target_id)
    notes = []
    sources = (
        _shot_sources(db, target, notes)
        if data.target_type == "shot"
        else _asset_sources(db, target, data, production, notes)
    )
    contract = _declared_inputs(pc)
    limit = min(contract.max_images if contract else 0, MAX_DRAFT_IMAGES)
    images = []
    seen = set()
    total_bytes = 0
    for source in sources:
        blob_hash = source["blob_hash"]
        if blob_hash in seen:
            continue
        seen.add(blob_hash)
        if not limit:
            notes.append("当前文字模型未启用图片理解，本次仅依据文字资料起草。")
            break
        if len(images) >= limit:
            notes.append(f"本次起草最多读取 {limit} 张参考图，其余图片未读取。")
            break
        if len(seen) > MAX_DRAFT_IMAGES * 2:
            notes.append("部分参考图无法用于起草，已跳过其余图片。")
            break
        try:
            url = image_url(db, blob_hash)
            part = {"type": "image_url", "image_url": {"url": url}}
            size = validate_media_parts(contract, [part])["media_bytes"]
            if total_bytes + size > contract.max_media_bytes:
                notes.append(f"「{source['title']}」超出本次图片大小上限，未读取。")
                continue
        except CapabilityUnsupported as exc:
            notes.append(f"「{source['title']}」未读取：{exc.message}")
            continue
        total_bytes += size
        images.append((source, url))
    return images, notes
