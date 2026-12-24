"""Project-scoped channels and model profiles, reusing stable provider/job identities."""

import copy
import hashlib
import uuid
from types import SimpleNamespace
from typing import Literal
from urllib.parse import urlsplit

import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy import and_, func, or_, select, update

from app.adapters.generation import MEDIA_ADAPTERS, ark_models, video_specs
from app.adapters.generation.litellm_media import SDK_PROVIDERS
from app.core import audit
from app.core.crypto import encrypt
from app.core.errors import CapabilityUnsupported, Conflict, NotFound, ProviderError
from app.core.localization import display, label_ref, msg, render_labels
from app.models.generation import CreativeModel, GenerationJob, ModelChannel, ProviderConfig
from app.modules.generation import minimax_models, model_capabilities
from app.modules.generation.model_access import Audience, audience_value
from app.modules.generation.model_catalog import Price
from app.modules.generation.model_scope import lock_model_scope
from app.modules.harness.kernel_modalities import InputCapabilities

MEDIA_BRANDS = {
    "google": "Google Gemini",
    "elevenlabs": "ElevenLabs",
    "stepfun": label_ref("generation.stepfun"),
    "sonilo": "Sonilo",
    "atlas": "Atlas Cloud",
    "mureka": "Mureka",
    "hunyuan": label_ref('generation.hunyuan'),
    "happywan": "HappyWan",
    "muse": "Muse",
    "xai": "xAI",
    "minimax": "MiniMax",
    "zhipu": label_ref('generation.zhipu'),
    "wavespeed": "WaveSpeed",
    "kling": label_ref('generation.kling'),
    "heygen": "HeyGen",
    "vidu": "Vidu",
    "bfl": "Black Forest Labs",
    "bailian": label_ref('generation.bailian'),
    "openrouter": "OpenRouter",
}

PROTOCOLS = {
    **{
        adapter.name: {
            "name": label_ref(
                {"image": "generation.mediaImage", "video": "generation.mediaVideo", "music": "generation.mediaMusic", "speech": "generation.mediaSpeech", "sfx": "generation.mediaSfx"}[adapter.name.rsplit("_", 1)[1]],
                brand=MEDIA_BRANDS[adapter.name.rsplit("_", 1)[0]],
            ),
            "types": [adapter.modality],
            "parameter_keys": sorted(adapter.allowed_parameters),
            "max_refs": adapter.max_refs,
        }
        for adapter in MEDIA_ADAPTERS
    },
    "litellm": {
        "name": label_ref("generation.litellmMultiSupplierSdk"),
        "types": ["image", "video"],
        "sdk_providers": SDK_PROVIDERS,
    },
    "gpt_image": {"name": label_ref("generation.openaiImagesCompatible"), "types": ["image"]},
    "openai_video": {"name": label_ref("generation.openaiVideosCompatible"), "types": ["video"]},
    "video_v1": {
        "name": label_ref("generation.videoV1JsonTextReferenceImages"),
        "types": ["video"],
    },
    "ark_image": {"name": label_ref("generation.volcanicArkImage"), "types": ["image"]},
    "ark_video": {"name": label_ref("generation.volcanicArkVideo"), "types": ["video"]},
    "minimax_video": {"name": label_ref("generation.minimaxSeaflowerVideo"), "types": ["video"]},
    minimax_models.H3_PROTOCOL: {
        "name": label_ref("generation.minimaxH3Video"),
        "types": ["video"],
        "parameter_keys": ["duration", "resolution", "aspect_ratio"],
        "max_refs": minimax_models.H3_IMAGES,
    },
    "cloud_llm": {
        "name": label_ref("generation.textModelLitellmCompatibleWithOpenai"),
        "types": ["text"],
        "sdk_providers": SDK_PROVIDERS,
    },
    "jimeng": {"name": label_ref("generation.oldCustomSubmitStatus"), "types": ["image", "video"]},
    "mock": {"name": label_ref("generation.offlineTesting"), "types": ["image", "video"]},
}


class ChannelIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=100)
    endpoint: str = Field(default="", max_length=512)
    token: str | None = Field(default=None, max_length=8192)
    provider_template_id: str | None = Field(
        default=None, max_length=80, pattern=r"^[a-z0-9][a-z0-9_-]*$"
    )
    clear_token: bool = False
    enabled: bool = True
    revision: int | None = None
    request_id: uuid.UUID | None = None

    @field_validator("endpoint")
    @classmethod
    def endpoint_url(cls, value):
        if not value:
            return value
        u = urlsplit(value)
        if (
            u.scheme not in ("http", "https")
            or not u.hostname
            or u.username
            or u.password
            or u.query
            or u.fragment
        ):
            raise ValueError(display('generation.theServiceAddressMustBeAnHttpSBase'))
        return value.rstrip("/")

    @model_validator(mode="after")
    def credential_action(self):
        if self.provider_template_id == "happywan" and self.endpoint:
            host = urlsplit(self.endpoint).hostname or ""
            if (
                host.endswith(".aliyuncs.com")
                and video_specs.endpoint_provider(self.endpoint) != "happywan"
            ):
                raise ValueError(
                    display('generation.happywanRequiresADedicatedDomainNameForTheBailian')
                )
        if self.token and self.clear_token:
            raise ValueError(
                display("generation.theReplacementAndKeyRemovalCannotBePerformedSimultaneously")
            )
        return self


class ResetConnectionIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(ge=1)
    target: Literal["connection", "credential", "endpoint"] = "connection"
    # None keeps the models. A list confirms exactly which models may be removed.
    remove_model_ids: set[str] | None = None

    @model_validator(mode="after")
    def field_scope(self):
        if self.target != "connection" and self.remove_model_ids is not None:
            raise ValueError(display('generation.theModelCanOnlyBeClearedWhenTheEntire'))
        return self


class ModelIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=100)
    model: str = Field(min_length=1, max_length=128)
    protocol: str = Field(min_length=1, max_length=64)
    sdk_provider: str = Field(default="openai", max_length=40)
    modality: Literal["image", "video", "text", "audio"]
    enabled: bool = True
    is_default: bool = False
    audience: Audience | None = None
    revision: int | None = None
    request_id: uuid.UUID | None = None
    input_capabilities: InputCapabilities | None = None
    workspace_id: str | None = Field(default=None, pattern=r"^[a-z0-9][a-z0-9-]{0,62}$")
    max_reference_images: int = Field(default=0, ge=0, le=16)
    max_reference_videos: int = Field(default=0, ge=0, le=10)
    max_reference_audios: int = Field(default=0, ge=0, le=minimax_models.H3_AUDIOS)
    mask_editing: bool = False
    max_video_seconds: float = Field(default=10, ge=1, le=120, allow_inf_nan=False)
    parameters: dict[str, list[str | int]] = Field(default_factory=dict)
    # Older editors echo public model fields on PUT. This read-only field is never saved.
    configured_parameters: dict[str, list[str | int]] | None = Field(default=None, exclude=True)
    price: Price = Field(default_factory=Price)

    @model_validator(mode="after")
    def supported(self):
        if self.workspace_id and self.protocol != "happywan_video":
            raise ValueError(render_labels(msg("generation.happywanWorkspaceOnly")))
        if self.protocol not in PROTOCOLS:
            raise ValueError(display('generation.doNotAccessThisProtocol'))
        if self.protocol in ("litellm", "cloud_llm"):
            if self.sdk_provider not in SDK_PROVIDERS.get(self.modality, ()):
                raise ValueError(
                    display("generation.theSelectedSupplierDoesNotSupportTheIntegrationWith")
                )
        elif self.sdk_provider != "openai":
            raise ValueError(display('generation.onlyTheSdkIntegrationMethodAllowsForSettingThe'))
        if self.protocol == "litellm":
            if self.modality == "video" and self.max_reference_images > 1:
                raise ValueError(
                    display("generation.theCurrentSdkVideoIntegrationSupportsAMaximumOf")
                )
            if self.mask_editing and self.sdk_provider != "openai":
                raise ValueError(
                    display("generation.onlyOpenaiSdkImageMaskEditingIsCurrentlyAvailable")
                )

        if self.input_capabilities is not None and self.modality != "text":
            raise ValueError(display('generation.inputUnderstandingAbilityIsOnlyUsedForTextModels'))
        images, videos, _ = model_capabilities.route_limits(
            self.protocol, self.model, self.modality
        )
        if self.max_reference_audios and self.protocol != minimax_models.H3_PROTOCOL:
            raise ValueError(display("generation.noAudioReferences"))
        if self.max_reference_videos > videos:
            raise ValueError(
                display("generation.thisInterfaceSupportsUpToVideosReferenceVideos", videos=videos)
            )
        if self.price.mode == "per_second" and self.modality != "video":
            raise ValueError(display('generation.pricingPerSecondIsUsedOnlyForVideos'))
        if self.modality == "text" and self.price.mode != "unconfigured":
            raise ValueError(display('generation.theTextPricingHasNotBeenIntegratedYet'))
        if self.is_default and self.modality != "text":
            raise ValueError(display('generation.theCurrentDefaultModelIsUsedForTextCreation'))
        if self.modality not in PROTOCOLS[self.protocol]["types"]:
            raise ValueError(display('generation.theProtocolDoesNotSupportTheSelectedModelType'))
        if self.mask_editing and (
            self.protocol not in ("gpt_image", "litellm")
            or self.modality != "image"
            or not self.max_reference_images
        ):
            raise ValueError(display('generation.maskEditingNeedsToSupportTheImagesProtocolFor'))
        if self.protocol == "openai_video" and self.max_reference_images > 1:
            raise ValueError(
                display("generation.theVideosProtocolOnlyAcceptsOneStartingReferenceDrawing")
            )
        if self.protocol == "video_v1" and self.max_reference_images > 14:
            raise ValueError(display('generation.theMaximumNumberOfReferenceImagesForVideoV'))
        if self.protocol == "video_v1" and not self.parameters.get("duration"):
            raise ValueError(display('generation.videoV1MustHaveADurationConfigurationOption'))
        if self.max_reference_images > images:
            raise ValueError(display('generation.theImageExceedsTheRangeSupportedByThisInterface'))
        if self.modality == "text" and (self.parameters or self.max_reference_images):
            raise ValueError(display('generation.theTextModelDoesNotUseGenerationParametersOr'))
        allowed = (
            {"size", "quality"}
            if self.modality == "image"
            else {"duration", "size", "aspect_ratio", "resolution"}
        )
        if self.protocol == "openai_video" or (
            self.protocol == "litellm" and self.modality == "video"
        ):
            allowed = {"duration", "size"}
        if self.protocol == "ark_image":
            allowed = {"size"}
        if self.protocol in ("ark_video", "video_v1"):
            allowed = {"duration", "resolution", "aspect_ratio"}
        if self.protocol == "minimax_video":
            allowed = {"duration", "resolution"}
        allowed = set(PROTOCOLS[self.protocol].get("parameter_keys", allowed))
        if set(self.parameters) - allowed:
            raise ValueError(display('generation.theParametersNotSupportedByTheCurrentProtocolAre'))
        for key, values in self.parameters.items():
            extended_durations = key == "duration" and self.protocol in (
                "happywan_video", "muse_video",
            )
            limit = 120 if extended_durations else 30
            if not values or len(values) > limit or any(len(str(v)) > 80 for v in values):
                raise ValueError(
                    display(
                        "generation.theParameterValue1MustBeReplacedWith1", value1=key, limit=limit
                    )
                )
            if key == "duration" and any(
                not str(v).isdigit() or not 0 < int(v) <= self.max_video_seconds for v in values
            ):
                raise ValueError(display('generation.theDurationOptionMustBeAPositiveIntegerAnd'))
            if key == "duration":
                self.parameters[key] = [int(v) for v in values]
        return self


def channel(db, project_id, channel_id, lock=False):
    row = db.scalar(
        select(ModelChannel)
        .where(ModelChannel.id == channel_id, ModelChannel.project_id == project_id)
        .with_for_update()
        if lock
        else select(ModelChannel).where(
            ModelChannel.id == channel_id, ModelChannel.project_id == project_id
        )
    )
    if not row:
        raise NotFound(msg('generation.theChannelDoesNotExist'))
    return row


def profile(db, project_id, model_id):
    row = db.scalar(
        select(ProviderConfig)
        .where(ProviderConfig.id == model_id, ProviderConfig.project_id == project_id)
        .with_for_update()
    )
    if not row or not row.config.get("channel_id"):
        raise NotFound(msg('generation.theModelDoesNotExist'))
    return row


def catalog_modality(kind, name, config, capabilities):
    """Legacy connections predate the modality field, even after channel import."""
    if kind == "llm":
        return "text"
    if config.get("modality") in ("image", "video", "audio"):
        return config["modality"]
    types = PROTOCOLS.get(config.get("protocol") or name, {}).get("types", [])
    if len(types) == 1:
        return types[0]
    supported = (capabilities or {}).get("modalities")
    if isinstance(supported, list) and len(supported) == 1 and supported[0] in (
        "image", "video", "audio"
    ):
        return supported[0]
    return None  # Older multi-output connections must retain all their picker modes.


