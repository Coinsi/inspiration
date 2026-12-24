"""generation 业务:供应商/配额配置、提交生成、任务编排(溯源)、变体钦定。"""

import base64
import hashlib
import uuid
from dataclasses import dataclass, field

from sqlalchemy import func, select
from sqlalchemy.orm import Session

import app.adapters.generation  # noqa: F401  触发供应商注册
from app.adapters.contracts import (
    Capabilities,
    GenerationRequest,
    ReferenceImage,
    generation_registry,
)
from app.core import audit
from app.core.crypto import decrypt, encrypt
from app.core.deps import ProjectContext
from app.core.errors import AppError, CapabilityUnsupported, Conflict, NotFound
from app.core.localization import display, msg
from app.models.enums import JobStatus, QuotaScope
from app.models.generation import Generation, GenerationJob, ProviderConfig, Quota
from app.models.identity import Membership, Project
from app.modules.generation import asset_sheets, schemas
from app.modules.generation.channels import model_snapshot
from app.modules.generation.error_copy import job_error_text
from app.modules.shot import service as shot_service
from app.storage import cas


# ── 供应商配置 ──
def configure_provider(
    db: Session, ctx: ProjectContext, data: schemas.ProviderConfigIn
) -> ProviderConfig:
    from app.core.errors import Conflict
    from app.modules.generation.model_scope import lock_model_scope

    if data.provider_name.startswith("platform_"):
        raise Conflict(msg('generation.thePlatformModelIsManagedByThePlatformAdministrator'))
    if any(k in data.config for k in ("channel_id", "protocol", "modality")):
        raise Conflict(msg('generation.pleaseSaveTheChannelModelThroughModelManagement'))
    # Older direct connections also appear in model management. Serialize a
    # connection edit with row actions and invalidate their previous revisions.
    lock_model_scope(db, ctx.project.id)
    pc = db.scalar(
        select(ProviderConfig).where(
            ProviderConfig.project_id == ctx.project.id,
            ProviderConfig.provider_name == data.provider_name,
        )
    )
    if pc is not None and pc.config.get("channel_id"):
        raise Conflict(msg('generation.theConfigurationHasBeenMigratedPleaseEditItIn'))
    revision = pc.config.get("revision", 1) + 1 if pc is not None else 1
    if pc is None:
        pc = ProviderConfig(project_id=ctx.project.id, provider_name=data.provider_name)
        db.add(pc)
    pc.kind = data.kind
    pc.enabled = data.enabled
    pc.endpoint = data.endpoint
    pc.config = {**data.config, "revision": revision}
    pc.capabilities = data.capabilities
    if data.token is not None:
        pc.credentials_encrypted = encrypt(data.token)
    db.flush()
    return pc


def _scoped_catalog(db, project_id, user, *, directory=None, rows=None, management=False):
    """Read a scope in at most three SELECTs, without opening any provider connections."""
    from app.modules.generation import model_access
    from app.modules.generation import model_catalog as catalog
    from app.modules.generation.channels import provider_view

    directory = directory or catalog.RouteDirectory(db, project_id)
    creative = [
        (row, catalog.public(db, row, True, directory=directory))
        for row in (rows if rows is not None else catalog.rows(db, project_id))
    ]
    bound, private = set(), set()
    logical = []
    for row, info in creative:
        # Keep a disabled/restricted route's transports out of the picker as well.
        members = list(model_access.members(row, directory))
        bound.update(p.id for p in members)
        if not management and not model_access.route_allowed(user, row, directory):
            private.update(p.id for p in members)
            continue
        caps = None
        if info["available"]:
            try:
                if row.modality == "text":
                    caps = directory.routed_text_contract(info["routes"])
                else:
                    value = catalog.aggregate(db, row, directory=directory)
                    if row.modality in value.modalities:
                        caps = value.model_dump(mode="json")
            except (AppError, ValueError, KeyError, TypeError):
                pass
        logical.append((row, info, caps, members))

    result = []
    for profile in directory.profiles.values():
        if not management and (profile.id in private or not model_access.allows(user, profile)):
            continue
        try:
            item = provider_view(db, profile, directory=directory)
        except NotFound:
            # A missing or foreign channel must never resolve via a different scope.
            continue
        if profile.id in bound:
            item["config"] = {**item["config"], "hidden_from_catalog": True}
        elif item["enabled"]:
            try:
                if profile.kind == "llm":
                    item["catalog_capabilities"] = directory.text_contract(profile)
                elif profile.kind == "generation":
                    caps = directory.describe(profile)
                    item["catalog_capabilities"] = caps.model_dump(mode="json")
            except (AppError, ValueError, KeyError, TypeError):
                # Legacy entries may lack an adapter. Keep them visible for repair.
                item["catalog_capabilities"] = None
        result.append(item)
    for row, info, caps, members in logical:
        brands = {model_access.brand(p.config) for p in members}
        prices = [p.config.get("price") for p in members if p.enabled]
        price = info["price"] if info["price_policy"] == "unified" else (
            prices[0] if prices and all(p == prices[0] for p in prices) else None
        )
        result.append(
            schemas.ProviderConfigOut(
                id=row.id,
                provider_name=info["provider_name"],
                kind="llm" if row.modality == "text" else "generation",
                enabled=caps is not None,
                catalog_capabilities=caps,
                endpoint=None,
                display_name=row.name,
                channel_name="",
                capabilities={},
                config={
                    "modality": row.modality,
                    "protocol": "routed",
                    **(
                        {"brand": next(iter(brands))}
                        if len(brands) == 1 and None not in brands else {}
                    ),
                    **({"price": price} if price else {}),
                    **(
                        {"audio_kind": row.definition.get("audio_kind")}
                        if row.modality == "audio" else {}
                    ),
                    "is_default": info["is_default"],
                    "description": info["description"],
                    "route_count": info["available_routes"],
                },
            )
        )
        if row.modality != "text":
            result[-1].config["param_schema"] = (caps or {}).get("param_schema", {})
        elif caps:
            result[-1].config["input_capabilities"] = caps
    return result


