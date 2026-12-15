"""Facts reported by a service, documented model limits, and our transport limits."""

import json
from functools import lru_cache
from importlib.util import find_spec
from pathlib import Path

from app.adapters.generation import MEDIA_ADAPTERS, video_specs
from app.adapters.generation.ark_models import ARK_MULTIMODAL, official_video_model
from app.core.localization import display
from app.core.media_limits import GENERATION_REFERENCE_LIMIT
from app.modules.generation import minimax_models

MODALITIES = {"text", "image", "video", "audio", "file", "embedding", "3d"}
ARK_DOC = "https://docs.volcengine.com/docs/ark/create-video-generation-task-api?lang=zh"
OPENAI_EDITS = "https://developers.openai.com/api/reference/resources/images/methods/edit"
GOOGLE_IMAGES = "https://ai.google.dev/gemini-api/docs/image-generation"
XAI_VIDEO = "https://docs.x.ai/developers/model-capabilities/video/overview"
VIDU_MODELS = "https://platform.vidu.cn/docs/api-reference/video-models"
GPT_IMAGES = {
    "gpt-image-1",
    "gpt-image-1-mini",
    "gpt-image-1.5",
    "gpt-image-2",
    "gpt-image-2-2026-04-21",
    "gpt-image-2.5-sunburst",
    "gpt-image-2.5-sunburst-2026-09-08",
    "gpt-image-2.5-flare",
    "gpt-image-2.5-flare-2026-09-08",
    "gpt-image-2.6-sunburst",
    "gpt-image-2.6-flare",
}


def modality_list(value):
    if not isinstance(value, list):
        return None
    items = [v.lower() for v in value if isinstance(v, str) and v.lower() in MODALITIES]
    return list(dict.fromkeys(items)) or None


def directory_types(entry, protocol=None):
    facts = {}
    for block in (
        entry.get("modalities"),
        entry.get("architecture"),
        entry.get("capabilities"),
        entry,
    ):
        if not isinstance(block, dict):
            continue
        for key, field in (("inputs", "input_modalities"), ("outputs", "output_modalities")):
            camel = "inputModalities" if key == "inputs" else "outputModalities"
            values = modality_list(block.get(field)) or modality_list(block.get(camel))
            if values:
                facts.setdefault(key, values)
        for field in ("max_reference_images", "max_reference_videos", "max_reference_audios"):
            n = block.get(field)
            if type(n) is int and 0 <= n <= 10000:
                facts.setdefault(field, n)
    if protocol == "anthropic" and "inputs" not in facts:
        capabilities = entry.get("capabilities") or {}
        if isinstance(capabilities, dict) and isinstance(capabilities.get("image_input"), dict):
            inputs = ["text"]
            for name, kind in (
                ("image_input", "image"),
                ("pdf_input", "file"),
                ("audio_input", "audio"),
            ):
                if (
                    isinstance(flag := capabilities.get(name), dict)
                    and flag.get("supported") is True
                ):
                    inputs.append(kind)
            facts["inputs"] = inputs
    return facts


def route_limits(protocol, model, modality):
    """Ceilings for this application. A transport ceiling is not a model specification."""
    if modality == "audio":
        return 0, 0, "none"
    if modality == "text":
        return 16, 0, "understanding"
    if protocol == "ark_video" and (limits := ARK_MULTIMODAL.get(model)):
        return min(GENERATION_REFERENCE_LIMIT, limits.images), limits.videos, "multimodal"
    if protocol == "happywan_video":
        return GENERATION_REFERENCE_LIMIT, 10, "multimodal"
    if protocol == minimax_models.H3_PROTOCOL:
        return minimax_models.H3_IMAGES, minimax_models.H3_VIDEOS, "multimodal"
    if protocol == "muse_video":
        return 10, 0, "reference"
    if protocol == "video_v1":
        return 14, 10, "reference"
    from app.adapters.generation.provider_media import ViduVideo

    if protocol == "vidu_video" and model in ViduVideo.multi_image_models:
        return ViduVideo.image_limit(model), 0, "multimodal"
    native_limits = {a.name: a.image_limit(model) for a in MEDIA_ADAPTERS}
    native_limits.update(
        ark_image=14, ark_video=2, minimax_video=1, openai_video=1, mock=0
    )
    images = native_limits.get(protocol, 1 if protocol == "litellm" and modality == "video" else 16)
    if protocol == "minimax_image":
        role = "subject"
    elif modality == "video" and protocol != "jimeng":
        role = "frames" if images > 1 else "first_frame"
    else:
        role = "reference"
    return images, 0, role


def creator_capabilities(provider):
    return normalize_creator_capabilities(
        provider.capabilities(), getattr(provider, "config", {}), getattr(provider, "name", "")
    )