def profile_modality(row):
    # Personal service views carry the explicit modality, but no legacy capabilities.
    return catalog_modality(
        row.kind, row.provider_name, row.config, getattr(row, "capabilities", None)
    ) or "image"


def video_profile(config, endpoint):
    if config.get("protocol") == "ark_video":
        return ark_models.video_profile(config, endpoint)
    if config.get("protocol") in ("hunyuan_video", "happywan_video"):
        return video_specs.video_profile(config, endpoint)
    return minimax_models.video_profile(config, endpoint)


def public_model(row, endpoint=None):
    config = row.config or {}
    c = video_profile(config, endpoint)
    return {
        "id": row.id,
        "provider_name": row.provider_name,
        "workspace_id": c.get("workspace_id"),
        "name": c.get("display_name", row.provider_name),
        "model": c.get("model", ""),
        "protocol": c.get("protocol", row.provider_name),
        "sdk_provider": c.get("sdk_provider", "openai"),
        "modality": profile_modality(row),
        "enabled": row.enabled,
        "is_default": bool(c.get("is_default")),
        "revision": c.get("revision", 1),
        "input_capabilities": c.get("input_capabilities", InputCapabilities().model_dump()),
        "max_reference_images": c.get("max_reference_images", 0),
        "max_reference_videos": c.get("max_reference_videos", 0),
        "max_reference_audios": c.get("max_reference_audios", 0),
        "mask_editing": c.get("mask_editing", False),
        "max_video_seconds": c.get("max_video_seconds", 10),
        "parameters": {k: v.get("enum", []) for k, v in c.get("param_schema", {}).items()},
        "configured_parameters": {
            k: v.get("enum", []) for k, v in config.get("param_schema", {}).items()
        },
        "price": c.get("price", {"mode": "unconfigured", "amount": "0"}),
    }


def catalog(db, project_id):
    from app.modules.generation import presets

    defaults = template_endpoints(db)
    models = list(
        db.scalars(
            select(ProviderConfig)
            .where(ProviderConfig.project_id == project_id)
            .order_by(ProviderConfig.created_at)
        )
    )
    rows = list(
        db.scalars(
            select(ModelChannel)
            .where(ModelChannel.project_id == project_id)
            .order_by(ModelChannel.created_at)
        )
    )
    grouped = {}
    for model in models:
        grouped.setdefault(model.config.get("channel_id"), []).append(model)
    return {
        "channels": [
            {
                "id": r.id,
                "name": r.name,
                "endpoint": r.endpoint,
                "provider_template_id": r.provider_template_id,
                "default_endpoint": defaults.get(r.provider_template_id, ""),
                "official_video_route": model_capabilities.official_video_route(r),
                "known_outputs": minimax_models.MODEL_OUTPUTS
                if r.provider_template_id == "minimax"
                else {},
                "enabled": r.enabled,
                "has_token": bool(r.credentials_encrypted),
                "revision": r.revision,
                "models": [
                    public_model(p, r.endpoint)
                    for p in grouped.get(str(r.id), ())
                ],
            }
            for r in rows
        ],
        "legacy_count": sum(
            not p.config.get("channel_id") and p.provider_name in PROTOCOLS for p in models
        ),
        "protocols": render_labels(PROTOCOLS),
        "suggestions": presets.suggestions(),
    }


def require_matching_credential_origin(ch, data):
    if ch and ch.credentials_encrypted and not data.token and not data.clear_token:
        old, new = urlsplit(ch.endpoint), urlsplit(data.endpoint)
        if (old.scheme, old.netloc.lower()) != (new.scheme, new.netloc.lower()):
            raise CapabilityUnsupported(
                msg("generation.afterSwitchingTheDomainNameOrProtocolOfThe")
            )


def save_channel(db, ctx, data, channel_id=None):
    # Serialize creates and defaults within a project; request identities make retries safe.
    lock_model_scope(db, ctx.project.id)
    if channel_id:
        row = channel(db, ctx.project.id, channel_id, True)
        if data.revision != row.revision:
            raise Conflict(msg('generation.theChannelHasBeenModifiedPleaseCloseTheEditor'))
        row.revision += 1
    else:
        if data.request_id:
            existing = db.get(ModelChannel, data.request_id)
            if existing:
                if existing.project_id != ctx.project.id:
                    raise Conflict(
                        msg("generation.createdIdentifierHasBeenUsedPleaseCreateItAgain")
                    )
                return existing
        row = ModelChannel(id=data.request_id or uuid.uuid4(), project_id=ctx.project.id)
        db.add(row)
    require_matching_credential_origin(row, data)
    if (
        row.endpoint != data.endpoint
        or data.token
        or data.clear_token
        or (
            "provider_template_id" in data.model_fields_set
            and row.provider_template_id != data.provider_template_id
        )
    ):
        row.directory_capabilities = {}
    row.name, row.endpoint, row.enabled = data.name, data.endpoint, data.enabled
    if "provider_template_id" in data.model_fields_set:
        row.provider_template_id = data.provider_template_id
    if data.clear_token:
        row.credentials_encrypted = None
    elif data.token:
        row.credentials_encrypted = encrypt(data.token)
    db.flush()
    audit.record(
        db,
        action="model_channel.save",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="model_channel",
        target_id=row.id,
        detail={
            "enabled": row.enabled,
            "revision": row.revision,
            "credential_changed": bool(data.token or data.clear_token),
        },
    )
    return row


def validate_model_output(data, template_id):
    from app.adapters.generation.audio import AUDIO_ADAPTERS, AUDIO_LABELS

    for adapter in AUDIO_ADAPTERS:
        vendor, kind = adapter.name.split("_")
        if (
            data.enabled
            and template_id == vendor
            and data.model in adapter.models
            and data.protocol != adapter.name
        ):
            raise CapabilityUnsupported(msg("generation.requiredAudioProtocol", model=data.model, kind=AUDIO_LABELS[kind]))
    expected = minimax_models.expected_output(
        data.model, template_id=template_id, protocol=data.protocol
    )
    if expected and data.enabled and data.modality != expected:
        purpose = {
            "text": display("generation.textAndUnderstanding"),
            "image": display("generation.imageGeneration"),
            "video": display("generation.videoGeneration"),
        }[expected]
        raise CapabilityUnsupported(
            msg(
                "generation.modelBelongsToThePurposePleaseCorrectThePurpose",
                model=data.model,
                purpose=purpose,
            )
        )


