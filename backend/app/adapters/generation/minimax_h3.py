"""MiniMax H3 video generation and polling via the asynchronous V2 API."""

import json
from urllib.parse import quote

from app.adapters.contracts import GenerationResult, JobHandle, generation_registry
from app.adapters.generation.native_media import NativeMedia
from app.core.errors import CapabilityUnsupported, ProviderError
from app.core.localization import msg
from app.modules.generation.minimax_models import H3_PROTOCOL, video_profile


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
    max_refs = 2
    supports_single_last_frame = True
    allowed_parameters = {"duration", "resolution", "aspect_ratio"}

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
        caps.aspect_ratio_from_image = caps.max_reference_images > 0
        return caps

    def validate_request(self, req):
        super().validate_request(req)
        if not req.prompt.strip():
            raise CapabilityUnsupported(msg('adapters.h3VideoRequiresANonEmptySceneDescription'))
        if any(ref.kind != "image" for ref in req.references):
            raise CapabilityUnsupported(
                msg("adapters.theCurrentH3VideoIntegrationSupportsTheFirstAnd")
            )
        schema = self.config["param_schema"]
        required = ("duration", "resolution") if req.references else self.allowed_parameters
        if any(not schema[key]["enum"] for key in required):
            raise CapabilityUnsupported(
                msg('adapters.theConfiguredDurationClarityOrRatioDoesNotMatchThe')
            )
        if req.references and req.provider_params.get("aspect_ratio"):
            raise CapabilityUnsupported(msg('adapters.theFirstAndLastFrameVideosFollowTheScale'))

    def submit(self, req):
        self.validate_request(req)
        options = req.provider_params
        schema = self.config["param_schema"]
        content = [{"type": "text", "text": req.prompt}]
        for ref in req.references:
            url = self._image(ref)
            if len(url.partition(",")[2]) > 4 * (30 * 1024 * 1024 // 3):
                raise CapabilityUnsupported(msg('adapters.eachReferenceImageInH3CanBeUp'))
            content.append(
                {
                    "type": "image_url",
                    "role": "last_frame" if ref.role == "last_frame" else "first_frame",
                    "image_url": {"url": url},
                }
            )
        body = {
            "model": self.config["model"],
            "content": content,
            "duration": options.get("duration", min(schema["duration"]["enum"])),
            "resolution": options.get("resolution", schema["resolution"]["enum"][0]),
            # Text-only H3 requires an explicit ratio; frame-based H3 infers it from the image.
            "ratio": "adaptive"
            if req.references
            else options.get("aspect_ratio", schema["aspect_ratio"]["enum"][0]),
        }
        if req.references and len(json.dumps(body, ensure_ascii=False).encode()) > 64 * 1024**2:
            raise CapabilityUnsupported(msg('adapters.theTotalSizeOfTheImageExceedsTheMaximum'))
        data = self._request("POST", "/video_generation", json=body)
        task_id = data.get("task_id")
        if not isinstance(task_id, str) or not task_id.strip():
            raise ProviderError(msg('adapters.minimaxH3HasNotReturnedTheTaskNumber'))
        return JobHandle(external_job_id=task_id)

    def poll(self, handle):
        path = "/query/video_generation/" + quote(handle.external_job_id, safe="")
        data = self._request("GET", path)
        task = data.get("task")
        if not isinstance(task, dict) or task.get("id") != handle.external_job_id:
            raise ProviderError(msg('adapters.theReturnedTaskFromMinimaxH3DoesNot'))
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
            raise ProviderError(msg('adapters.minimaxH3TaskStatusIsCurrentlyUnavailablePlease'))
        content = task.get("content")
        url = content.get("url") if isinstance(content, dict) else None
        return GenerationResult(status="succeeded", outputs=[self._output(url)])
