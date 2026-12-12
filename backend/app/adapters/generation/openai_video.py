"""OpenAI-compatible multipart /videos task protocol. No vendor-name inference."""

import re
from urllib.parse import quote

import httpx

from app.adapters.contracts import (
    Capabilities,
    CostEstimate,
    GenerationProvider,
    GenerationResult,
    JobHandle,
    Output,
    generation_registry,
)
from app.adapters.generation import read_errors
from app.core.errors import CapabilityUnsupported, ProviderError
from app.core.localization import display, msg


@generation_registry.register("openai_video")
class OpenAIVideoProvider(GenerationProvider):
    name = "openai_video"
    content_query = ""
    content_redirects = False

    def __init__(self, endpoint=None, token=None, config=None, **_):
        self.endpoint = (endpoint or "").rstrip("/")
        self.token = token
        self.config = config or {}

    def capabilities(self):
        refs = bool(self.config.get("max_reference_images"))
        return Capabilities(
            modalities={"video"},
            features={"reference", "img2img", "first_frame"} if refs else set(),
            max_reference_images=1 if refs else 0,
            reference_transports={"image": ["multipart"]} if refs else {},
            max_video_seconds=self.config.get("max_video_seconds", 12),
            param_schema=self.config.get("param_schema", {}),
        )

    def estimate_cost(self, req):
        if req.request_type != "video" or req.count != 1:
            raise CapabilityUnsupported(msg('adapters.forTheVideosProtocolCreateOneVideoEachTime'))
        return CostEstimate(
            points=0,
            detail={"pricing": "unknown", "message": display("generation.unconfiguredPrice")},
        )

    def _request(self, method, path, **kwargs):
        if not self.endpoint or not self.token:
            raise ProviderError(msg('adapters.setTheChannelAddressAndKeyFirst'))
        try:
            with httpx.Client(timeout=120, follow_redirects=False) as client:
                response = client.request(
                    method,
                    self.endpoint + path,
                    headers={"Authorization": "Bearer " + self.token},
                    **kwargs,
                )
            if not response.is_success:
                try:
                    detail = self._error_message(response.json())
                except ValueError:
                    detail = ""
                suffix = f"：{detail}" if detail else ""
                if method == "POST" and response.status_code in (401, 403, 404, 429):
                    from app.modules.generation.model_routing import SubmissionRejected

                    raise SubmissionRejected.for_status(
                        f"视频服务拒绝提交（HTTP {response.status_code}），未创建任务{suffix}",
                        response.status_code,
                    )
                raise read_errors.http_error(
                    method, response.status_code, msg(
                        "adapters.videoServiceRequestFailedHttpStatusCodeSuffix",
                        status_code=response.status_code,
                        suffix=suffix,
                    )
                )
            return response.json()
        except ProviderError:
            raise
        except Exception as exc:
            raise read_errors.connection_error(
                method, exc, msg("adapters.theFormatOfTheVideoServiceConnectionOrResponse")
            ) from None

    def _error_message(self, data):
        """Keep actionable vendor errors without persisting credentials or signed URLs."""
        if not isinstance(data, dict):
            return ""
        error = data.get("error")
        message = error.get("message") if isinstance(error, dict) else error
        if not isinstance(message, str):
            return ""
        if self.token:
            message = message.replace(self.token, "[已隐藏密钥]")
        message = re.sub(r"https?://\S+", "[服务地址]", message)
        message = re.sub(r"(?i)bearer\s+\S+|sk-[\w-]+", "[已隐藏密钥]", message)
        return " ".join(message.split())[:500]

    def submit(self, req):
        self.estimate_cost(req)
        values = dict(req.provider_params)
        if set(values) - {"duration", "size"}:
            raise CapabilityUnsupported(
                msg("adapters.videosProtocolOnlySupportsParametersForDurationAndScreen")
            )
        fields = {"model": self.config["model"], "prompt": req.prompt}
        if "duration" in values:
            fields["seconds"] = str(values["duration"])
        if "size" in values:
            fields["size"] = str(values["size"])
        files = [(k, (None, v)) for k, v in fields.items()]
        if req.references:
            if len(req.references) != 1 or not self.config.get("max_reference_images"):
                raise CapabilityUnsupported(
                    msg("adapters.theCurrentModelOnlySupportsOneDeclaredReferenceImage")
                )
            from app.adapters.generation.reference_transport import image_file

            files.append(("input_reference", image_file(req.references[0])))
        result = self._request("POST", "/videos", files=files)
        if not isinstance(result.get("id"), str) or not result["id"]:
            raise ProviderError(msg('adapters.theTaskNumberWasNotReturnedByTheVideo'))
        return JobHandle(external_job_id=result["id"])

    def poll(self, handle):
        path = "/videos/" + quote(handle.external_job_id, safe="")
        data = self._request("GET", path)
        if data.get("id") and data["id"] != handle.external_job_id:
            raise ProviderError(msg('adapters.theVideoServiceHasReturnedReceiptsForOtherTasks'))
        status = data.get("status")
        if status in ("queued", "pending", "in_progress", "running", "processing"):
            return GenerationResult.in_progress(status)
        if status in ("failed", "canceled", "cancelled"):
            canceled = status != "failed"
            return GenerationResult.confirmed_failure(
                self._error_message(data)
                or ("供应商已取消视频生成" if canceled else "供应商确认视频生成失败"),
                kind="provider_canceled" if canceled else "provider_failure",
            )
        if status not in ("completed", "succeeded"):
            # Unknown state is a protocol/query problem, not proof of a failed generation.
            # Raising preserves the accepted handle so retry only polls this same task.
            raise ProviderError(
                msg('adapters.theVideoServiceReturnedAnUnrecognizableTaskStatusPleaseVerify')
            )
        return self._download(path)

    def _download(self, path):
        try:
            with httpx.Client(
                timeout=120, follow_redirects=self.content_redirects, max_redirects=5
            ) as client:
                with client.stream(
                    "GET",
                    self.endpoint + path + "/content" + self.content_query,
                    headers={"Authorization": "Bearer " + self.token},
                ) as response:
                    if not response.is_success:
                        raise read_errors.http_error(
                            "GET", response.status_code, msg(
                                "adapters.videoHasBeenCompletedButDownloadFailedHttpStatus",
                                status_code=response.status_code,
                            )
                        )
                    raw = bytearray()
                    for chunk in response.iter_bytes():
                        raw.extend(chunk)
                        if len(raw) > 256 * 1024 * 1024:
                            raise ProviderError(
                                msg("adapters.theVideoExceedsTheCurrentSingleReceptionLimitOf256")
                            )
            return GenerationResult(
                status="succeeded",
                outputs=[
                    Output(data=bytes(raw), type="video", meta={"model": self.config["model"]})
                ],
            )
        except ProviderError:
            raise
        except Exception as exc:
            raise read_errors.connection_error(
                "GET", exc,
                msg("adapters.videoCompletedButDownloadInterruptedPleaseCheckTheUpstream"),
            ) from None

    # No standard upstream cancellation contract. Local cancellation does not promise a refund.