def normalize_creator_capabilities(caps, profile, name):
    if caps.supports_frame_pair is None:
        caps.supports_frame_pair = (
            caps.max_reference_images >= 2 and {"first_frame", "last_frame"} <= caps.features
        )
    if caps.max_reference_only_images is None:
        ordinary = bool(caps.features & {"reference", "img2img"})
        if ordinary and caps.modalities == {"video"}:
            _, _, image_use = route_limits(
                profile.get("protocol") or name, profile.get("model"), "video"
            )
            # Several transports accept the old generic image role as an alias for a keyframe.
            ordinary = image_use not in {"frames", "first_frame"}
        caps.max_reference_only_images = caps.max_reference_images if ordinary else 0
    return caps


@lru_cache(maxsize=1)
def sdk_catalog():
    # Use the installed offline registry without initializing SDK clients.
    spec = find_spec("litellm")
    if spec and spec.origin:
        path = Path(spec.origin).with_name("model_prices_and_context_window_backup.json")
        if path.is_file():
            with path.open(encoding="utf-8") as file:
                return json.load(file)
    return {}


def sdk_facts(template, model):
    provider = {
        "google": "gemini",
        "fal-image": "fal_ai",
        "fal-video": "fal_ai",
        "bfl": "black_forest_labs",
        "qwen": "dashscope",
        "bailian-media": "dashscope",
        "runway": "runwayml",
        "zhipu": "zai",
    }.get(template, template)
    for key in (f"{provider}/{model}", model):
        record = sdk_catalog().get(key, {})
        if not provider or record.get("litellm_provider") != provider:
            continue
        output = {
            "chat": "text",
            "completion": "text",
            "image_generation": "image",
            "video_generation": "video",
            "embedding": "embedding",
            "audio_transcription": "text",
            "audio_speech": "audio",
        }.get(record.get("mode"))
        if not output:
            continue
        inputs = ["audio"] if record.get("mode") == "audio_transcription" else ["text"]
        for flag, kind in (
            ("supports_vision", "image"),
            ("supports_audio_input", "audio"),
            ("supports_video_input", "video"),
        ):
            if record.get(flag):
                inputs.append(kind)
        outputs = (
            list(dict.fromkeys([output, "audio"]))
            if record.get("supports_audio_output")
            else [output]
        )
        return {"inputs": inputs, "outputs": outputs}
    return {}


def official_template(channel):
    from app.modules.generation.provider_templates import BUILTINS

    endpoint = (channel.endpoint or "").rstrip("/")
    if not endpoint:
        return None
    template = getattr(channel, "provider_template_id", None) or getattr(channel, "preset_id", None)
    if provider := video_specs.endpoint_provider(endpoint):
        if provider == "happywan" and template == "bailian-media":
            return template
        return provider
    if minimax_models.official_video_base(endpoint):
        return "minimax"
    if endpoint in video_specs.DASHSCOPE_REGIONS:
        return "bailian-media"
    if endpoint == "https://api.vidu.com/ent/v2":
        return "vidu"
    if template in BUILTINS and endpoint == BUILTINS[template]["endpoint"].rstrip("/"):
        return template
    return next(
        (key for key, row in BUILTINS.items() if row["endpoint"].rstrip("/") == endpoint), None
    )


def official_video_route(channel):
    """An exact official address determines the wire format. A custom gateway does not."""
    from app.modules.generation.provider_templates import BUILTINS

    template = official_template(channel)
    routes = BUILTINS.get(template, {}).get("routes", [])
    route = next((r for r in routes if r["modality"] == "video"), None)
    if not route:
        return None
    overrides = {}
    if template == "minimax":
        overrides = dict.fromkeys(minimax_models.H3_VIDEO_MODELS, minimax_models.H3_PROTOCOL)
    elif template == "bailian-media":
        overrides = dict.fromkeys(video_specs.HAPPYWAN_IDS, "happywan_video")
    return {**route, "models": overrides}