def list_providers(db: Session, project_id, user_id=None, *, include_disabled=False):
    from app.modules.generation import model_access, personal

    user = model_access.actor(db, user_id)
    result = _scoped_catalog(db, project_id, user) if project_id is not None else []
    result.extend(personal.providers(db, user_id))
    for entry in _scoped_catalog(db, None, user):
        item = entry if isinstance(entry, dict) else entry.model_dump()
        item["endpoint"] = None
        item["channel_name"] = "平台提供"
        item["config"] = {**item["config"], "scope": "platform"}
        item["config"].pop("channel_id", None)
        item["config"].pop("workspace_id", None)
        result.append(item)
    return model_access.apply_preferences(
        result, user, project_id, include_disabled=include_disabled
    )


# ── 配额 ──
def set_quota(db: Session, ctx: ProjectContext, data: schemas.QuotaIn) -> Quota:
    if data.scope not in ("project", "user") or (data.scope == "user") != (
        data.user_id is not None
    ):
        raise CapabilityUnsupported(msg('generation.pleaseSelectTheEntireProjectOrAProjectMember'))
    if data.user_id and not db.scalar(
        select(Membership.id).where(
            Membership.project_id == ctx.project.id,
            Membership.user_id == data.user_id,
        )
    ):
        raise NotFound(msg('generation.projectMembersDoNotExist'))
    # Serialize creation in the project; existing rows also lock against platform edits.
    db.scalar(select(Project).where(Project.id == ctx.project.id).with_for_update())
    q = db.scalar(
        select(Quota)
        .where(
            Quota.project_id == ctx.project.id,
            Quota.scope == data.scope,
            Quota.user_id == data.user_id,
        )
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if q is None:
        q = Quota(project_id=ctx.project.id, scope=QuotaScope(data.scope), user_id=data.user_id)
        db.add(q)
    q.limit_cost = data.limit_cost
    q.period = data.period
    db.flush()
    return q


def test_provider(
    db: Session,
    project_id: uuid.UUID,
    name: str,
    kind: str,
    endpoint: str | None,
    token: str | None,
    config: dict | None,
) -> tuple[bool, str]:
    """测试供应商连接:LLM 调 /models 探活鉴权;即梦探端点可达;mock 直接通过。"""
    import urllib.error
    import urllib.request

    from app.core.config import settings as _s

    pc = db.scalar(
        select(ProviderConfig).where(
            ProviderConfig.project_id == project_id, ProviderConfig.provider_name == name
        )
    )
    ep = endpoint or (pc.endpoint if pc else None)
    key = token or (decrypt(pc.credentials_encrypted) if pc and pc.credentials_encrypted else None)
    model = (config or {}).get("model") or (pc.config.get("model") if pc and pc.config else None)

    if name == "mock":
        return True, "Mock 供应商可用(离线占位)"

    if kind == "llm" or name == "cloud_llm":
        base = (ep or _s.llm_base_url).rstrip("/")
        key = key or _s.llm_api_key
        if not key:
            return False, "未配置 API Key"
        try:
            req = urllib.request.Request(
                f"{base}/models", headers={"Authorization": f"Bearer {key}"}
            )
            with urllib.request.urlopen(req, timeout=15) as r:  # noqa: S310
                if 200 <= r.status < 300:
                    return True, f"连接成功 · 鉴权通过(模型 {model or _s.llm_model})"
            return True, "连接成功"
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                return False, f"鉴权失败({e.code}):API Key 无效或无权限"
            if e.code == 404:
                return False, "端点 404:Base URL 可能不对(应为 OpenAI 兼容 /v1)"
            return False, f"HTTP {e.code}:{e.reason}"
        except Exception as exc:  # noqa: BLE001
            return False, f"无法连接:{exc}"

    if name == "gpt_image":
        base = (ep or "https://api.openai.com/v1").rstrip("/")
        if not key:
            return False, "未配置 API Key"
        try:
            req = urllib.request.Request(
                f"{base}/models", headers={"Authorization": f"Bearer {key}"}
            )
            with urllib.request.urlopen(req, timeout=15) as r:  # noqa: S310
                if 200 <= r.status < 300:
                    return True, f"连接成功 · 鉴权通过(模型 {model or 'gpt-image-1'})"
            return True, "连接成功"
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                return False, f"鉴权失败({e.code}):API Key 无效或无权限"
            if e.code == 404:
                return False, "端点 404:Base URL 可能不对(应为 OpenAI 兼容 /v1)"
            return False, f"HTTP {e.code}:{e.reason}"
        except Exception as exc:  # noqa: BLE001
            return False, f"无法连接:{exc}"

    if name == "jimeng":
        if not ep or not key:
            return False, "未配置端点或密钥"
        try:
            urllib.request.urlopen(urllib.request.Request(ep), timeout=10)  # noqa: S310
            return True, "端点可达(即梦正式鉴权将随真实 API 对接进一步校验)"
        except urllib.error.HTTPError:
            return True, "端点可达(返回非 2xx 属正常,鉴权待真实 API 对接)"
        except Exception as exc:  # noqa: BLE001
            return False, f"无法连接端点:{exc}"

    return False, f"未知供应商:{name}"


def get_project_quota(db: Session, project_id: uuid.UUID) -> Quota | None:
    return db.scalar(
        select(Quota).where(
            Quota.project_id == project_id,
            Quota.scope == QuotaScope.project,
            Quota.user_id.is_(None),
        )
    )


def get_member_quota(db: Session, project_id: uuid.UUID, user_id: uuid.UUID) -> Quota | None:
    return db.scalar(
        select(Quota).where(
            Quota.project_id == project_id,
            Quota.scope == QuotaScope.user,
            Quota.user_id == user_id,
        )
    )


# ── 供应商实例 ──
def _provider_instance(
    db: Session,
    project_id: uuid.UUID,
    name: str,
    snapshot=None,
    user_id=None,
    *,
    receipt_only=False,
):
    from app.modules.generation import model_access
    from app.modules.generation.personal import PREFIX as PERSONAL
    from app.modules.generation.personal import PersonalProvider

    if name.startswith(PERSONAL):
        return PersonalProvider(db, name, user_id, snapshot, receipt_only=receipt_only)
    from app.modules.generation.model_catalog import PREFIX

    if name.startswith(PREFIX):
        from app.modules.generation.model_routing import RoutedProvider

        return RoutedProvider(
            db, project_id, name, snapshot, user_id=user_id, receipt_only=receipt_only
        )
    pc = db.scalar(
        select(ProviderConfig).where(
            ProviderConfig.project_id == (None if name.startswith("platform_") else project_id),
            ProviderConfig.provider_name == name,
        )
    )
    from app.modules.generation.channels import resolved

    live = resolved(db, pc) if pc is not None else None
    # A frozen request is not permission to make a new upstream submission.
    # A known receipt may still be collected with its original connection.
    if pc is not None and live.enabled and not receipt_only:
        model_access.check_profiles(db, model_access.actor(db, user_id), pc.project_id, [pc])
    return configured_provider(name, pc, live, snapshot, receipt_only=receipt_only)


def configured_provider(name, pc, r, snapshot=None, *, inspect_only=False, receipt_only=False):
    """Apply the same protocol constraints for discovery and actual generation."""
    from app.modules.generation.channels import missing_connection_settings, validate_video_route
    from app.modules.generation.minimax_models import H3_PROTOCOL, frozen_config

    kwargs = {}
    adapter_name = name
    config = {}
    if pc is not None:
        if missing_connection_settings(r):
            raise CapabilityUnsupported(
                msg("generation.modelConnectionLacksAnAddressOrKeyPleaseReconnect")
            )
        if (not r.enabled and not receipt_only) or pc.kind != "generation":
            raise CapabilityUnsupported(msg('generation.thisServiceProviderHasBeenDeactivated'))
        config = (snapshot or {}).get("model_profile") or r.config
        if config.get("channel_id") != pc.config.get("channel_id"):
            raise CapabilityUnsupported(
                msg("generation.theModelChannelHasChangedPleaseSubmitYourCreation")
            )
        if (snapshot or {}).get("endpoint_hash"):
            if snapshot["endpoint_hash"] != hashlib.sha256(r.endpoint.encode()).hexdigest():
                raise CapabilityUnsupported(
                    msg("generation.theRouteModelConfigurationHasBeenModifiedPleaseResubmit")
                )
        adapter_name = config.get("protocol", name)
        if (snapshot or {}).get("model_profile"):
            config = frozen_config(config)
        elif config.get("modality") == "video" and config.get("channel_id"):
            validate_video_route(
                r, config.get("model"), adapter_name, config.get("sdk_provider", "openai")
            )
        kwargs = {
            "endpoint": r.endpoint,
            "token": None if inspect_only else decrypt(r.credentials_encrypted),
            "config": config,
        }
    try:
        provider = generation_registry.create(adapter_name, **kwargs)
        if config.get("modality"):
            caps = provider.capabilities()
            caps.strict_parameters = True
            caps.modalities &= {config["modality"]}
            caps.max_reference_images = min(
                caps.max_reference_images, config.get("max_reference_images", 0)
            )
            caps.max_reference_videos = min(
                caps.max_reference_videos, config.get("max_reference_videos", 0)
            )
            caps.max_reference_audios = min(
                caps.max_reference_audios, config.get("max_reference_audios", 0)
            )
            if config.get("param_schema") is not None and adapter_name != H3_PROTOCOL:
                caps.param_schema = config["param_schema"]
            if caps.max_video_seconds is not None:
                caps.max_video_seconds = min(
                    caps.max_video_seconds, config.get("max_video_seconds", caps.max_video_seconds)
                )
            if config.get("max_reference_images", 0) == 0:
                caps.features -= {"reference", "img2img", "inpaint", "first_frame", "last_frame"}
            provider.capabilities = lambda: caps
            if config.get("price", {}).get("mode") not in (None, "unconfigured"):
                from app.adapters.contracts import CostEstimate
                from app.modules.generation.model_catalog import Price

                original_estimate = provider.estimate_cost

                def configured_estimate(req):
                    original_estimate(req)  # Retain protocol-specific request validation.
                    return CostEstimate(
                        points=Price(**config["price"]).quote(req),
                        detail={
                            "pricing": "configured",
                            "message": display("generation.projectPricing"),
                        },
                    )

                provider.estimate_cost = configured_estimate
        return provider
    except KeyError as exc:
        raise CapabilityUnsupported(
            msg("generation.theGeneratedSupplierHasNotYetBeenConnected")
        ) from exc


def _final_prompt(
    db: Session, project_id: uuid.UUID, target_type: str, target_id: uuid.UUID, override: str | None,
    media_type="image", inputs=None,
) -> str:
    from app.modules.generation.jobs import validate_target

    target = validate_target(db, project_id, target_type, target_id)
    if override:
        return override
    if target_type == "shot":
        return shot_service.compose_for_shot(db, target, media_type, inputs=inputs).final_prompt
    if target_type == "asset":
        # 资产概念图:名字 + 视觉身份提示词片段
        from app.models.consistency import VisualIdentity
        from app.models.prompt import PromptFragment

        parts = [target.name, target.summary or ""]
        vi = db.scalar(select(VisualIdentity).where(VisualIdentity.asset_id == target_id))
        if vi is not None and vi.prompt_fragment_id:
            frag = db.get(PromptFragment, vi.prompt_fragment_id)
            if frag and frag.project_id == project_id and not frag.deleted_at:
                parts.append(frag.text)
        return ", ".join(p for p in parts if p and p.strip())
    return ""


def _collect_references(
    db: Session, project_id: uuid.UUID, target_type: str, target_id: uuid.UUID
) -> list[ReferenceImage]:
    """收集目标对象的参考图(目前:资产的 AssetReferenceImage,按 ordinal 排序)。

    只返回 blob_hash + role(轻量);提交前由 _materialize_references 物化为 base64。
    """
    if target_type != "asset":
        return []
    from app.models.asset import AssetReferenceImage

    rows = db.scalars(
        select(AssetReferenceImage)
        .where(AssetReferenceImage.asset_id == target_id)
        .order_by(AssetReferenceImage.ordinal)
    )
    return [ReferenceImage(blob_hash=r.blob_hash, role=r.role) for r in rows]


def _materialize_references(
    db: Session, refs: list[ReferenceImage], *, remote_images=False
) -> list[ReferenceImage]:
    """Batch-verify originals. Audio, video and URL-capable H3 images stay out of memory."""
    from app.models.storage import Blob

    if not refs:
        return []
    blobs = {
        blob.hash: blob
        for blob in db.scalars(select(Blob).where(Blob.hash.in_({r.blob_hash for r in refs})))
    }
    # An image can be used for more than one role. Verify and encode it once.
    images: dict[str, str] = {}
    out: list[ReferenceImage] = []
    for r in refs:
        blob = blobs.get(r.blob_hash)
        if blob is None:
            raise NotFound(msg("generation.theReferenceAssetSSourceFileIsMissing"))
        if r.kind in ("video", "audio") or (remote_images and r.role != "mask"):
            if not blob.mime.startswith(r.kind + "/"):
                raise CapabilityUnsupported(
                    msg("generation.theMaterialTypeDoesNotMatchTheOriginalFileFormat")
                )
            if r.kind == "video" and blob.mime not in {
                "video/mp4",
                "video/webm",
                "video/quicktime",
            }:
                raise CapabilityUnsupported(msg("generation.theReferenceVideoMustBeInMp4WebmOr"))
            if r.kind == "audio" and blob.mime not in {
                "audio/wav",
                "audio/x-wav",
                "audio/mpeg",
                "audio/mp3",
            }:
                raise CapabilityUnsupported(msg("generation.h3Format"))
            out.append(
                r.model_copy(
                    update={
                        "mime": blob.mime,
                        "data_url": None,
                        "duration_ms": blob.duration_ms,
                        "size_bytes": blob.size_bytes,
                        "width": blob.width,
                        "height": blob.height,
                    }
                )
            )
            continue
        if not blob.mime.startswith("image/"):
            raise CapabilityUnsupported(msg('generation.theReferenceImageHasTheWrongFileType'))
        from app.adapters.generation.reference_transport import MAX_IMAGE_BYTES

        if blob.size_bytes > MAX_IMAGE_BYTES:
            raise CapabilityUnsupported(msg('generation.theReferenceImageIsLargerThan50MbPlease'))
        if blob.hash not in images:
            data = cas.read_bytes(blob)
            if hashlib.sha256(data).hexdigest() != blob.hash:
                raise Conflict(msg("generation.referenceChanged"))
            images[blob.hash] = f"data:{blob.mime};base64," + base64.b64encode(data).decode()
            del data
        out.append(
            ReferenceImage(
                blob_hash=r.blob_hash,
                role=r.role,
                mime=blob.mime,
                size_bytes=blob.size_bytes,
                width=blob.width,
                height=blob.height,
                data_url=images[blob.hash],
            )
        )
    return out


def _build_request(
    prompt: str, gen_in: schemas.GenerateIn, references: list[ReferenceImage] | None = None
) -> GenerationRequest:
    return GenerationRequest(
        request_type=gen_in.request_type.value,
        prompt=prompt,
        params=gen_in.params,
        provider_params=gen_in.provider_params,
        count=gen_in.count,
        references=references or [],
    )


# ── 成本预估 ──
def _validated_input(
    data: schemas.GenerateIn, caps: Capabilities, references: list[ReferenceImage]
) -> schemas.GenerateIn:
    params = caps.parameters_for_references(data.provider_params, references)
    data = data.model_copy(update={"provider_params": params})
    if data.request_type.value not in caps.modalities:
        raise CapabilityUnsupported(msg('generation.theSupplierDoesNotSupportThisMediaType'))
    if caps.strict_parameters:
        for name, value in data.provider_params.items():
            allowed = caps.param_schema.get(name, {}).get("enum", [])
            if value not in allowed:
                raise CapabilityUnsupported(
                    msg("generation.theModelDoesNotDeclareSupportForThisParameterOr", name=name)
                )
    if data.request_type.value == "video":
        for name in ("duration", "aspect_ratio", "resolution"):
            if name not in data.provider_params:
                continue
            allowed = caps.param_schema.get(name, {}).get("enum", [])
            if data.provider_params[name] not in allowed:
                raise CapabilityUnsupported(
                    msg("generation.theSupplierDoesNotSupportThisParameterName", name=name)
                )
    return data


def _explicit_references(db, project_id, data, caps, shot, extra):
    """Resolve fixed image roles and their provenance from the same database snapshot."""
    from app.modules.generation.jobs import checked_source

    implicit = (
        shot.selected_generation_id
        if shot and data.request_type == "video" and data.use_references
        and "first_frame" in caps.features and not data.first_frame_id
        and not data.source_generation_id and not (caps.exclusive_frame_references and extra)
        and not any(ref.kind == "image" for ref in extra)
        else None
    )
    ids = {data.source_generation_id, data.first_frame_id, data.last_frame_id, implicit} - {None}
    if not ids:
        return data, [], []
    images = {
        row.id: row for row in db.execute(
            select(
                Generation.id, Generation.project_id, Generation.output_type,
                Generation.output_blob_hash,
                Generation.input_refs["library_origin"].label("origin"),
            ).where(Generation.project_id == project_id, Generation.id.in_(ids))
        )
    }
    if implicit and (frame := images.get(implicit)):
        if frame.output_type == "image" and frame.output_blob_hash:
            data = data.model_copy(update={"first_frame_id": frame.id})
    refs, sources = [], []
    for gen_id, role, feature in (
        (data.source_generation_id, "ref", "img2img"),
        (data.first_frame_id, "first_frame", "first_frame"),
        (data.last_frame_id, "last_frame", "last_frame"),
    ):
        if gen_id is None:
            continue
        # Explicit source images travel as ordinary references, not as masks or frames.
        if feature not in caps.features and not (role == "ref" and "reference" in caps.features):
            raise CapabilityUnsupported(
                msg("generation.supplierDoesNotIndicateSupportForFeature", feature=feature)
            )
        if role != "ref" and data.request_type.value != "video":
            raise CapabilityUnsupported(msg('generation.theFirstAndLastFramesAreOnlyUsedForVideo'))
        g = checked_source(images.get(gen_id), project_id, image_only=True)
        refs.append(ReferenceImage(blob_hash=g.output_blob_hash, role=role))
        sources.append({"generation_id": str(gen_id), "role": role, "library_origin": g.origin})
    return data, refs, sources


def _production_inputs(db, project_id, target_type, target_id, data):
    """Keep the authorized shot for prompt, frame choice and input lineage."""
    from app.modules.shot.inputs import resolved

    shot = shot_service.get(db, project_id, target_id) if target_type == "shot" else None
    inputs = resolved(db, shot) if shot else []
    prompt = _final_prompt(
        db, project_id, target_type, target_id, data.prompt_override, data.request_type, inputs
    )
    if not data.has_source_scope:
        return shot, inputs, prompt, None
    if target_type != "asset":
        raise CapabilityUnsupported(
            msg("generation.specifyingTheSourceRangeIsRequiredWhenGeneratingMaterials")
        )
    from app.models.asset import Asset
    from app.modules.generation.prompt_context import scoped_asset

    source = scoped_asset(db, project_id, db.get(Asset, target_id), data)
    if not data.prompt_override:
        prompt = "\n".join(p for p in [prompt, *source.prompt_parts()] if p)
    return shot, inputs, prompt, source.reference_hashes


def _references(
    db, project_id, target_type, target_id, data, caps, shot, inputs, extra=(), *,
    scoped_hashes=None,
):
    data, fixed, sources = _explicit_references(db, project_id, data, caps, shot, extra)
    explicit = [*extra, *fixed]
    automatic = []
    frame_mode = caps.exclusive_frame_references and any(
        ref.role in ("first_frame", "last_frame") for ref in explicit
    )
    if data.use_references and "reference" in caps.features and not frame_mode:
        if target_type == "shot":
            # Give each visible asset one representative before using spare slots.
            hashes = [h for item in inputs for h in item["hashes"][:1] if h]
            automatic = [ReferenceImage(blob_hash=h, role="ref") for h in dict.fromkeys(hashes)]
        elif scoped_hashes is not None:
            automatic = [ReferenceImage(blob_hash=h, role="ref") for h in scoped_hashes]
        else:
            automatic = _collect_references(db, project_id, target_type, target_id)
    explicit_hashes = {r.blob_hash for r in explicit}
    from app.core.media_limits import GENERATION_REFERENCE_LIMIT

    slots = max(
        0,
        min(
            caps.max_reference_images - sum(r.kind == "image" for r in explicit),
            min(GENERATION_REFERENCE_LIMIT, caps.max_reference_files) - len(explicit),
        ),
    )
    refs = [r for r in automatic if r.blob_hash not in explicit_hashes][:slots] + explicit
    from app.adapters.contracts import reference_error

    if problem := reference_error(refs, caps):
        raise CapabilityUnsupported(problem)
    return data, refs, sources


def estimate(
    db: Session,
    ctx: ProjectContext,
    target_type: str,
    target_id: uuid.UUID,
    gen_in: schemas.GenerateIn,
    *,
    character_preset: dict | None = None,
) -> schemas.EstimateOut:
    # Serialize connection removal with new generation submissions.
    db.scalar(select(Project).where(Project.id == ctx.project.id).with_for_update())
    provider = _provider_instance(db, ctx.project.id, gen_in.provider, user_id=ctx.user.id)
    shot, inputs, prompt, scoped_hashes = _production_inputs(
        db, ctx.project.id, target_type, target_id, gen_in
    )
    from app.modules.identity.preferences import guide

    if gen_in.request_type != "audio":
        prompt = guide(db, ctx.project.id, prompt, "generation")
    from app.modules.skill.service import compose as compose_skills

    if gen_in.request_type != "audio":
        prompt, _ = compose_skills(db, ctx.project.id, gen_in.skills, prompt)
    caps = provider.capabilities()
    gen_in, refs, _ = _references(
        db, ctx.project.id, target_type, target_id, gen_in, caps, shot, inputs,
        scoped_hashes=scoped_hashes,
    )
    prompt, gen_in, sheet = asset_sheets.prepare(db, target_type, target_id, gen_in, caps, prompt, character_preset)
    gen_in = _validated_input(gen_in, caps, refs)
    est = asset_sheets.estimate_cost(provider, _build_request(prompt, gen_in, refs), sheet)
    return schemas.EstimateOut(points=est.points, detail=est.detail)


# ── 提交生成 ──
def _shot_request_key(ctx, shot_id, data, snapshot):
    from app.modules.narrative.tool_tasks import fingerprint

    # Route ordering is sampled for load balancing. Freeze the chosen plan on
    # the original job, but compare the eligible models independently of order.
    content = {
        k: v
        for k, v in snapshot.items()
        if k not in {"reference_origin", "shot_dependencies", "routing"}
    }
    if route := snapshot.get("routing"):
        content["routing"] = {
            "model_id": route["model_id"],
            "revision": route["revision"],
            "profiles": sorted(
                (
                    (r["profile_id"], r["channel_revision"], r["model_profile"])
                    for r in route["candidates"]
                ),
                key=lambda p: p[0],
            ),
        }
    return fingerprint(
        [
            ctx.project.id,
            ctx.user.id,
            shot_id,
            data.provider,
            data.variation_key or data.request_key,
            content,
        ]
    )


def edit_request(db, ctx, source_id, operation, data):
    """Serialize keyed edits before preparing masks, resolving models or reserving credits."""
    if not data.request_key:
        return None, None
    from app.modules.narrative.tool_tasks import fingerprint

    key = fingerprint([ctx.project.id, ctx.user.id, source_id, operation, data.request_key])
    # Concurrent retries wait only for this edit, including while its mask is prepared.
    lock_key = int.from_bytes(bytes.fromhex(key)[:8], "big", signed=True)
    db.execute(select(func.pg_advisory_xact_lock(lock_key)))
    intent = {"key": key, "digest": fingerprint(data.model_dump(mode="json"))}
    existing = db.scalar(
        select(GenerationJob).where(
            GenerationJob.shot_input_key == key,
            GenerationJob.input_snapshot["retry_of"].astext.is_(None),
        )
    )
    if existing and (existing.input_snapshot or {}).get("edit_request") != intent:
        raise Conflict(msg("harness.theSystemRequestIdentifierHasBeenUsedForDifferentGeneration"))
    return existing, intent


def frozen_prompt(prompt, project_guidance):
    if not project_guidance:
        return prompt
    return "【项目创作偏好】\n" + project_guidance + "\n\n【本次要求】\n" + (prompt or "")


@dataclass(frozen=True)
class SubmissionPlan:
    job: GenerationJob
    reused: bool
    inputs: list = field(default_factory=list)
    caps: Capabilities | None = None


def submit(
    db: Session,
    ctx: ProjectContext,
    target_type: str,
    target_id: uuid.UUID,
    gen_in: schemas.GenerateIn,
    *,
    mask: ReferenceImage | None = None,
    character_preset: dict | None = None,
    extra_references: list[ReferenceImage] | None = None,
    defer_dispatch: bool = False,
    execution_origin: dict | None = None,
    skill_snapshot: list | None = None,
    project_guidance: str | None = None,
    reuse_shot: bool = False,
    edit_intent: dict | None = None,
) -> GenerationJob:
    plan = plan_submission(
        db, ctx, target_type, target_id, gen_in,
        mask=mask, character_preset=character_preset, extra_references=extra_references,
        execution_origin=execution_origin, skill_snapshot=skill_snapshot,
        project_guidance=project_guidance, reuse_shot=reuse_shot, edit_intent=edit_intent,
    )
    return persist_submission(db, ctx, plan, defer_dispatch=defer_dispatch)


def plan_submission(
    db: Session,
    ctx: ProjectContext,
    target_type: str,
    target_id: uuid.UUID,
    gen_in: schemas.GenerateIn,
    *,
    mask: ReferenceImage | None = None,
    character_preset: dict | None = None,
    extra_references: list[ReferenceImage] | None = None,
    execution_origin: dict | None = None,
    skill_snapshot: list | None = None,
    project_guidance: str | None = None,
    reuse_shot: bool = False,
    edit_intent: dict | None = None,
) -> SubmissionPlan:
    """Freeze provider inputs and resolve reuse without reserving funds or creating a job."""
    # Serialize connection removal with new generation submissions.
    db.scalar(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
    client_request = None
    if reuse_shot and gen_in.request_key:
        client_request = gen_in.model_dump(mode="json")
        existing = db.scalar(
            select(GenerationJob).where(
                GenerationJob.project_id == ctx.project.id,
                GenerationJob.created_by == ctx.user.id,
                GenerationJob.target_type == target_type,
                GenerationJob.target_id == target_id,
                GenerationJob.input_snapshot["client_request"]["request_key"].astext
                == str(gen_in.request_key),
                GenerationJob.input_snapshot["retry_of"].astext.is_(None),
            )
        )
        if existing:
            if existing.input_snapshot["client_request"] != client_request:
                raise Conflict(
                    msg("harness.theSystemRequestIdentifierHasBeenUsedForDifferentGeneration")
                )
            return SubmissionPlan(existing, True)
    provider = _provider_instance(db, ctx.project.id, gen_in.provider, user_id=ctx.user.id)
    caps = provider.capabilities()
    if mask and (
        "inpaint" not in caps.features or gen_in.request_type != "image" or gen_in.count != 1
    ):
        raise CapabilityUnsupported(
            msg("generation.theSupplierDidNotIndicateSupportForPartialRedrawing")
        )
    if gen_in.request_type.value not in caps.modalities:
        raise CapabilityUnsupported(
            msg(
                "generation.supplierProviderDoesNotSupportValue",
                provider=gen_in.provider,
                value=gen_in.request_type.value,
            ),
            {"modalities": list(caps.modalities)},
        )
    shot, inputs, prompt, scoped_hashes = _production_inputs(
        db, ctx.project.id, target_type, target_id, gen_in
    )
    original_prompt = prompt
    from app.modules.identity.preferences import guide

    if gen_in.request_type == "audio":
        skill_snapshot = []
    elif project_guidance is None:
        prompt = guide(db, ctx.project.id, prompt, "generation")
    else:
        prompt = frozen_prompt(prompt, project_guidance)
    from app.modules.skill.service import compose as compose_skills

    if skill_snapshot is None:
        prompt, used_skills = compose_skills(db, ctx.project.id, gen_in.skills, prompt, actor_id=ctx.user.id)
    else:
        from app.modules.skill.service import compose_documents

        prompt, used_skills = compose_documents(skill_snapshot, prompt)

    gen_in, refs, sources = _references(
        db, ctx.project.id, target_type, target_id, gen_in, caps, shot, inputs,
        extra_references or [], scoped_hashes=scoped_hashes,
    )
    if mask and (
        len(refs) != 1 or refs[0].kind != "image" or refs[0].role not in {"reference", "ref"}
        or not (gen_in.source_generation_id or extra_references)
    ):
        raise CapabilityUnsupported(msg("mask.imageRequired"))
    sheet = None
    if mask is None:
        prompt, gen_in, sheet = asset_sheets.prepare(db, target_type, target_id, gen_in, caps, prompt, character_preset)
    gen_in = _validated_input(gen_in, caps, refs)
    req = _build_request(prompt, gen_in, refs)
    req.mask = mask
    est = asset_sheets.estimate_cost(provider, req, sheet)

    from app.modules.media.generation_reference import public_base

    job = GenerationJob(
        project_id=ctx.project.id,
        target_type=target_type,
        target_id=target_id,
        provider=gen_in.provider,
        request_type=gen_in.request_type,
        status=JobStatus.pending,
        params=gen_in.params,
        estimated_cost=est.points,
        created_by=ctx.user.id,
        input_snapshot={
            **({"client_request": client_request} if client_request else {}),
            **model_snapshot(db, ctx.project.id, gen_in.provider),
            "reference_origin": public_base(),
            **(provider.snapshot() if hasattr(provider, "snapshot") else {}),
            **({"canvas_origin": execution_origin} if execution_origin else {}),
            "prompt": prompt,
            "skills": used_skills,
            "original_prompt": original_prompt,
            **({"asset_sheet": sheet} if sheet else {}),
            "request_type": gen_in.request_type.value,
            "params": gen_in.params,
            "provider_params": req.provider_params,
            "count": gen_in.count,
            "references": [
                {"blob_hash": r.blob_hash, "role": r.role, "kind": r.kind} for r in refs
            ],
            "source_generation_id": str(gen_in.source_generation_id)
            if gen_in.source_generation_id
            else None,
            "first_frame_id": str(gen_in.first_frame_id) if gen_in.first_frame_id else None,
            "last_frame_id": str(gen_in.last_frame_id) if gen_in.last_frame_id else None,
            "reference_sources": sources,
            **(
                {
                    "operation": "character",
                    "character_preset": character_preset,
                    "source_generation_id": str(gen_in.source_generation_id),
                }
                if character_preset
                else {}
            ),
            **(
                {
                    "mask": {"blob_hash": mask.blob_hash, "role": "mask"},
                    "operation": "inpaint",
                    "edit_source_id": (
                        str(gen_in.source_generation_id) if gen_in.source_generation_id else None
                    ),
                }
                if mask
                else {}
            ),
        },
    )
    if target_type == "shot":
        from app.modules.shot.inputs import dependencies

        job.input_snapshot["shot_dependencies"] = dependencies(
            inputs, refs, not (gen_in.prompt_override or shot.prompt_override)
        )
        job.input_snapshot["scene_id"] = str(shot.scene_id)
        from app.modules.narrative.script_sources import generation_source
        if source_revision := generation_source(db, shot.id):
            job.input_snapshot["script_source_revision"] = source_revision
        if not (gen_in.prompt_override or shot.prompt_override) and (shot.storyboard or {}).get(
            "inherit_scene", True
        ):
            job.input_snapshot["scene_visual_source"] = str(shot.scene_id)
    if edit_intent:
        job.shot_input_key = edit_intent["key"]
        job.input_snapshot = {**job.input_snapshot, "edit_request": edit_intent}
    if reuse_shot:
        key = _shot_request_key(ctx, target_id, gen_in, job.input_snapshot)
        previous = db.scalar(
            select(GenerationJob)
            .where(GenerationJob.shot_input_key == key)
            .order_by(GenerationJob.created_at.desc(), GenerationJob.id)
            .limit(1)
        )
        if previous:
            return SubmissionPlan(previous, True, inputs, caps)
        if (
            target_type == "shot"
            and "endpoint_hash" in job.input_snapshot
            and not gen_in.request_key
        ):
            legacy = {k: v for k, v in job.input_snapshot.items() if k != "endpoint_hash"}
            old_key = _shot_request_key(ctx, target_id, gen_in, legacy)
            previous = db.scalar(
                select(GenerationJob)
                .where(GenerationJob.shot_input_key == old_key)
                .order_by(GenerationJob.created_at.desc(), GenerationJob.id)
                .limit(1)
            )
            if previous:
                return SubmissionPlan(previous, True, inputs, caps)
        job.shot_input_key = key
    return SubmissionPlan(job, False, inputs, caps)


def persist_submission(
    db: Session, ctx: ProjectContext, plan: SubmissionPlan, *, defer_dispatch: bool
) -> GenerationJob:
    """Reserve and queue the exact plan inspected under the project lock."""
    from app.modules.generation.jobs import reserve_check

    job = plan.job
    if plan.reused:
        return job
    reserve_check(db, ctx.project.id, job.estimated_cost, user_id=ctx.user.id)
    db.add(job)
    db.flush()
    from app.modules.generation.billing import prepare as prepare_billing

    prepare_billing(db, job)
    from app.modules.engineering import delivery

    if defer_dispatch and delivery.eligible(job):
        delivery.enqueue(db, job)
    audit.record(
        db,
        action="generation.submit",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type=job.target_type,
        target_id=job.target_id,
        detail={"job": str(job.id), "est": job.estimated_cost},
    )

    from app.modules.generation.jobs import dispatch

    return job if defer_dispatch else dispatch(db, job)


# ── 任务执行(溯源核心) ──
def run_job(db: Session, job_id: uuid.UUID, *, receipt_only: bool = False) -> None:
    from app.modules.generation.jobs import execute

    execute(db, job_id, receipt_only=receipt_only)


# ── 变体 ──
def list_generations(
    db: Session, project_id: uuid.UUID, target_type: str, target_id: uuid.UUID
) -> list[Generation]:
    return list(
        db.scalars(
            select(Generation)
            .where(
                Generation.project_id == project_id,
                Generation.target_type == target_type,
                Generation.target_id == target_id,
            )
            .order_by(Generation.created_at.desc(), Generation.id.desc())
        )
    )


def get_job(db: Session, project_id: uuid.UUID, job_id: uuid.UUID) -> GenerationJob:
    j = db.get(GenerationJob, job_id)
    if j is None or j.project_id != project_id:
        raise NotFound(msg('generation.taskNotFound'))
    return j


def describe_job(db: Session, job: GenerationJob, *, reservations=None) -> schemas.JobOut:
    from app.modules.generation.billing import credits_for_job

    result = schemas.JobOut.model_validate(job)
    result.error = job_error_text(job)
    result.credit_reservation = credits_for_job(db, job, reservations=reservations)
    return result


def patch_generation(
    db: Session, project_id: uuid.UUID, gen_id: uuid.UUID, data: schemas.RatePatch
) -> Generation:
    g = db.get(Generation, gen_id)
    if g is None or g.project_id != project_id:
        raise NotFound(msg('generation.recordDoesNotExist'))
    if data.rating is not None:
        g.rating = data.rating
    if data.is_favorite is not None:
        g.is_favorite = data.is_favorite
    db.flush()
    return g


def select_variant(db: Session, ctx: ProjectContext, gen_id: uuid.UUID) -> Generation:
    from app.modules.generation import adoption, jobs

    return adoption.select_output(db, ctx, jobs.source(db, ctx.project.id, gen_id))
