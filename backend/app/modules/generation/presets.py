"""Versioned, server-owned defaults and atomic provider onboarding.

Only protocols with implemented adapters are advertised. Saving does not claim a
successful paid generation. Preset IDs are stable even if display names change.
"""

import uuid

from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator
from sqlalchemy import select

from app.core.crypto import decrypt
from app.core.errors import CapabilityUnsupported, Conflict
from app.core.localization import display, label_ref, msg, render_labels
from app.models.generation import ModelChannel
from app.modules.generation import channels, model_catalog
from app.modules.generation.minimax_models import (
    H3_AUDIOS,
    H3_IMAGES,
    H3_PROTOCOL,
    H3_VIDEO_MODELS,
    H3_VIDEOS,
    h3_ratios,
)
from app.modules.generation.model_scope import lock_model_scope

PRESETS = {
    "ark": {
        "name": label_ref('generation.ark'),
        "description": label_ref('generation.seedreamImagesAreConnectedToSeedanceVideosThroughA'),
        "endpoint": "https://ark.cn-beijing.volces.com/api/v3",
        "key_url": "https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey",
        "note": (
            label_ref('generation.useTheVolcanoArkApiKeyAndActivateThe')
        ),
        "models": {
            "seedream-4.5": {
                "name": "Seedream 4.5",
                "model": "doubao-seedream-4-5-251128",
                "protocol": "ark_image",
                "modality": "image",
                "max_reference_images": 14,
                "parameters": {"size": ["2K", "4K", "2048x2048", "2560x1440", "1440x2560"]},
            },
            "seedance-1.5-pro": {
                "name": "Seedance 1.5 Pro",
                "model": "doubao-seedance-1-5-pro-251215",
                "protocol": "ark_video",
                "modality": "video",
                "max_reference_images": 2,
                "max_video_seconds": 12,
                "parameters": {
                    "duration": [5, 4, 6, 8, 10, 12],
                    "resolution": ["720p", "480p"],
                    "aspect_ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
                },
            },
        },
    },
    "minimax": {
        "name": label_ref('generation.minimaxConch'),
        "description": label_ref('generation.hailuoVideo'),
        "endpoint": "https://api.minimax.cn/v1",
        "key_url": "https://platform.minimax.cn/user-center/basic-information/interface-key",
        "note": label_ref('generation.useTheMinimaxOpenPlatformApiKeyAndEnsure'),
        "models": {
            "hailuo-2.3": {
                "name": "Hailuo 2.3",
                "model": "MiniMax-Hailuo-2.3",
                "protocol": "minimax_video",
                "modality": "video",
                "max_reference_images": 1,
                "max_video_seconds": 10,
                "parameters": {"duration": [6, 10], "resolution": ["768P", "1080P"]},
            },
        },
    },
}

for h3_model, (min_duration, resolutions) in H3_VIDEO_MODELS.items():
    PRESETS["minimax"]["models"][h3_model.lower()] = {
        "name": h3_model,
        "model": h3_model,
        "protocol": H3_PROTOCOL,
        "modality": "video",
        "max_reference_images": H3_IMAGES,
        "max_reference_videos": H3_VIDEOS,
        "max_reference_audios": H3_AUDIOS,
        "max_video_seconds": 15,
        "parameters": {
            "duration": list(range(min_duration, 16)),
            "resolution": resolutions,
            "aspect_ratio": h3_ratios(h3_model),
        },
    }


# Official IDs and conservative controls verified against Ark's model list and
# image/video API references on 2026-09-28. Availability is account dependent.
PRESETS["ark"]["models"].update(
    {
        "seedream-5.0-lite": {
            "name": "Seedream 5.0 Lite",
            "model": "doubao-seedream-5-0-260128",
            "protocol": "ark_image",
            "modality": "image",
            "max_reference_images": 14,
            "parameters": {"size": ["2K", "3K", "4K"]},
        },
        "seedream-4.0": {
            "name": "Seedream 4.0",
            "model": "doubao-seedream-4-0-250828",
            "protocol": "ark_image",
            "modality": "image",
            "max_reference_images": 14,
            "parameters": {"size": ["2K", "4K"]},
        },
        "seedance-2.0": {
            "name": "Seedance 2.0",
            "model": "doubao-seedance-2-0-260128",
            "protocol": "ark_video",
            "modality": "video",
            "max_reference_images": 9,
            "max_reference_videos": 3,
            "max_video_seconds": 15,
            "parameters": {
                "duration": [5, 4, 6, 8, 10, 12, 15],
                "resolution": ["720p", "480p"],
                "aspect_ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
            },
        },
    }
)


# Lifecycle data checked with GetFoundationModelVersion on 2026-09-28.
# Activation state alone does not mean a concrete model version is still serving.
PRESETS["ark"]["models"]["seedream-4.5"].update(
    recommended=False,
    lifecycle_note=label_ref("generation.itHasEnteredTheRetirementPhaseItIsRecommended"),
)
PRESETS["ark"]["models"]["seedance-1.5-pro"].update(
    recommended=False,
    lifecycle_note=label_ref("generation.theOfficialWebsiteHasBeenTakenOfflineByThe"),
)
PRESETS["ark"]["models"]["seedream-4.0"]["recommended"] = False
PRESETS["ark"]["models"] = dict(
    sorted(PRESETS["ark"]["models"].items(), key=lambda item: not item[1].get("recommended", True))
)


class ConnectIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    preset_id: str = Field(min_length=1, max_length=60)
    token: SecretStr = Field(min_length=1, max_length=8192)
    models: list[str] = Field(min_length=1, max_length=20)
    request_id: uuid.UUID
    name: str | None = Field(default=None, min_length=1, max_length=100)
    endpoint: str | None = Field(default=None, max_length=512)

    @field_validator("endpoint")
    @classmethod
    def validate_endpoint(cls, value):
        return channels.ChannelIn.endpoint_url(value) if value else value


def catalog():
    return [
        render_labels({"id": key, **p, "models": [{"id": k, **v} for k, v in p["models"].items()]})
        for key, p in PRESETS.items()
    ]


def suggestions():
    from app.adapters.generation import video_specs

    choices = {p["id"]: p["models"] for p in catalog()}
    for provider, models in (
        ("hunyuan", [video_specs.HUNYUAN_ID]),
        ("happywan", video_specs.HAPPYWAN_IDS),
    ):
        choices[provider] = [
            {
                "id": model,
                "name": model,
                "model": model,
                "modality": "video",
                "protocol": provider + "_video",
            }
            for model in models
        ]
    choices["bailian-media"] = list(choices["happywan"])
    for model, first_frame in video_specs.WAN_VIDEO_INPUTS.items():
        facts = video_specs.documented("bailian-media", model)
        label = (
            display("generation.firstFrameVideoGeneration")
            if first_frame
            else display("generation.textToVideo")
        )
        choices["bailian-media"].append(dict(
            id=model, model=model, name=f"{model} · {label}", modality="video",
            protocol="bailian_video", parameters=facts["parameters"],
            max_reference_images=facts["images"], max_video_seconds=facts["max_output_seconds"],
        ))
    for template, protocol, ids in (
        ("vidu", "vidu_video", ("viduq3-turbo", "viduq2-pro")),
        ("zhipu", "zhipu_video", ("cogvideox-3",)),
        ("kling", "kling_video", ("kling-v3", "kling-v2-6")),
        ("heygen", "heygen_video", ("heygen-video-1",)),
        ("bfl", "bfl_video", ("flux-3-video",)),
        ("xai", "xai_video", ("grok-imagine-video", "grok-imagine-video-1.5")),
        ("zhipu", "zhipu_image", ("cogview-4-250304",)),
        ("minimax", "minimax_image", ("image-01", "image-01-live")),
    ):
        modality = protocol.rsplit("_", 1)[1]
        choices.setdefault(template, []).extend(
            dict(id=m, name=m, model=m, modality=modality, protocol=protocol) for m in ids
        )
    # Only list SDK models on routes actually implemented using that SDK.
    from app.modules.generation.model_capabilities import sdk_catalog
    from app.modules.generation.provider_templates import BUILTINS

    for template, entry in BUILTINS.items():
        for route in entry["routes"]:
            modality, vendor = route["modality"], route["sdk_provider"]
            if route["protocol"] != "litellm" or modality not in {"video", "image"}:
                continue
            for key, metadata in sdk_catalog().items():
                if (metadata.get("litellm_provider") == vendor
                        and metadata.get("mode") == modality + "_generation"
                        and key.startswith(vendor + "/")):
                    model = key[len(vendor) + 1:]
                    choices.setdefault(template, []).append(dict(
                        id=model, name=model, model=model, modality=modality, protocol="litellm",
                    ))
    # Example settings for a user-supplied Videos-compatible gateway, not Meta specifications.
    choices["muse"] = [
        {
            "id": "muse-video",
            "name": "Muse Video",
            "model": "muse-video",
            "modality": "video",
            "protocol": "muse_video",
            "max_video_seconds": 12,
            "parameters": {"duration": [4, 8, 12], "size": ["1280x720", "720x1280"]},
            "lifecycle_note": display('generation.thePreFilledDurationAndSizeAreForCompatibility'),
        }
    ]
    from app.adapters.generation.audio import AUDIO_ADAPTERS, AUDIO_LABELS

    for adapter in AUDIO_ADAPTERS:
        vendor, kind = adapter.name.split("_")
        purpose_name = display("generation.instrumentalOnly") if adapter.name == "mureka_music" else render_labels(AUDIO_LABELS[kind])
        choices.setdefault(vendor, []).extend(
            dict(id=model, model=model, name=f"{model} · {purpose_name}",
                 modality="audio", protocol=adapter.name, parameters=adapter.options)
            for model in adapter.models
        )
    return choices


