"""MiniMax H3 video generation and polling via the asynchronous V2 API."""

import json
from urllib.parse import quote

from app.adapters.contracts import GenerationResult, JobHandle, generation_registry, reference_error
from app.adapters.generation.native_media import NativeMedia
from app.core.errors import CapabilityUnsupported, ProviderError
from app.core.localization import display, msg
from app.modules.generation.minimax_models import (
    H3_AUDIOS,
    H3_FILES,
    H3_IMAGES,
    H3_PROTOCOL,
    H3_VIDEOS,
    video_profile,
)
from app.modules.media.generation_reference import public_base, reference_url

_FRAMES = {"first_frame", "last_frame"}
_MIMES = {
    "image": {"image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"},
    "video": {"video/mp4", "video/quicktime"},
    "audio": {"audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav"},
}
_MAX_MB = {"image": 30, "video": 50, "audio": 15}


def _failed_task(task):
    if task["status"] == "cancelled":
        return GenerationResult.confirmed_failure(
            "MiniMax 已取消这次生成", kind="provider_canceled"
        )
    error = task.get("error")
    code = str(error.get("code", "")) if isinstance(error, dict) else ""
    # Only expose the documented numeric code; gateway messages can echo private inputs.
    if not (code.isascii() and code.isdecimal() and 1 <= len(code) <= 8):
        code = None
    reasons = {
        "1026": ("input_moderation", "输入未通过内容审核，请调整提示词或更换参考素材"),
        "1027": ("output_moderation", "生成结果未通过内容审核，请调整创作描述后再试"),
        "1002": ("provider_capacity", "供应商请求过于频繁，请稍后再试"),
        "1004": ("provider_configuration", "模型服务鉴权失败，请检查渠道密钥"),
        "1008": ("provider_configuration", "供应商账户余额不足，请检查渠道账户"),
        "2013": ("invalid_parameters", "供应商拒绝了生成参数，请检查模型、时长和分辨率"),
        "2022": ("provider_configuration", "模型不存在或渠道无权使用，请检查模型配置"),
    }
    kind, message = reasons.get(code, ("provider_failure", "供应商确认生成失败"))
    suffix = f"（MiniMax {code}）" if code else "（MiniMax）"
    return GenerationResult.confirmed_failure(message + suffix, kind=kind, code=code)


