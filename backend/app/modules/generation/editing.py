"""Bounded mask construction and explicit, preview-only prompt optimization."""

import io
import json

from PIL import Image, ImageDraw
from pydantic import ValidationError
from sqlalchemy import select

from app.adapters.assist.cloud_llm import _chat
from app.adapters.contracts import ReferenceImage
from app.core import audit
from app.core.crypto import decrypt
from app.core.errors import CapabilityUnsupported, NotFound, ProviderError
from app.core.localization import msg
from app.models.asset import Asset, AssetReferenceImage
from app.models.storage import Blob
from app.modules.generation import (
    jobs,
    prompt_context,
    prompt_reading,
    prompt_visuals,
    prompt_writing,
    schemas,
    service,
)
from app.modules.generation import references as reference_media
from app.modules.identity import preferences
from app.modules.narrative.service import _llm_config
from app.storage import cas


def draw_mask(size, strokes):
    """Normalized brush coordinates; transparent pixels are the editable region."""
    w, h = size
    if w * h > 16_000_000 or max(w, h) > 8192:
        raise CapabilityUnsupported(
            msg("generation.partialRepaintingSupportsUpTo16MillionPixelsWith")
        )
    if sum(len(s.points) for s in strokes) > 20000:
        raise CapabilityUnsupported(
            msg("generation.theBrushTrajectoryIsTooComplexPleaseSimplifyThe")
        )
    alpha = Image.new("L", size, 255)
    draw = ImageDraw.Draw(alpha)
    for stroke in strokes:
        radius = max(1, round(stroke.radius * min(size)))
        color = 255 if stroke.erase else 0
        points = [(round(x * (w - 1)), round(y * (h - 1))) for x, y in stroke.points]
        if len(points) > 1:
            draw.line(points, fill=color, width=radius * 2, joint="curve")
        for x, y in points:
            draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=color)
    if alpha.getextrema()[0] == 255:
        raise CapabilityUnsupported(msg('generation.paintTheAreaYouWantToEditFirst'))
    image = Image.new("RGBA", size, (255, 255, 255, 255))
    image.putalpha(alpha)
    out = io.BytesIO()
    image.save(out, "PNG")
    return out.getvalue()


def inpaint(db, ctx, generation_id, data):
    existing, intent = service.edit_request(db, ctx, generation_id, "inpaint", data)
    if existing:
        return existing
    g = jobs.source(db, ctx.project.id, generation_id, True)
    if g.target_type not in ("asset", "shot"):
        raise CapabilityUnsupported(msg('generation.pleaseSelectAnAssetOrShotImage'))
    if not data.prompt.strip():
        raise CapabilityUnsupported(msg('generation.pleaseFillInTheRequirementsForModification'))
    provider = service._provider_instance(db, ctx.project.id, data.provider, user_id=ctx.user.id)
    if "inpaint" not in provider.capabilities().features:
        raise CapabilityUnsupported(msg('generation.theCurrentSupplierDoesNotSupportMaskRetrace'))
    blob = db.get(Blob, g.output_blob_hash)
    try:
        with Image.open(io.BytesIO(cas.read_bytes(blob))) as source:
            size = source.size
            mask_bytes = draw_mask(size, data.strokes)
            source.load()
    except CapabilityUnsupported:
        raise
    except Exception as exc:
        raise CapabilityUnsupported(
            msg("generation.unableToReadTheOriginalImagePleaseCheckTheMaterial")
        ) from exc
    mask_blob = cas.put_bytes(db, mask_bytes, "image/png")
    return service.submit(
        db,
        ctx,
        g.target_type,
        g.target_id,
        schemas.GenerateIn(
            provider=data.provider,
            count=1,
            use_references=False,
            source_generation_id=g.id,
            prompt_override=data.prompt.strip(),
            provider_params={"size": f"{size[0]}x{size[1]}"},
        ),
        edit_intent=intent,
        mask=ReferenceImage(blob_hash=mask_blob.hash, role="mask"),
    )


def prompt_references(db, project_id, refs):
    """Resolve project-owned identities before reading any image content."""
    if not refs:
        return []
    generations = reference_media.resolve_many(
        db, project_id, [{"generation_id": r.id} for r in refs if r.kind == "generation"]
    )
    by_id = {item["id"]: (item["blob_hash"], item["title"]) for item in generations}
    asset_ids = {r.id for r in refs if r.kind != "generation"}
    assets = {}
    if asset_ids:
        images = db.execute(
            select(AssetReferenceImage.id, AssetReferenceImage.blob_hash, Asset.name)
            .join(Asset, Asset.id == AssetReferenceImage.asset_id)
            .where(
                Asset.project_id == project_id,
                Asset.deleted_at.is_(None),
                AssetReferenceImage.id.in_(asset_ids),
            )
        )
        assets = {image.id: (image.blob_hash, image.name) for image in images}
    sources = []
    for ref in refs:
        value = (by_id if ref.kind == "generation" else assets).get(ref.id)
        if value is None:
            raise NotFound(msg("generation.referenceImageNotFound"))
        blob_hash, title = value
        sources.append(
            {
                "kind": ref.kind,
                "id": str(ref.id),
                "blob_hash": blob_hash,
                "title": title,
                "role": ref.role,
            }
        )
    hashes = {source["blob_hash"] for source in sources}
    blobs = {blob.hash: blob for blob in db.scalars(select(Blob).where(Blob.hash.in_(hashes)))}
    urls = {key: prompt_visuals.image_data_url(blobs.get(key)) for key in hashes}
    return [(source, urls[source["blob_hash"]]) for source in sources]