def connect(db, ctx, data):
    preset = PRESETS.get(data.preset_id)
    if (
        not preset
        or len(set(data.models)) != len(data.models)
        or any(k not in preset["models"] for k in data.models)
    ):
        raise CapabilityUnsupported(msg('generation.pleaseSelectAModelSupportedInTheServiceList'))
    token = data.token.get_secret_value().strip()
    if not token:
        raise CapabilityUnsupported(msg('generation.pleaseFillInTheServiceKey'))
    channel_data = channels.ChannelIn(
        name=data.name or preset["name"],
        token=token,
        endpoint=data.endpoint or preset["endpoint"],
        request_id=data.request_id,
    )
    # One project lock and one request transaction cover channel, profiles and routes.
    lock_model_scope(db, ctx.project.id)
    ch = db.get(ModelChannel, data.request_id)
    if ch and (
        ch.project_id != ctx.project.id
        or ch.endpoint != channel_data.endpoint
        or decrypt(ch.credentials_encrypted) != token
    ):
        raise Conflict(msg('generation.thisSaveRequestHasBeenUsedPleaseCloseTheWindow'))
    if not ch:
        # Reopening the wizard with the same service key adds models, not duplicate channels.
        ch = next(
            (
                r
                for r in db.scalars(
                    select(ModelChannel).where(
                        ModelChannel.project_id == ctx.project.id,
                        ModelChannel.endpoint == channel_data.endpoint,
                        ModelChannel.enabled.is_(True),
                    )
                )
                if decrypt(r.credentials_encrypted) == token
            ),
            None,
        )
    ch = ch or channels.save_channel(db, ctx, channel_data)
    if not ch.enabled:
        raise Conflict(msg('generation.thisServiceHasBeenDiscontinuedPleaseEnableItThrough'))
    directory = model_catalog.RouteDirectory(db, ctx.project.id)
    profiles = {
        (p.config.get("protocol"), p.config.get("model")): p
        for p in directory.profiles.values() if p.config.get("channel_id") == str(ch.id)
    }
    selected, missing = {}, {}
    for key in data.models:
        spec = preset["models"][key]
        profile = profiles.get((spec["protocol"], spec["model"]))
        if profile:
            if not profile.enabled:
                raise Conflict(
                    msg("generation.valueHasBeenDisabledPleaseEnableItInThe", value=spec["name"])
                )
            selected[key] = profile
        else:
            missing[key] = channels.ModelIn(
                **{k: v for k, v in spec.items() if k not in ("recommended", "lifecycle_note")},
                request_id=uuid.uuid5(ch.id, data.preset_id + ":" + key),
            )
    if missing:
        ch, created = channels.save_models(db, ctx, ch.id, list(missing.values()))
        directory.channels[ch.id] = ch
        directory.profiles.update((p.id, p) for p in created)
        selected.update(zip(missing, created, strict=True))
    models = model_catalog.rows(db, ctx.project.id)
    by_id = {m.id: m for m in models}
    by_profile = {}
    for model in models:
        for route in model.definition.get("routes", []):
            by_profile.setdefault(route["profile_id"], model)
    result = []
    for key in data.models:
        spec = preset["models"][key]
        profile = selected[key]
        bound = by_profile.get(str(profile.id))
        if bound:
            if not bound.enabled:
                raise Conflict(
                    msg(
                        "generation.nameHasBeenDisabledPleaseEnableItInTheCreation", name=bound.name
                    )
                )
            result.append(model_catalog.public(db, bound, directory=directory))
            continue
        ident = uuid.uuid5(
            ctx.project.id or uuid.NAMESPACE_URL, "preset:" + data.preset_id + ":" + key
        )
        existing = by_id.get(ident)
        if existing:
            if not existing.enabled:
                raise Conflict(
                    msg(
                        "generation.nameHasBeenDisabledPleaseEnableItInTheCreation",
                        name=existing.name,
                    )
                )
            if len(existing.definition.get("routes", [])) >= 30:
                raise CapabilityUnsupported(
                    msg("generation.thisModelAlreadyHas30LinesPleaseOrganizeTheExisting")
                )
            definition = {
                **existing.definition,
                "routes": [
                    *existing.definition.get("routes", []),
                    {"profile_id": str(profile.id), "priority": 100, "weight": 100},
                ],
            }
            value = model_catalog.CreativeModelIn(
                **{k: v for k, v in definition.items() if k != "audio_kind"},
                name=existing.name,
                modality=existing.modality,
                revision=existing.revision,
            )
        else:
            value = model_catalog.CreativeModelIn(
                name=spec["name"],
                modality=spec["modality"],
                request_id=ident,
                is_default=not any(
                    m.modality == spec["modality"] and m.definition.get("is_default")
                    for m in models
                ),
                routes=[model_catalog.RouteIn(profile_id=profile.id)],
            )
        row = model_catalog.write_model(db, ctx, value, existing, directory, models)
        result.append(model_catalog.public(db, row, directory=directory))
    db.flush()
    return {
        "channel_id": ch.id,
        "models": result,
        "message": display('generation.configurationSavedModelAddedToTheCreationListNo'),
    }