def documented_facts(template, model):
    from app.adapters.generation.audio import AUDIO_ADAPTERS
    from app.modules.generation.presets import PRESETS

    if template == "minimax" and model in minimax_models.H3_VIDEO_MODELS:
        return {
            "inputs": ["text", "image", "video", "audio"],
            "outputs": ["video"],
            "images": minimax_models.H3_IMAGES,
            "videos": minimax_models.H3_VIDEOS,
            "audios": minimax_models.H3_AUDIOS,
            "url": minimax_models.H3_DOC,
        }
    for adapter in AUDIO_ADAPTERS:
        if adapter.name.split("_")[0] == template and model in adapter.models:
            return {
                "inputs": ["text", "image"] if template == "google" else ["text"],
                "outputs": ["audio"],
                "url": adapter.docs,
                "parameters": adapter.options,
            }
    if facts := video_specs.documented(template, model):
        return facts
    if template in ("ark", "byteplus") and (limits := ARK_MULTIMODAL.get(model)):
        return {
            "inputs": ["text", "image", "video", "audio"],
            "outputs": ["video"],
            "images": limits.images,
            "videos": limits.videos,
            "url": ARK_DOC,
        }
    if template == "openai" and model in GPT_IMAGES:
        return {
            "inputs": ["text", "image"],
            "outputs": ["image"],
            "images": 16,
            "videos": 0,
            "url": OPENAI_EDITS,
        }
    if template == "openrouter" and model == "google/gemini-2.5-flash-image":
        return {
            "inputs": ["text", "image"],
            "outputs": ["image", "text"],
            "images": 3,
            "videos": 0,
            "url": "https://openrouter.ai/google/gemini-2.5-flash-image",
        }
    if template == "google" and model in {
        "gemini-3.1-flash-image",
        "gemini-3.1-flash-image-preview",
        "gemini-3-pro-image-preview",
        "gemini-3-pro-image",
        "gemini-nano-banana-2.1",
    }:
        return {
            "inputs": ["text", "image"],
            "outputs": ["text", "image"],
            "images": 14,
            "videos": 0,
            "url": GOOGLE_IMAGES,
        }
    if template == "xai" and model == "grok-imagine-image-2.0":
        return {
            "inputs": ["text", "image"],
            "outputs": ["image"],
            "images": 5,
            "videos": 0,
            "url": "https://docs.x.ai/developers/model-capabilities/images/multi-image-editing",
        }
    if template == "xai" and model in {
        "grok-imagine-video",
        "grok-imagine-video-1.5",
        "grok-imagine-video-1.5-lite",
    }:
        inputs = {
            "grok-imagine-video": ["text", "image", "video"],
            "grok-imagine-video-1.5": ["text", "image", "audio"],
        }
        images = {"grok-imagine-video": 7, "grok-imagine-video-1.5": 14}
        return {
            "inputs": inputs.get(model, ["text", "image"]),
            "outputs": ["video"],
            "images": images.get(model, 1),
            "videos": int(model == "grok-imagine-video"),
            "max_output_seconds": 15,
            "url": XAI_VIDEO,
        }
    if template == "vidu" and model in {"viduq2-pro", "viduq3-turbo"}:
        q2 = model == "viduq2-pro"
        return {
            "inputs": ["text", "image", "video"] if q2 else ["text", "image"],
            "outputs": ["video"],
            "images": 7,
            "videos": 1 if q2 else 0,
            "url": f"{VIDU_MODELS}/vidu-{'q2' if q2 else 'q3'}/reference-to-video",
        }
    if template == "zhipu" and model == "cogvideox-3":
        return {
            "inputs": ["text", "image"],
            "outputs": ["video"],
            "images": 2,
            "videos": 0,
            "url": "https://docs.z.ai/guides/video/cogvideox-3",
        }
    if template == "zhipu" and model.lower() == "cogview-4-250304":
        return {
            "inputs": ["text"],
            "outputs": ["image"],
            "images": 0,
            "videos": 0,
            "url": "https://docs.z.ai/guides/image/cogview-4",
        }
    if template == "minimax" and model == "MiniMax-Hailuo-2.3-Fast":
        return {
            "inputs": ["text", "image"],
            "outputs": ["video"],
            "images": 1,
            "videos": 0,
            "max_output_seconds": 10,
            "parameters": {"duration": [6, 10], "resolution": ["768P", "1080P"]},
            "url": "https://platform.minimax.io/docs/api-reference/video-generation-i2v",
        }
    if template == "minimax" and model in ("image-01", "image-01-live"):
        return {
            "inputs": ["text", "image"],
            "outputs": ["image"],
            "images": 1,
            "videos": 0,
            "url": minimax_models.DOCUMENTATION_URL,
        }
    for item in PRESETS.get(template, {}).get("models", {}).values():
        if item["model"] == model:
            return {
                "inputs": ["text", "image"],
                "outputs": [item["modality"]],
                "images": item.get("max_reference_images"),
                "videos": 0,
                "url": minimax_models.DOCUMENTATION_URL
                if template == "minimax"
                else "https://docs.volcengine.com/docs/ark/model-list?lang=zh",
            }
    if template == "minimax" and model in minimax_models.MODEL_OUTPUTS:
        return {
            "outputs": [minimax_models.MODEL_OUTPUTS[model]],
            "url": minimax_models.DOCUMENTATION_URL,
        }
    return {}