def validate_video_route(channel, model, protocol, sdk_provider="openai"):
    route = model_capabilities.official_video_route(channel)
    if not route:
        return
    expected = route["models"].get(model, route["protocol"])
    if protocol != expected or sdk_provider != route["sdk_provider"]:
        raise CapabilityUnsupported(msg("generation.officialProtocolMismatch"))


def apply_model_facts(channel, data, *, creating):
    if data.modality == "video":
        protocol = minimax_models.video_protocol(channel.endpoint, data.model, data.protocol)
        if protocol != data.protocol:
            data = data.model_copy(update={"protocol": protocol})
        if data.enabled:
            validate_video_route(channel, data.model, protocol, data.sdk_provider)
    if not data.enabled:
        return data
    if (
        data.protocol == "happywan_video"
        and channel.endpoint.rstrip("/") in video_specs.DASHSCOPE_REGIONS
        and not data.workspace_id
    ):
        raise CapabilityUnsupported(msg("generation.bailianWorkspaceRequired"))
    facts = model_capabilities.guide(
        channel, data.model, data.modality, data.protocol, data.sdk_provider
    )
    if (
        data.protocol == minimax_models.H3_PROTOCOL
        and "max_reference_audios" not in data.model_fields_set
    ):
        data = data.model_copy(update={"max_reference_audios": facts["suggested_audios"]})
    if creating:
        defaults = {}
        if data.modality != "text":
            if (
                data.protocol
                in ("ark_video", "hunyuan_video", "happywan_video", minimax_models.H3_PROTOCOL)
                and facts.get("inherits_output_parameters")
                and "max_video_seconds" not in data.model_fields_set
            ):
                defaults["max_video_seconds"] = facts["max_output_seconds"]
            for unit in ("images", "videos"):
                field = "max_reference_" + unit
                if field not in data.model_fields_set:
                    defaults[field] = facts["suggested_" + unit]
        elif "input_capabilities" not in data.model_fields_set:
            kinds = ["text"]
            images = facts["suggested_images"]
            if images:
                kinds.append("image")
            audio = "audio" in facts.get("inputs", []) and data.protocol == "cloud_llm"
            if audio:
                kinds.append("audio")
            defaults["input_capabilities"] = InputCapabilities(
                modalities=kinds,
                max_images=images,
                max_audio_clips=int(audio),
                max_audio_seconds=15 if audio else 0,
            )
        data = data.model_copy(update=defaults)
    if data.protocol in (
        "ark_video",
        "hunyuan_video",
        "happywan_video",
        minimax_models.H3_PROTOCOL,
    ) and facts.get("inherits_output_parameters"):
        durations = facts["parameters"]["duration"]
        if not min(durations) <= data.max_video_seconds <= max(durations):
            raise CapabilityUnsupported(
                msg(
                    "generation.theMaximumDurationForThisModelMustBeBetweenValue",
                    value=min(durations),
                    value2=max(durations),
                )
            )
        for key, values in data.parameters.items():
            if any(v not in facts["parameters"].get(key, []) for v in values):
                raise CapabilityUnsupported(
                    msg("generation.thisModelDoesNotSupportTheSelectedValueOption", value=key)
                )
        if data.protocol == minimax_models.H3_PROTOCOL and set(
            data.parameters.get("aspect_ratio", [])
        ) == {"adaptive"}:
            raise CapabilityUnsupported(msg("generation.h3TextRatio"))
    if (
        facts.get("outputs_source") in ("directory", "documentation")
        and data.modality not in facts["outputs"]
    ):
        raise CapabilityUnsupported(
            msg("generation.thisModelSInformationDoesNotIncludeTheSelectedChannels")
        )
    if (
        data.max_reference_images > facts["limit_images"]
        or data.max_reference_videos > facts["limit_videos"]
        or data.max_reference_audios > facts.get("limit_audios", 0)
    ):
        raise CapabilityUnsupported(
            msg("generation.theNumberOfSelectedReferenceMaterialsExceedsTheMaximum")
        )
    if data.input_capabilities and facts.get("inputs_source") in ("directory", "documentation"):
        if data.input_capabilities.max_images > facts["limit_images"]:
            raise CapabilityUnsupported(
                msg("generation.theNumberOfImageUnderstandingTasksExceedsTheMaximum")
            )
        if set(data.input_capabilities.modalities) - set(facts["inputs"]):
            raise CapabilityUnsupported(
                msg("generation.thisModelSInformationDoesNotIncludeTheSelected")
            )
    return data


def _model_key(row):
    return (row.config.get("model") or "").strip(), profile_modality(row)


def save_models(db, ctx, channel_id, models, *, model_id=None):
    """One locked channel and one prefetched set of collisions for an atomic batch."""
    lock_model_scope(db, ctx.project.id)
    ch = channel(db, ctx.project.id, channel_id, True)
    edit = profile(db, ctx.project.id, model_id) if model_id else None
    if edit is not None:
        if edit.config["channel_id"] != str(ch.id):
            raise NotFound(msg("generation.theModelDoesNotBelongToThisChannel"))
        if len(models) != 1 or models[0].revision != edit.config.get("revision", 1):
            raise Conflict(msg("generation.theModelHasBeenModifiedPleaseCloseTheEditor"))
    request_ids = {m.request_id for m in models if m.request_id and not model_id}
    terms = [
        and_(
            ProviderConfig.project_id == ctx.project.id,
            ProviderConfig.config["channel_id"].astext == str(ch.id),
            func.btrim(ProviderConfig.config["model"].astext).in_({m.model for m in models}),
        )
    ]
    if request_ids:
        terms.append(ProviderConfig.id.in_(request_ids))
    if any(m.is_default for m in models):
        terms.append(and_(
            ProviderConfig.project_id == ctx.project.id,
            ProviderConfig.config["is_default"].as_boolean().is_(True),
        ))
    existing = list(db.scalars(select(ProviderConfig).where(or_(*terms))))
    assigned = {row.id: row for row in existing if row.id in request_ids}
    used = {
        _model_key(row) for row in existing
        if row.project_id == ctx.project.id and row.config.get("channel_id") == str(ch.id)
    }
    defaults = [
        row for row in existing
        if row.project_id == ctx.project.id and row.config.get("is_default")
    ]
    routed_defaults = None
    result = []
    for data in models:
        if data.protocol != "mock" and not ch.endpoint:
            raise CapabilityUnsupported(
                msg("generation.pleaseFillInTheServiceAddressForTheChannel")
            )
        old = assigned.get(data.request_id)
        if old is not None:
            if (
                old.project_id != ctx.project.id or old.config.get("channel_id") != str(ch.id)
                or _model_key(old) != (data.model, data.modality)
            ):
                raise Conflict(msg("generation.createdIdentifierHasBeenUsedPleaseCreateItAgain"))
            result.append(old)
            continue
        validate_model_output(data, ch.provider_template_id)
        data = apply_model_facts(ch, data, creating=edit is None)
        key = (data.model, data.modality)
        # Existing duplicates retain their original IDs when editing in place.
        if key in used and (edit is None or _model_key(edit) != key):
            raise Conflict(msg("generation.thisModelHasBeenConfiguredForTheCurrentPurposePlease"))
        used.add(key)
        row = edit
        if row is None:
            prefix = "platform_" if ctx.project.id is None else "model_"
            row = ProviderConfig(
                id=data.request_id or uuid.uuid4(), project_id=ctx.project.id,
                provider_name=prefix + uuid.uuid4().hex, config={},
            )
            db.add(row)
            assigned[row.id] = row
        if data.is_default:
            if not data.enabled or not ch.enabled:
                raise CapabilityUnsupported(
                    msg("generation.theDefaultModelAndItsChannelsMustBeEnabled")
                )
            if not row.config.get("is_default"):
                if routed_defaults is None:
                    routed_defaults = list(db.scalars(
                        select(CreativeModel).where(
                            CreativeModel.project_id == ctx.project.id,
                            CreativeModel.definition["is_default"].as_boolean().is_(True),
                        )
                    ))
                for model in routed_defaults:
                    if model.modality == data.modality and model.definition.get("is_default"):
                        model.definition = {**model.definition, "is_default": False}
                        model.revision += 1
            for other in defaults:
                if (
                    other.id != row.id and profile_modality(other) == data.modality
                    and other.config.get("is_default")
                ):
                    other.config = {
                        **other.config,
                        "is_default": False,
                        "revision": other.config.get("revision", 1) + 1,
                    }
            defaults.append(row)
        _write_model(db, ctx, ch, row, data, editing=edit is not None)
        result.append(row)
    db.flush()
    return ch, result