def optimize_prompt(db, ctx, data):
    if bool(data.target_type) != bool(data.target_id):
        raise CapabilityUnsupported(msg('generation.pleaseSelectTheSceneMaterialOrShotYouWant'))
    if not data.target_id and data.has_source_scope:
        raise CapabilityUnsupported(msg('generation.pleaseSpecifyTheSceneMaterialOrShotYouWant'))
    if not data.prompt.strip() and not data.target_id:
        raise CapabilityUnsupported(msg('generation.selectASessionMaterialLensOrFillInThe'))
    if data.mode == "style" and not data.style.strip():
        raise CapabilityUnsupported(msg('generation.pleaseFillInTheDesiredVisualStyle'))
    if data.mode == "reference" and not data.references:
        raise CapabilityUnsupported(msg('generation.pleaseSelectAtLeastOneReferenceImage'))
    if data.mode == "model-adapt" and not data.target_provider:
        raise CapabilityUnsupported(msg('generation.pleaseSelectATargetGenerationSupplierFirst'))
    if len({(r.kind, r.id) for r in data.references}) != len(data.references):
        raise CapabilityUnsupported(msg('generation.doNotSelectTheSameReferenceImageTwice'))
    frame_roles = [ref.role for ref in data.references if ref.role != "reference"]
    paired_frame_conflict = "first_last_frame" in frame_roles and len(frame_roles) > 1
    if frame_roles and (
        data.media_type != "video"
        or len(frame_roles) != len(set(frame_roles))
        or paired_frame_conflict
    ):
        raise CapabilityUnsupported(msg('generation.selectUpToOneFirstFrameImageAndOne'))
    # Validate all references before any external model request.
    production = prompt_context.for_target(db, ctx.project.id, data) if data.target_id else None
    references = prompt_references(db, ctx.project.id, data.references)
    visual_notes = []
    target = None
    if data.target_provider:
        provider = service._provider_instance(
            db, ctx.project.id, data.target_provider, user_id=ctx.user.id
        )
        caps = provider.capabilities()
        if data.media_type not in caps.modalities:
            raise CapabilityUnsupported(
                msg("generation.theTargetSupplierDoesNotSupportTheSelectedGeneration")
            )
        target = {"provider": data.target_provider, "capabilities": caps.model_dump(mode="json")}
    pc = _llm_config(db, ctx.project.id, data.model_provider, ctx.user.id)
    if (
        not pc
        or not pc.credentials_encrypted
        or not pc.endpoint
        or not (pc.config or {}).get("model")
    ):
        raise CapabilityUnsupported(msg('generation.configureAndEnableATextModelInTheProject'))
    token = decrypt(pc.credentials_encrypted)

    def complete(system, user):
        return _chat(
            system,
            user,
            pc.endpoint,
            token,
            pc.config["model"],
            sdk_provider=pc.config.get("sdk_provider", "openai"),
        )

    if references:
        prompt_visuals.validate_explicit(pc, references)
    elif production and data.use_automatic_references:
        references, visual_notes = prompt_visuals.automatic(db, ctx, data, production, pc)

    sources = []
    if production:
        production, sources = prompt_reading.prepare(db, ctx, data, production, plan_call=complete)
    context = json.dumps(
        {
            "task": prompt_writing.MODES[data.mode],
            "mode": data.mode,
            "media_type": data.media_type,
            "style": data.style,
            "prompt": data.prompt,
            "generation_settings": {
                key: value
                for key, value in (
                    ("duration_seconds", data.duration_seconds),
                    ("aspect_ratio", data.aspect_ratio),
                    ("resolution", data.resolution),
                )
                if value is not None
            },
            "production_object": data.target_type,
            "production_context": production,
            "project_guidance": preferences.read(ctx.project).generation_guidance
            if production
            else "",
            "target": target,
            "references": [
                {"title": source["title"], "role": source.get("role", "reference")}
                for source, _ in references
            ],
        },
        ensure_ascii=False,
    )
    content = [{"type": "text", "text": context}]
    for index, (source, url) in enumerate(references):
        content.extend(
            [
                {"type": "text", "text": f"参考图 {index + 1}: {source['title']}"},
                {"type": "image_url", "image_url": {"url": url}},
            ]
        )
    raw = complete(prompt_writing.brief(data), content if references else context)
    try:
        draft = schemas.PromptDraft.model_validate_json(raw)
    except (ValidationError, ValueError) as exc:
        raise ProviderError(msg('generation.theTextModelDidNotReturnACompleteAnd')) from exc
    prompt_writing.validate_result(draft, data)
    audit.record(
        db,
        action="prompt.optimize",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        detail={
            "mode": data.mode,
            "media_type": data.media_type,
            "references": [source for source, _ in references],
            "optimizer_model": pc.config["model"],
            "target_provider": data.target_provider,
        },
    )
    # Provenance is supplied by the server, never accepted from model output.
    return schemas.OptimizedPrompt(
        **draft.model_dump(),
        reference_sources=[source for source, _ in references],
        source_evidence=sources,
        source_notes=(production or {}).get("source_notes", []),
        visual_notes=visual_notes,
        optimizer_model=pc.config["model"],
        target_provider=data.target_provider,
    )