def guide(channel, model, modality, protocol, sdk_provider="openai"):
    from app.modules.generation.presets import PRESETS

    template = official_template(channel)
    if protocol == minimax_models.H3_PROTOCOL and model in minimax_models.H3_VIDEO_MODELS:
        template = "minimax"
    docs = documented_facts(template, model)
    reported = (getattr(channel, "directory_capabilities", None) or {}).get(model, {})
    sdk = (
        sdk_facts(template, model)
        if template and not (docs.get("inputs") and docs.get("outputs"))
        else {}
    )
    result = {}
    for field in ("inputs", "outputs"):
        for source, facts in (("directory", reported), ("documentation", docs), ("sdk", sdk)):
            if facts.get(field):
                result[field] = facts[field]
                result[field + "_source"] = source
                break
    images, videos, image_use = route_limits(protocol, model, modality)
    if protocol == "litellm" and modality in ("image", "video"):
        from app.adapters.generation.litellm_media import LiteLLMMediaProvider
        from app.core.errors import CapabilityUnsupported

        adapter = LiteLLMMediaProvider(
            config={"model": model, "modality": modality, "sdk_provider": sdk_provider}
        )
        try:
            sdk_adapter = adapter._adapter(edit=True)
            if modality == "video" and "input_reference" not in (
                sdk_adapter.get_supported_openai_params(model) or []
            ):
                images = 0
        except CapabilityUnsupported:
            images = 0
    known_inputs = result.get("inputs") if result.get("inputs_source") != "sdk" else None
    h3 = protocol == minimax_models.H3_PROTOCOL
    limits = [("image", "images", images), ("video", "videos", videos)]
    if h3:
        limits.append(("audio", "audios", minimax_models.H3_AUDIOS))
    for kind, unit, ceiling in limits:
        field = "max_reference_" + unit
        documented = reported.get(field, docs.get(unit))
        source = "directory" if field in reported else "documentation"
        if known_inputs and kind not in known_inputs:
            documented = 0
            source = result["inputs_source"]
        limit = min(ceiling, documented) if documented is not None else ceiling
        result["model_" + unit] = documented
        if documented is not None:
            result["model_" + unit + "_source"] = source
        result["limit_" + unit] = limit
        result["suggested_" + unit] = (
            limit if documented is not None else int(limit > 0 and kind in result.get("inputs", []))
        )
    result["image_use"] = image_use
    result["combined_limit"] = minimax_models.H3_FILES if h3 else GENERATION_REFERENCE_LIMIT
    if h3 or (result["limit_videos"] and protocol in ("ark_video", "video_v1", "happywan_video")):
        from app.modules.media.generation_reference import public_base

        if not public_base():
            result["video_delivery_issue"] = display(
                "generation.h3PublicMedia"
                if h3
                else "generation.theCurrentSiteMustHaveAPublicHttpsMaterial"
            )
    result["documentation_url"] = docs.get("url")
    if template == "minimax" and model in minimax_models.MEDIA_NOTES:
        result["usage_note"] = (
            display("generation.h3Usage") if h3 else minimax_models.MEDIA_NOTES[model]
        )
    preset = next(
        (
            p
            for p in PRESETS.get(template, {}).get("models", {}).values()
            if p["model"] == model and p["modality"] == modality
        ),
        {},
    )
    result["parameters"] = docs.get("parameters") or preset.get("parameters", {})
    result["max_output_seconds"] = docs.get("max_output_seconds") or preset.get("max_video_seconds")
    if modality == "video":
        if protocol == "ark_video" and (ark := official_video_model(channel.endpoint, model)):
            result.update(
                parameters=ark.parameters(ark.seconds),
                max_output_seconds=ark.seconds,
                inherits_output_parameters=True,
                aspect_ratio_from_first_frame=ark.ratio_from_first_frame,
            )
        elif (
            protocol in ("hunyuan_video", "happywan_video")
            and docs.get("parameters")
            and (
                template
                and protocol == template + "_video"
                or template == "bailian-media"
                and protocol == "happywan_video"
            )
        ):
            result.update(inherits_output_parameters=True, aspect_ratio_from_first_frame=True)
            result["usage_note"] = (
                display('generation.theImageDeterminesTheAspectRatioOnlyOneJpeg')
                if template == "hunyuan"
                else display('generation.theBeginningAndEndFramesAreUsedSeparatelyFrom')
            )
        elif protocol == "muse_video":
            if model == "muse-video" and result["model_images"] is None:
                result["suggested_images"] = min(1, result["limit_images"])
            result["usage_note"] = (
                display('generation.durationAndSizeShouldBeFilledInAccordingTo')
            )
        elif model in minimax_models.H3_VIDEO_MODELS:
            profile = minimax_models.video_profile(
                {"modality": modality, "protocol": protocol, "model": model}, channel.endpoint
            )
            if profile.get("param_schema"):
                result.update(
                    parameters={k: v["enum"] for k, v in profile["param_schema"].items()},
                    max_output_seconds=profile["max_video_seconds"],
                    inherits_output_parameters=True,
                    aspect_ratio_from_first_frame=True,
                    supports_generate_audio=True,
                )
    return result