def save_model(db, ctx, channel_id, data, model_id=None):
    _, rows = save_models(db, ctx, channel_id, [data], model_id=model_id)
    return rows[0]


def _write_model(db, ctx, ch, row, data, *, editing):
    if data.audience is not None:
        row.audience = audience_value(db, ctx.project.id, data.audience)
    old_name = row.config.get("display_name", row.provider_name)
    old_modality = profile_modality(row) if editing else None
    same_model = (
        row.config.get("model") == data.model
        and row.config.get("protocol") == data.protocol
        and row.config.get("sdk_provider", "openai") == data.sdk_provider
    )
    row.kind = "llm" if data.modality == "text" else "generation"
    row.enabled = data.enabled
    # Explicit allowlist: credentials never enter config, API output, logs or task snapshots.
    row.config = {
        **{k: v for k, v in row.config.items() if k in ("rate", "quality", "size", "features")},
        "channel_id": str(ch.id),
        "workspace_id": data.workspace_id,
        "display_name": data.name,
        "model": data.model,
        "protocol": minimax_models.video_protocol(ch.endpoint, data.model, data.protocol),
        "sdk_provider": data.sdk_provider,
        "modality": data.modality,
        "input_capabilities": (
            data.input_capabilities.model_dump(mode="json")
            if data.input_capabilities
            else row.config.get("input_capabilities", InputCapabilities().model_dump())
            if same_model
            else InputCapabilities().model_dump()
        )
        if data.modality == "text"
        else None,
        "is_default": data.is_default or (
            editing and data.enabled and data.modality != "text"
            and old_modality == data.modality and bool(row.config.get("is_default"))
        ),
        "revision": row.config.get("revision", 0) + 1,
        "max_reference_images": data.max_reference_images,
        "max_reference_videos": data.max_reference_videos,
        **(
            {"max_reference_audios": data.max_reference_audios}
            if data.protocol == minimax_models.H3_PROTOCOL
            else {}
        ),
        "mask_editing": data.mask_editing,
        "max_video_seconds": data.max_video_seconds,
        "stream": row.config.get("stream", False),
        "param_schema": {k: {"enum": list(dict.fromkeys(v))} for k, v in data.parameters.items()},
        "price": data.price.model_dump(mode="json"),
    }
    row.endpoint = None
    row.credentials_encrypted = None
    # A newly allocated profile cannot have linked defaults. On edits, lock
    # only simple same-name models that refer to this specific profile.
    if editing:
        for linked in db.scalars(
            select(CreativeModel).where(
                CreativeModel.project_id == ctx.project.id,
                CreativeModel.name == old_name,
                CreativeModel.modality == old_modality,
                CreativeModel.definition["routes"][0]["profile_id"].astext == str(row.id),
                func.jsonb_array_length(CreativeModel.definition["routes"]) == 1,
            ).with_for_update()
        ):
            linked.name = data.name
            if linked.modality != data.modality:
                linked.enabled = False
                linked.definition = {**linked.definition, "is_default": False}
            linked.revision += 1
    audit.record(
        db,
        action="channel_model.save",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="provider_config",
        target_id=row.id,
        detail={
            "channel_id": str(ch.id),
            "protocol": data.protocol,
            "sdk_provider": data.sdk_provider,
            "model": data.model,
            "enabled": data.enabled,
        },
    )


def import_legacy(db, ctx):
    from app.core.config import settings

    lock_model_scope(db, ctx.project.id)
    count = 0
    for row in db.scalars(
        select(ProviderConfig).where(ProviderConfig.project_id == ctx.project.id).with_for_update()
    ):
        if row.config.get("channel_id") or row.provider_name not in PROTOCOLS:
            continue
        ch = ModelChannel(
            project_id=ctx.project.id,
            id=uuid.uuid4(),
            name=row.provider_name + " · 原配置",
            endpoint=row.endpoint
            or (
                settings.llm_base_url
                if row.kind == "llm"
                else "https://api.openai.com/v1"
                if row.provider_name == "gpt_image"
                else ""
            ),
            credentials_encrypted=row.credentials_encrypted
            or (
                encrypt(settings.llm_api_key)
                if row.kind == "llm" and settings.llm_api_key
                else None
            ),
            enabled=True,
        )
        db.add(ch)
        row.config = {
            **row.config,
            "channel_id": str(ch.id),
            "protocol": row.provider_name,
            "display_name": row.config.get("model") or row.provider_name,
            "revision": row.config.get("revision", 1) + 1,
        }
        row.endpoint, row.credentials_encrypted = None, None
        count += 1
    db.flush()
    audit.record(
        db,
        action="model_channel.import",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        detail={"imported": count},
    )
    return {"imported": count}