@generation_registry.register(H3_PROTOCOL)
class MiniMaxH3VideoProvider(NativeMedia):
    name = H3_PROTOCOL
    max_refs = H3_IMAGES
    supports_single_last_frame = True
    allowed_parameters = {"duration", "resolution", "aspect_ratio", "generate_audio"}

    def __init__(self, endpoint=None, token=None, config=None, **kwargs):
        config = video_profile(
            {**(config or {}), "modality": "video", "protocol": self.name}, endpoint
        )
        super().__init__(endpoint, token, config, **kwargs)
        # Keep the configured host and any gateway prefix when replacing the API version.
        if self.endpoint:
            if self.endpoint.endswith(("/v1", "/v2")):
                self.endpoint = self.endpoint.rsplit("/", 1)[0]
            self.endpoint += "/v2"

    def capabilities(self):
        caps = super().capabilities()
        caps.param_schema = {**caps.param_schema, "generate_audio": {"enum": [True, False]}}
        caps.max_reference_only_images = caps.max_reference_images
        caps.max_reference_files = H3_FILES
        caps.exclusive_frame_references = True
        caps.aspect_ratio_from_first_frame = caps.max_reference_images > 0
        caps.adaptive_reference_only = True
        caps.features.add("omni_reference")
        videos = min(H3_VIDEOS, self.config["max_reference_videos"])
        audios = min(H3_AUDIOS, self.config["max_reference_audios"])
        if public_base():
            if caps.max_reference_images:
                caps.reference_transports["image"].insert(0, "public_url")
            if videos:
                caps.max_reference_videos = videos
                caps.features.add("video_reference")
                caps.reference_transports["video"] = ["public_url"]
            if audios:
                caps.max_reference_audios = audios
                caps.features.add("audio_reference")
                caps.reference_transports["audio"] = ["public_url"]
        elif videos or audios:
            caps.reference_unavailable_reason = display("generation.h3PublicMedia")
        return caps

    def _validate_references(self, references, caps):
        if problem := reference_error(references, caps):
            raise CapabilityUnsupported(problem)
        durations = {"audio": 0, "video": 0}
        for ref in references:
            if ref.role not in {*_FRAMES, "ref", "reference"}:
                raise CapabilityUnsupported(msg("generation.h3ReferenceRole"))
            if ref.mime and ref.mime not in _MIMES[ref.kind]:
                raise CapabilityUnsupported(msg("generation.h3Format"))
            if ref.size_bytes is not None and ref.size_bytes > _MAX_MB[ref.kind] * 1024**2:
                raise CapabilityUnsupported(msg("generation.h3FileSize"))
            if (
                ref.kind != "audio"
                and ref.width
                and ref.height
                and not (
                    256 <= ref.width <= 5760
                    and 256 <= ref.height <= 5760
                    and 0.4 <= ref.width / ref.height <= 2.5
                )
            ):
                raise CapabilityUnsupported(msg("generation.h3Dimensions"))
            if ref.kind in durations:
                if not ref.duration_ms or not 2000 <= ref.duration_ms <= 15000:
                    raise CapabilityUnsupported(msg("generation.h3ClipDuration"))
                durations[ref.kind] += ref.duration_ms
        if max(durations.values()) > 15000:
            raise CapabilityUnsupported(msg("generation.h3ClipDuration"))

    def validate_request(self, req):
        super().validate_request(req)
        if not req.prompt.strip():
            raise CapabilityUnsupported(msg("adapters.h3VideoRequiresANonEmptySceneDescription"))
        if len(req.prompt) > 7000:
            raise CapabilityUnsupported(msg("generation.h3PromptLimit"))
        if not isinstance(req.provider_params.get("generate_audio", True), bool):
            raise CapabilityUnsupported(msg("generation.h3SoundOption"))
        if type(req.provider_params.get("duration", 4)) is not int:
            raise CapabilityUnsupported(
                msg("adapters.theSelectedParameterValueIsNotSupportedByThe")
            )
        frames = any(ref.role in _FRAMES for ref in req.references)
        schema = self.config["param_schema"]
        required = (
            ("duration", "resolution") if frames else ("duration", "resolution", "aspect_ratio")
        )
        if any(not schema[key]["enum"] for key in required):
            raise CapabilityUnsupported(
                msg("adapters.theConfiguredDurationClarityOrRatioDoesNotMatchThe")
            )
        if frames and req.provider_params.get("aspect_ratio"):
            raise CapabilityUnsupported(msg("adapters.theFirstAndLastFrameVideosFollowTheScale"))
        if not req.references and (
            req.provider_params.get("aspect_ratio") == "adaptive"
            or not any(v != "adaptive" for v in schema["aspect_ratio"]["enum"])
        ):
            raise CapabilityUnsupported(msg("generation.h3TextRatio"))

    def submit(self, req):
        # Jobs already queued by the old adapter encoded a single generic image as a frame.
        if self.config.get("legacy_h3_frames") and len(req.references) == 1:
            first = req.references[0]
            if first.kind == "image" and first.role in {"ref", "reference"}:
                req = req.model_copy(
                    update={"references": [first.model_copy(update={"role": "first_frame"})]}
                )
        self.validate_request(req)
        options = req.provider_params
        schema = self.config["param_schema"]
        content = [{"type": "text", "text": req.prompt}]
        frames = any(r.role in _FRAMES for r in req.references)
        for ref in req.references:
            # A fallback route may also need an inline image. Prefer a scoped URL
            # here when available so several large images fit in one V2 request.
            if (
                ref.kind == "image"
                and ref.data_url
                and not (public_base() and len(ref.blob_hash) == 64)
            ):
                url = self._image(ref)
                if len(url.partition(",")[2]) > 4 * (30 * 1024 * 1024 // 3):
                    raise CapabilityUnsupported(msg("adapters.eachReferenceImageInH3CanBeUp"))
            else:
                try:
                    url = reference_url(ref.blob_hash)
                except ValueError as exc:
                    raise CapabilityUnsupported(msg("generation.h3PublicMedia")) from exc
            field = f"{ref.kind}_url"
            role = ref.role if ref.role in _FRAMES else f"reference_{ref.kind}"
            content.append({"type": field, "role": role, field: {"url": url}})
        ratios = schema["aspect_ratio"]["enum"]
        if frames:
            ratio = "adaptive"
        elif req.references:
            ratio = options.get("aspect_ratio", "adaptive" if "adaptive" in ratios else ratios[0])
        else:
            ratio = options.get("aspect_ratio", next(v for v in ratios if v != "adaptive"))
        body = {
            "model": self.config["model"],
            "content": content,
            "duration": options.get("duration", min(schema["duration"]["enum"])),
            "resolution": options.get("resolution", schema["resolution"]["enum"][0]),
            "ratio": ratio,
        }
        if "generate_audio" in options:
            body["generate_audio"] = options["generate_audio"]
        if req.references and len(json.dumps(body, ensure_ascii=False).encode()) > 64 * 1024**2:
            raise CapabilityUnsupported(msg("adapters.theTotalSizeOfTheImageExceedsTheMaximum"))
        data = self._request("POST", "/video_generation", json=body)
        task_id = data.get("task_id")
        if not isinstance(task_id, str) or not task_id.strip():
            raise ProviderError(msg("adapters.minimaxH3HasNotReturnedTheTaskNumber"))
        return JobHandle(external_job_id=task_id)

    def poll(self, handle):
        path = "/query/video_generation/" + quote(handle.external_job_id, safe="")
        data = self._request("GET", path)
        task = data.get("task")
        if not isinstance(task, dict) or task.get("id") != handle.external_job_id:
            raise ProviderError(msg("adapters.theReturnedTaskFromMinimaxH3DoesNot"))
        status = task.get("status")
        if status in ("queued", "running"):
            return GenerationResult.in_progress(status)
        if status in ("failed", "cancelled"):
            if isinstance(task.get("content"), dict) and task["content"].get("url"):
                raise ProviderError(
                    msg("adapters.minimaxReturnedInconsistentTaskStatusAndResultsPleaseVerify")
                )
            return _failed_task(task)
        if status != "succeeded":
            raise ProviderError(msg("adapters.minimaxH3TaskStatusIsCurrentlyUnavailablePlease"))
        content = task.get("content")
        url = content.get("url") if isinstance(content, dict) else None
        return GenerationResult(status="succeeded", outputs=[self._output(url)])
