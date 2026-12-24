"""Declared model inputs, fixed model-route resolution and bounded local media parts.

Output modality and generation reference limits are not evidence of vision/audio
understanding. No model-name heuristics and no remote URL loading are used here.
"""

import base64
import binascii
import hashlib
import io
import json
import wave
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from app.core.errors import CapabilityUnsupported, Conflict
from app.core.localization import display, msg


class InputCapabilities(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    version: Literal[1] = 1
    modalities: list[Literal["text", "image", "audio"]] = Field(
        default_factory=lambda: ["text"], max_length=3
    )
    max_images: int = Field(default=0, ge=0, le=16)
    max_audio_clips: int = Field(default=0, ge=0, le=4)
    max_audio_seconds: float = Field(default=0, ge=0, le=120)
    max_media_bytes: int = Field(default=8 * 1024 * 1024, ge=1024, le=32 * 1024 * 1024)

    @model_validator(mode="after")
    def matching_limits(self):
        if "text" not in self.modalities or len(set(self.modalities)) != len(self.modalities):
            raise ValueError(display('harness.theInputMustContainTextAndCannotBeRepeated'))
        if ("image" in self.modalities) != (self.max_images > 0):
            raise ValueError(display('harness.theImageUnderstandingAbilityMustBeConsistentWithThe'))
        if ("audio" in self.modalities) != (
            self.max_audio_clips > 0 and self.max_audio_seconds > 0
        ):
            raise ValueError(
                display("harness.theAudioComprehensionAbilityMustAlsoIndicateTheNumber")
            )
        if "audio" not in self.modalities and (self.max_audio_clips or self.max_audio_seconds):
            raise ValueError(display('harness.whenAudioUnderstandingIsNotEnabledTheAudioLimit'))
        return self


def input_contract(engine: str, model_config: dict | None = None) -> dict:
    """Use the *same resolved profile* as the credentials used for this decision."""
    from app.modules.harness.kernel import get_kernel

    adapter = get_kernel(engine)
    declaration = (
        (model_config or {}).get("input_capabilities")
        if engine == "cloud_llm"
        else getattr(adapter, "input_capabilities", None)
    )
    try:
        return InputCapabilities.model_validate(declaration or {}).model_dump(mode="json")
    except ValidationError:
        raise CapabilityUnsupported(
            msg("harness.theModelSInputCapabilityDeclarationIsInvalidPleaseReconfigure")
        ) from None


def route_binding(resolved):
    """Persist only the concrete profile and a digest, never decrypted credentials."""
    digest = hashlib.sha256(
        json.dumps([resolved["config"], resolved["input_contract"]], sort_keys=True).encode()
    ).hexdigest()
    return {"kernel_binding": digest, "kernel_profile": resolved["profile"]}


def resolve_cloud_input(
    db, ctx, provider=None, *, preferred_profile=None, for_request=False
) -> dict:
    """Resolve once and retain concrete route identity; returned config is private.

    Persist only ``profile`` and a digest of config+input_contract. Never return
    config to an API response, event, context packet or audit log.
    """
    from app.core.config import settings
    from app.core.crypto import decrypt
    from app.modules.generation import channels, model_catalog
    from app.modules.harness.context import revalidate_context

    live = revalidate_context(db, ctx)
    if preferred_profile and preferred_profile.get("selector") != provider:
        raise Conflict(msg('harness.theTextModelHasBeenChangedPleasePauseThe'))
    pc = None
    if preferred_profile and preferred_profile.get("kind") == "environment":
        if provider is not None:
            raise Conflict(msg('harness.theFixedTextModelConfigurationDoesNotMatch'))
    else:
        name = preferred_profile.get("provider_name") if preferred_profile else provider
        if preferred_profile and not name:
            raise Conflict(msg('harness.theFixedTextModelConfigurationIsNoLongerValid'))
        pin = {}
        if preferred_profile:
            logical = (
                provider if (provider or "").startswith(model_catalog.PREFIX)
                else preferred_profile.get("logical_selector") if provider is None else None
            )
            if logical:
                if not preferred_profile.get("profile_id"):
                    raise Conflict(msg("harness.theFixedTextModelConfigurationIsNoLongerValid"))
                name = logical
                pin = {"pinned_profile_id": preferred_profile["profile_id"]}
        try:
            pc = (
                channels.selected_llm(
                    db, live.project.id, name, user_id=live.user.id, for_request=for_request, **pin
                )
                if name
                else channels.llm_config(db, live.project.id, live.user.id, for_request=for_request)
            )
        except Exception as exc:
            from app.core.errors import AppError

            if preferred_profile and isinstance(exc, AppError):
                if pin:
                    raise Conflict(
                        msg("harness.theOriginalTextModelRouteHasBeenDisabledOrRemoved")
                    ) from None
                raise Conflict(
                    msg("harness.theFixedTextModelIsNoLongerAvailablePleasePause")
                ) from None
            raise
        if (
            preferred_profile
            and pc
            and preferred_profile.get("profile_id")
            and str(getattr(pc, "id", "")) != preferred_profile["profile_id"]
        ):
            raise Conflict(msg('harness.theFixedTextModelIdentityHasChangedPleasePause'))
    if pc is None:
        profile = {"kind": "environment", "selector": provider}
        config = {
            "base_url": settings.llm_base_url,
            "api_key": settings.llm_api_key,
            "model": settings.llm_model,
        }
        declaration = {}
    else:
        profile = {
            "kind": "personal"
            if (provider or getattr(pc, "provider_name", "") or "").startswith("personal_")
            else "platform"
            if getattr(pc, "provider_name", "").startswith("platform_")
            else "project",
            "selector": provider,
            "provider_name": getattr(pc, "provider_name", None) or provider,
            "profile_id": str(pc.id) if getattr(pc, "id", None) else None,
        }
        logical = (
            (preferred_profile or {}).get("logical_selector")
            or getattr(pc, "logical_selector", None)
        )
        if logical and provider is None:
            profile["logical_selector"] = logical
        config = {
            "base_url": pc.endpoint,
            "api_key": decrypt(pc.credentials_encrypted),
            "model": (pc.config or {}).get("model"),
            "sdk_provider": (pc.config or {}).get("sdk_provider", "openai"),
        }
        declaration = pc.config or {}
    if not all(isinstance(v, str) and v.strip() for v in config.values()):
        raise CapabilityUnsupported(
            msg("harness.theTextModelHasNotBeenFullyConfiguredPleaseCheckKernelmodalities")
        )
    return {
        "config": config,
        "input_contract": input_contract("cloud_llm", declaration),
        "profile": profile,
    }


def validate_media_parts(contract: InputCapabilities | dict, parts: list[dict]) -> dict:
    """Validate ephemeral local parts before any provider request; never omit silently."""
    limits = InputCapabilities.model_validate(contract)
    if not isinstance(parts, list) or len(parts) > 64:
        raise CapabilityUnsupported(msg('harness.numberOfMediaContextsExceededTheLimit'))
    images = audio = size = 0
    for part in parts:
        kind = part.get("type") if isinstance(part, dict) else None
        if kind == "text":
            if (
                set(part) != {"type", "text"}
                or not isinstance(part["text"], str)
                or len(part["text"]) > 32000
            ):
                raise CapabilityUnsupported(
                    msg("harness.theMediaDescriptionFormatIsInvalidOrTooLong")
                )
            continue
        if kind == "image_url":
            if "image" not in limits.modalities:
                raise CapabilityUnsupported(
                    msg('harness.theCurrentTextModelDoesNotDeclareImageUnderstandingCapabilities')
                )
            value = part.get("image_url", {})
            url = value.get("url") if isinstance(value, dict) else None
            if not isinstance(url, str) or not any(
                url.startswith(f"data:image/{mime};base64,") for mime in ("jpeg", "png", "webp")
            ):
                raise CapabilityUnsupported(
                    msg("harness.theImageContextMustComeFromAlreadyReadLocal")
                )
            data = url.split(",", 1)[1]
            images += 1
        elif kind == "input_audio":
            if "audio" not in limits.modalities:
                raise CapabilityUnsupported(
                    msg('harness.theCurrentTextModelDoesNotDeclareAudioComprehension')
                )
            value = part.get("input_audio", {})
            if not isinstance(value, dict) or value.get("format") != "wav":
                raise CapabilityUnsupported(
                    msg("harness.theCurrentMediaContextOnlySupportsDecodedWavAudio")
                )
            data = value.get("data")
            audio += 1
        else:
            raise CapabilityUnsupported(
                msg('harness.thisMediaInputFormatIsNotSupportedTheVideo')
            )
        if not isinstance(data, str) or len(data) > limits.max_media_bytes * 4 / 3 + 4:
            raise CapabilityUnsupported(
                msg("harness.theMediaContextIsTooLargePleaseReduceTheSelection")
            )
        try:
            raw = base64.b64decode(data, validate=True)
        except (ValueError, binascii.Error):
            raise CapabilityUnsupported(msg('harness.mediaContextEncodingIsInvalid')) from None
        if not raw:
            raise CapabilityUnsupported(msg('harness.theMediaContextIsEmpty'))
        size += len(raw)
        if kind == "input_audio":
            try:
                with wave.open(io.BytesIO(raw), "rb") as source:
                    seconds = source.getnframes() / source.getframerate()
            except (wave.Error, EOFError, ZeroDivisionError):
                raise CapabilityUnsupported(
                    msg("harness.theAudioContextIsNotAValidWavFile")
                ) from None
            if seconds > limits.max_audio_seconds:
                raise CapabilityUnsupported(
                    msg("harness.theAudioClipExceedsTheDurationLimitDeclaredByThe")
                )
    if (
        images > limits.max_images
        or audio > limits.max_audio_clips
        or size > limits.max_media_bytes
    ):
        raise CapabilityUnsupported(msg('harness.theMediaContextExceedsTheNumberOrSizeLimit'))
    return {"images": images, "audio_clips": audio, "media_bytes": size}