def resolved(db, row, *, directory=None):
    c = row.config or {}
    if not c.get("channel_id"):
        return SimpleNamespace(
            id=row.id,
            provider_name=row.provider_name,
            endpoint=row.endpoint,
            credentials_encrypted=row.credentials_encrypted,
            config=video_profile(c, row.endpoint),
            enabled=row.enabled,
            channel_name="",
        )
    if directory is None:
        ch = channel(db, row.project_id, uuid.UUID(c["channel_id"]))
    else:
        ch = directory.channel(row)
        if ch is None or directory.project_id != row.project_id:
            raise NotFound(msg("generation.theChannelDoesNotExist"))
    return SimpleNamespace(
        id=row.id,
        provider_name=row.provider_name,
        endpoint=ch.endpoint,
        credentials_encrypted=ch.credentials_encrypted,
        config=video_profile(c, ch.endpoint),
        enabled=row.enabled and ch.enabled,
        channel_name=ch.name,
    )


def missing_connection_settings(resolved_model):
    c = resolved_model.config
    return (
        c.get("channel_id")
        and c.get("protocol") != "mock"
        and not (resolved_model.endpoint and resolved_model.credentials_encrypted)
    )


def provider_view(db, row, *, directory=None):
    from app.modules.generation.schemas import ProviderConfigOut

    result = ProviderConfigOut.model_validate(row).model_dump()
    r = resolved(db, row, directory=directory)
    result.update(
        config=r.config,
        enabled=r.enabled and not missing_connection_settings(r),
        endpoint=r.endpoint,
        display_name=row.config.get("display_name") or row.config.get("model") or row.provider_name,
        channel_name=r.channel_name,
    )
    return result


def selected_llm(
    db, project_id, name, user_id=None, *, for_request=True, pinned_profile_id=None
):
    """Resolve a text model without contacting its host when inspecting the catalog."""
    if name.startswith("personal_"):
        from app.modules.generation.personal import text_config

        return text_config(db, name, user_id, for_request=for_request)
    from app.modules.generation import model_access
    from app.modules.generation import model_catalog as catalog

    user = model_access.actor(db, user_id)
    directory = None
    if name.startswith(catalog.PREFIX):
        try:
            model_id = uuid.UUID(name[len(catalog.PREFIX) :])
        except ValueError:
            raise NotFound(msg('generation.theTextModelDoesNotExist')) from None
        model = catalog.get_model(db, project_id, model_id, allow_global=True)
        if model.modality != "text" or not model.enabled:
            raise CapabilityUnsupported(msg('generation.pleaseSelectTheEnabledTextModel'))
        routes = model.definition.get("routes", [])
        directory = catalog.RouteDirectory(db, model.project_id, routes, kind="llm")
        model_access.check_route(user, model, directory)
        if pinned_profile_id is not None:
            # A resumed decision can use only its confirmed route.
            route = next((r for r in routes if r.get("profile_id") == pinned_profile_id), None)
            if not route:
                raise CapabilityUnsupported(msg("generation.pleaseSelectTheEnabledTextModel"))
            row, _, reason = catalog.route_profile(
                db, model.project_id, route, directory=directory
            )
            if reason or not row or row.config.get("modality") != "text":
                raise CapabilityUnsupported(msg("generation.pleaseSelectTheEnabledTextModel"))
        else:
            candidates, _ = catalog.all_candidates(db, model, directory=directory)
            if not candidates:
                raise CapabilityUnsupported(
                    msg("generation.theSelectedTextModelDoesNotHaveAnyAvailable")
                )
            row = directory.profiles[uuid.UUID(catalog.ordered(candidates)[0]["profile_id"])]
    else:
        row = db.scalar(
            select(ProviderConfig).where(
                ProviderConfig.project_id == (None if name.startswith("platform_") else project_id),
                ProviderConfig.provider_name == name,
            )
        )
    if not row or row.kind != "llm":
        raise NotFound(msg('generation.theTextModelDoesNotBelongToTheCurrentProject'))
    if directory is None:
        model_access.check_profiles(db, user, row.project_id, [row])
    value = resolved(db, row, directory=directory)
    if not value.enabled or not value.endpoint or not value.credentials_encrypted:
        raise CapabilityUnsupported(msg('generation.theSelectedTextModelHasNotBeenConnectedOrHas'))
    return value


def validate_text_override(db, ctx, name):
    """Check ownership and availability before enqueuing a model-backed operation."""
    if name:
        selected_llm(db, ctx.project.id, name, user_id=ctx.user.id, for_request=False)


def llm_config(db, project_id, user_id=None, *, for_request=True):
    from app.core.errors import Forbidden
    from app.modules.generation import model_access
    from app.modules.generation import model_catalog as catalog

    user = model_access.actor(db, user_id)
    prefs = model_access.prefs(user)
    if project_id is not None:
        for scope in (project_id, None):
            preferred = prefs.get("defaults", {}).get(model_access.default_key("text", scope))
            if not preferred:
                continue
            try:
                result = selected_llm(db, project_id, preferred, user_id, for_request=for_request)
            except (NotFound, Forbidden, CapabilityUnsupported):
                continue
            if preferred.startswith(catalog.PREFIX):
                result.logical_selector = preferred
            return result

    # A project connection without a default should not silently override a
    # platform preset displayed by the composer. Resolve each scope at most once.
    fallback = None
    configured = False
    for scope in ((project_id, None) if project_id is not None else (None,)):
        result, is_default, present = _scope_text_model(db, scope, user)
        configured |= present
        if is_default:
            return result
        fallback = fallback or result
    if fallback:
        return fallback
    if configured:
        raise CapabilityUnsupported(
            msg("generation.theProjectTextModelOrChannelHasBeenDisabledPlease")
        )
    return None


def _scope_text_model(db, project_id, user):
    from app.modules.generation import model_access
    from app.modules.generation import model_catalog as catalog

    models = list(db.scalars(
        select(CreativeModel)
        .where(
            CreativeModel.project_id == project_id,
            CreativeModel.modality == "text",
        )
        .order_by(CreativeModel.created_at, CreativeModel.id)
    ))
    directory = catalog.RouteDirectory(db, project_id, kind="llm")
    disabled = set(model_access.prefs(user).get("disabled", ()))
    bound = {p.id for m in models for p in model_access.members(m, directory)}
    direct_default = any(
        p.id not in bound and p.enabled and p.config.get("is_default")
        and model_access.choice_key(p.provider_name, project_id) not in disabled
        and model_access.allows(user, p)
        and (not p.config.get("channel_id") or (
            (ch := directory.channel(p)) is not None and ch.enabled
        ))
        for p in directory.profiles.values()
    )
    for model in sorted(models, key=lambda m: not m.definition.get("is_default")):
        if (not model.enabled
                or model_access.choice_key(catalog.PREFIX + model.id.hex, project_id) in disabled
                or not model_access.route_allowed(user, model, directory)):
            continue
        if not model.definition.get("is_default") and direct_default:
            continue
        candidates, _ = catalog.all_candidates(db, model, directory=directory)
        if not candidates:
            continue
        selected = catalog.ordered(candidates)[0]
        row = directory.profiles[uuid.UUID(selected["profile_id"])]
        value = resolved(db, row, directory=directory)
        # The default can itself be a weighted route. A subsequent request
        # must still verify membership in that original logical model.
        value.logical_selector = catalog.PREFIX + str(model.id)
        return value, bool(model.definition.get("is_default")), True
    rows = list(directory.profiles.values())
    rows.sort(key=lambda p: not p.config.get("is_default", False))
    for row in rows:
        if (not row.enabled or row.id in bound
                or model_access.choice_key(row.provider_name, project_id) in disabled
                or not model_access.allows(user, row)):
            continue
        r = resolved(db, row, directory=directory)
        if r.enabled:
            if missing_connection_settings(r):
                raise CapabilityUnsupported(
                    msg("generation.theChannelForTheDefaultTextModelIsMissing")
                )
            return r, bool(row.config.get("is_default")), True
    return None, False, bool(models) or any(row.config.get("channel_id") for row in rows)


def model_snapshot(db, project_id, name):
    row = db.scalar(
        select(ProviderConfig).where(
            ProviderConfig.project_id == (None if name.startswith("platform_") else project_id),
            ProviderConfig.provider_name == name,
        )
    )
    if row and row.config.get("channel_id"):
        return connection_snapshot(resolved(db, row))
    return {}


def connection_snapshot(connection):
    return {
        "model_profile": copy.deepcopy(connection.config),
        "endpoint_hash": hashlib.sha256(connection.endpoint.encode()).hexdigest(),
    }


def discover(db, ctx, channel_id, purpose=None):
    ch = channel(db, ctx.project.id, channel_id)
    return read_directory(db, ch, discovery_protocol(db, ch.provider_template_id), purpose)


def read_directory(db, ch, protocol, purpose):
    result = discover_connection(ch, protocol, purpose=purpose)
    if "details" not in result:
        return result
    entries = {
        item["id"]: {
            key: item[key]
            for key in (
                "inputs", "outputs", "max_reference_images", "max_reference_videos",
                "max_reference_audios",
            )
            if key in item and item.get(key + "_source") != "documentation"
        }
        for item in result.get("details", [])
    }
    cls = type(ch)
    # Purpose-filtered and paginated reads must not erase the other model families.
    # A response from an old endpoint must not be attached to a newly changed channel.
    partial = (
        result.get("truncated", False)
        or (purpose and protocol == "openrouter")
        or (
            purpose
            and (
                getattr(ch, "provider_template_id", None) == "minimax"
                or ch.endpoint.rstrip("/") in minimax_models.OFFICIAL_ENDPOINTS
                or ch.endpoint.rstrip("/") == video_specs.HUNYUAN_ENDPOINT
            )
        )
    )
    data = cls.directory_capabilities.op("||")(entries) if partial else entries
    db.execute(
        update(cls)
        .where(cls.id == ch.id, cls.revision == ch.revision)
        .values(directory_capabilities=data)
        .execution_options(synchronize_session=False)
    )
    return result


def check_connection(db, ctx, data, channel_id=None):
    ch = channel(db, ctx.project.id, channel_id) if channel_id else None
    return check_channel_connection(db, ch, data)


def check_channel_connection(db, ch, data):
    require_matching_credential_origin(ch, data)
    credential = (
        encrypt(data.token)
        if data.token
        else (ch.credentials_encrypted if ch and not data.clear_token else None)
    )
    return discover_connection(
        SimpleNamespace(endpoint=data.endpoint, credentials_encrypted=credential),
        discovery_protocol(
            db, data.provider_template_id or (ch.provider_template_id if ch else None)
        ),
    )


def discovery_protocol(db, template_id):
    from app.modules.generation.provider_templates import listing

    template = next((t for t in listing(db, True) if t["id"] == template_id), None)
    return template.get("discovery_protocol", "openai") if template else "openai"


def discover_connection(ch, protocol="openai", *, purpose=None):
    from app.core.crypto import decrypt

    if not ch.endpoint or not ch.credentials_encrypted:
        raise CapabilityUnsupported(msg('generation.saveTheServiceAddressAndKeyFirst'))
    if protocol == "manual":
        raise CapabilityUnsupported(msg('generation.thisServiceDoesNotProvideAModelCatalogPlease'))
    token = decrypt(ch.credentials_encrypted)
    template_id = getattr(ch, "provider_template_id", None) or getattr(ch, "preset_id", None)
    endpoint = ch.endpoint.rstrip("/")
    official_minimax = protocol == "openai" and endpoint in minimax_models.OFFICIAL_ENDPOINTS
    minimax_catalog = official_minimax or template_id == "minimax"
    official_hunyuan = protocol == "openai" and endpoint == video_specs.HUNYUAN_ENDPOINT
    headers = {"Authorization": "Bearer " + token}
    if protocol == "anthropic":
        endpoint = endpoint if endpoint.endswith("/v1") else endpoint + "/v1"
        headers = {"x-api-key": token, "anthropic-version": "2023-06-01"}
    elif protocol == "gemini":
        endpoint = endpoint if endpoint.endswith(("/v1beta", "/v1")) else endpoint + "/v1beta"
        headers = {"x-goog-api-key": token}
    try:
        # Never follow redirects with a stored credential; connection test does not generate media.
        with httpx.Client(timeout=15, follow_redirects=False) as client:
            with client.stream(
                "GET",
                endpoint + "/models",
                params={"output_modalities": purpose}
                if protocol == "openrouter" and purpose
                else None,
                headers=headers,
            ) as response:
                if response.status_code != 200:
                    raise ProviderError(
                        msg(
                            "generation.modelDirectoryReadingFailedHttpStatusCodeCheckTheAddress",
                            status_code=response.status_code,
                        )
                    )
                data = bytearray()
                for chunk in response.iter_bytes():
                    data.extend(chunk)
                    if len(data) > 2 * 1024 * 1024:
                        raise ProviderError(
                            msg("generation.modelDirectoryIsTooLargePleaseAddModelsManually")
                        )
        import json

        payload = json.loads(data)
        if minimax_catalog and (
            payload.get("error") or (payload.get("base_resp") or {}).get("status_code", 0) != 0
        ):
            raise ProviderError(msg('generation.failedToReadTheMinimaxModelDirectoryPleaseCheck'))
        models = payload.get("models" if protocol == "gemini" else "data")
        if protocol == "gemini" and isinstance(models, list):
            models = [
                {**x, "id": x["name"].removeprefix("models/"), "name": x.get("displayName")}
                for x in models
                if isinstance(x, dict) and isinstance(x.get("name"), str)
            ]
        if not isinstance(models, list):
            raise ValueError()
        details = {}
        for entry in models:
            if not isinstance(entry, dict):
                continue
            code = entry.get("id")
            if not isinstance(code, str) or not 0 < len(code) <= 128:
                continue
            item = {"id": code}
            title = entry.get("name") or entry.get("display_name")
            if isinstance(title, str) and title.strip() and title != code:
                item["name"] = title.strip()[:160]
            item.update(model_capabilities.directory_types(entry, protocol))
            if "outputs" not in item and minimax_catalog:
                output = minimax_models.MODEL_OUTPUTS.get(code)
                if output:
                    item["outputs"] = [output]
                    item["outputs_source"] = "documentation"
            if official_hunyuan and code == video_specs.HUNYUAN_ID and "outputs" not in item:
                item.update(outputs=["video"], outputs_source="documentation")
            if official_minimax and code in minimax_models.MEDIA_NOTES:
                item["note"] = minimax_models.MEDIA_NOTES[code]
            details[code] = item
        ids = sorted(details)
        if (minimax_catalog or official_hunyuan) and purpose:
            ids = [code for code in ids if purpose in details[code].get("outputs", [])]
        documented = minimax_models.documented_media(details, purpose) if official_minimax else []
        documentation_url = minimax_models.DOCUMENTATION_URL if official_minimax else None
        if official_hunyuan:
            documentation_url = video_specs.HUNYUAN_DOC
            if purpose in (None, "video") and video_specs.HUNYUAN_ID not in details:
                documented = [{"id": video_specs.HUNYUAN_ID, "outputs": ["video"]}]
        return {
            "models": ids[:1000],
            "details": [details[k] for k in ids[:1000]],
            "documented_models": documented,
            "documentation_url": documentation_url,
            "truncated": len(ids) > 1000
            or bool(payload.get("nextPageToken") or payload.get("has_more")),
            "message": display(
                "generation.directoryConnectionSuccessfulGenerationCapabilitiesStillNeedToBe"
            ),
        }
    except ProviderError:
        raise
    except Exception as exc:
        raise ProviderError(
            msg("generation.unableToReadTheModelDirectoryPleaseCheckTheAddress")
        ) from exc


def locked_channel_profiles(db, ctx, channel_id, revision):
    lock_model_scope(db, ctx.project.id)
    row = channel(db, ctx.project.id, channel_id, True)
    if row.revision != revision:
        raise Conflict(msg('generation.connectionHasBeenUpdatedPleaseRefreshThePageAnd'))
    profiles = list(
        db.scalars(
            select(ProviderConfig)
            .where(
                ProviderConfig.project_id == ctx.project.id,
                ProviderConfig.config["channel_id"].as_string() == str(row.id),
            )
            .with_for_update()
        )
    )
    names = {p.provider_name for p in profiles}
    in_use = db.scalar(
        select(GenerationJob.id).where(
            (GenerationJob.project_id == ctx.project.id) if ctx.project.id is not None else True,
            GenerationJob.status.in_(["pending", "submitted", "running"]),
            or_(
                GenerationJob.provider.in_(names),
                GenerationJob.input_snapshot.contains(
                    {"routing": {"candidates": [{"channel_id": str(row.id)}]}}
                ),
            ),
        ).limit(1)
    )
    if in_use:
        raise Conflict(msg("generation.thisConnectionIsStillGeneratingTasksPleaseTryAgain"))
    return row, profiles


def clear_channel_models(db, ctx, profiles):
    ids = {str(p.id) for p in profiles}
    if not ids:
        return
    for model in db.scalars(
        select(CreativeModel).where(CreativeModel.project_id == ctx.project.id).with_for_update()
    ):
        previous = model.definition.get("routes", [])
        remaining = [r for r in previous if str(r.get("profile_id")) not in ids]
        if len(remaining) != len(previous):
            model.definition = {**model.definition, "routes": remaining}
            model.revision += 1
            if not any(r.get("enabled", True) for r in remaining):
                model.enabled = False
                model.definition = {**model.definition, "is_default": False}
    for profile in profiles:
        db.delete(profile)


def template_endpoints(db):
    from app.modules.generation.provider_templates import listing

    return {t["id"]: t["endpoint"] for t in listing(db, all_rows=True)}


def reset_fields(db, row, template_id, data, *, empty_secret):
    if data.target in ("endpoint", "connection"):
        target = template_endpoints(db).get(template_id, "")
        old, new = urlsplit(row.endpoint), urlsplit(target)
        if (old.scheme, old.netloc.lower()) != (new.scheme, new.netloc.lower()):
            row.credentials_encrypted = empty_secret
        row.endpoint = target
    if data.target in ("credential", "connection"):
        row.credentials_encrypted = empty_secret
    row.directory_capabilities = {}
    row.revision += 1


def reset_channel(db, ctx, channel_id, data):
    row, profiles = locked_channel_profiles(db, ctx, channel_id, data.revision)
    if data.remove_model_ids is not None:
        if data.remove_model_ids != {str(p.id) for p in profiles}:
            raise Conflict(msg('generation.theModelListHasBeenUpdatedPleaseRefreshThe'))
        clear_channel_models(db, ctx, profiles)
    reset_fields(db, row, row.provider_template_id, data, empty_secret=None)
    audit.record(
        db,
        action="model_channel.reset",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="model_channel",
        target_id=row.id,
        detail={"target": data.target, "removed_models": len(data.remove_model_ids or ())},
    )
    db.flush()
    return {"endpoint": row.endpoint, "has_token": bool(row.credentials_encrypted)}


def remove_channel(db, ctx, channel_id, revision):
    row, profiles = locked_channel_profiles(db, ctx, channel_id, revision)
    clear_channel_models(db, ctx, profiles)
    db.delete(row)
    audit.record(
        db,
        action="model_channel.remove",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="model_channel",
        target_id=channel_id,
        detail={"model_count": len(profiles)},
    )
    db.flush()
