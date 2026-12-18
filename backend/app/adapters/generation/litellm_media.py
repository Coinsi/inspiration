"""Multi-provider SDK media adapter; persistent jobs remain owned by Inspiration."""

import base64
import uuid
from io import BytesIO

from app.adapters.contracts import (
    Capabilities,
    CostEstimate,
    GenerationProvider,
    GenerationResult,
    JobHandle,
    Output,
    generation_registry,
    reference_error,
)
from app.adapters.generation.reference_transport import image_file
from app.adapters.model_sdk import connection, failure, sdk, single_submission_client
from app.core.errors import CapabilityUnsupported, ProviderError
from app.core.localization import msg

# Only API-key providers compatible with our channel credential contract are exposed.
# SDK-supported IAM/service-account providers need a separate credential contract.
SDK_PROVIDERS = {
    "text": ("openai", "anthropic", "gemini", "deepseek", "mistral", "groq", "xai", "openrouter"),
    "image": (
        "openai", "gemini", "fal_ai", "recraft", "black_forest_labs", "openrouter", "dashscope",
    ),
    "video": ("openai", "gemini", "runwayml", "fal_ai"),
}


@generation_registry.register("litellm")
class LiteLLMMediaProvider(GenerationProvider):
    name = "litellm"

    def __init__(self, endpoint=None, token=None, config=None, **_):
        self.endpoint, self.token = endpoint, token
        self.config = config or {}
        self.provider = self.config.get("sdk_provider", "openai")
        self.model = self.config.get("model", "")
        self.modality = self.config.get("modality", "image")

    def _adapter(self, *, edit=False):
        library = sdk()
        from litellm.utils import ProviderConfigManager

        if self.provider not in SDK_PROVIDERS.get(self.modality, ()):
            raise CapabilityUnsupported(
                msg("adapters.theCurrentIntegrationMethodDoesNotSupportTheSelectedSupplier")
            )
        factory = (
            ProviderConfigManager.get_provider_video_config
            if self.modality == "video"
            else ProviderConfigManager.get_provider_image_edit_config
            if edit
            else ProviderConfigManager.get_provider_image_generation_config
        )
        adapter = factory(model=self.model, provider=library.LlmProviders(self.provider))
        if adapter is None:
            raise CapabilityUnsupported(msg('adapters.theInstalledSdkDoesNotSupportThisFeatureOf'))
        return adapter

    def capabilities(self):
        images = min(
            int(self.config.get("max_reference_images", 0)), 1 if self.modality == "video" else 16
        )
        features = set()
        if images:
            self._adapter(edit=True)
            features.update({"reference", "img2img"})
            if self.modality == "video":
                features.add("first_frame")
            elif self.config.get("mask_editing"):
                features.add("inpaint")
        return Capabilities(
            strict_parameters=True,
            modalities={self.modality},
            features=features,
            max_reference_images=images,
            reference_transports={"image": ["multipart"]} if images else {},
            max_video_seconds=self.config.get("max_video_seconds", 10),
            param_schema=self.config.get("param_schema", {}),
        )

    def validate_request(self, req):
        if req.request_type != self.modality:
            raise CapabilityUnsupported(msg('adapters.thePurposeOfTheModelDoesNotMatchThe'))
        if req.count < 1 or (self.modality == "video" and req.count != 1):
            raise CapabilityUnsupported(msg('adapters.eachVideoTaskCanGenerateOnlyOneResult'))
        error = reference_error(req.references, self.capabilities())
        if error:
            raise CapabilityUnsupported(error)
        if req.mask and (not req.references or not self.config.get("mask_editing")):
            raise CapabilityUnsupported(msg('adapters.thisModelDoesNotHaveMaskEditingEnabledOr'))
        if req.negative or req.seed is not None:
            raise CapabilityUnsupported(msg('adapters.thisSdkIntegrationHasNotYetOpenedUpNegative'))
        values = {**req.params, **req.provider_params}
        allowed = {"duration", "size"} if self.modality == "video" else {"size", "quality"}
        if set(values) - allowed:
            raise CapabilityUnsupported(msg('adapters.theRequestContainsUnopenedSdkParameters'))
        adapter = self._adapter(edit=bool(req.references))
        supported = set(adapter.get_supported_openai_params(self.model))
        requested = {"seconds" if key == "duration" else key for key in values}
        if req.mask:
            requested.add("mask")
        if req.references and self.modality == "video":
            requested.add("input_reference")
        if requested - supported:
            raise CapabilityUnsupported(
                msg("adapters.theSelectedParameterOrReferenceMaterialIsNotSupported")
            )

    def estimate_cost(self, req):
        self.validate_request(req)
        return CostEstimate(points=0, detail={"pricing": "unknown"})

    def submit(self, req):
        self.validate_request(req)
        params = connection(self.endpoint, self.token, self.provider)
        if self.provider == "dashscope" and self.modality == "image" and self.endpoint:
            params["api_base"] = (
                self.endpoint.rstrip("/") + "/services/aigc/multimodal-generation/generation"
            )
        params.update(model=self.model, prompt=req.prompt)
        params.update({**req.params, **req.provider_params})
        images = [BytesIO(image_file(ref)[1]) for ref in req.references]
        try:
            if self.modality == "video":
                if "duration" in params:
                    params["seconds"] = str(params.pop("duration"))
                if images:
                    params["input_reference"] = images[0]
                result = sdk().video_generation(**params)
                if not result.id:
                    raise ProviderError(
                        msg("adapters.theVideoServiceDidNotReturnTheTaskIdentifier")
                    )
                # SDK IDs include provider/model needed to resume after process restart.
                return JobHandle(external_job_id=result.id)
            params["n"] = req.count
            if images:
                params["image"] = images if len(images) > 1 else images[0]
                if req.mask:
                    params["mask"] = image_file(req.mask)[1]
                result = sdk().image_edit(**params)
            else:
                if self.provider == "openai":
                    # Some SDK versions reset image retries even on a supplied client.
                    # Fence the request-local transport to prevent paid replays.
                    with single_submission_client(self.endpoint, self.token) as client:
                        result = sdk().image_generation(client=client, **params)
                else:
                    result = sdk().image_generation(**params)
            return JobHandle(
                external_job_id="sdk-image-" + uuid.uuid4().hex, raw=result.model_dump(mode="json")
            )
        except ProviderError:
            raise
        except Exception as exc:
            if getattr(exc, "status_code", None) in (401, 403, 404, 429):
                from app.modules.generation.model_routing import SubmissionRejected

                raise SubmissionRejected.for_status(
                    failure(exc, "生成服务拒绝提交").message, exc.status_code
                ) from None
            raise failure(exc, "生成提交") from None

    def poll(self, handle):
        if self.modality == "image":
            outputs = []
            for item in handle.raw.get("data", []):
                if item.get("b64_json"):
                    outputs.append(Output(data=base64.b64decode(item["b64_json"], validate=True)))
                elif item.get("url"):
                    outputs.append(Output(url=item["url"]))
            if not outputs:
                raise ProviderError(msg('adapters.theImageServiceReturnedNoUsableResult'))
            return GenerationResult(
                status="succeeded", outputs=outputs, cost_raw=handle.raw.get("usage")
            )
        params = connection(self.endpoint, self.token, self.provider)
        try:
            result = sdk().video_status(video_id=handle.external_job_id, **params)
            if result.status in ("queued", "in_progress", "processing"):
                return GenerationResult.in_progress(result.status)
            if result.status in ("canceled", "cancelled"):
                return GenerationResult.confirmed_failure(
                    "供应商已取消视频生成", kind="provider_canceled"
                )
            if result.status == "failed":
                return GenerationResult.confirmed_failure(
                    "供应商确认视频生成失败，请查看渠道任务记录"
                )
            if result.status != "completed":
                raise ProviderError(
                    msg("adapters.theVideoServiceReturnedAnUnknownStatusPleaseRetain")
                )
            content = sdk().video_content(video_id=handle.external_job_id, **params)
            if not isinstance(content, bytes) or not content or len(content) > 256 * 1024 * 1024:
                raise ProviderError(msg('adapters.videoResultIsEmptyOrExceeds256MbLimit'))
            return GenerationResult(
                status="succeeded", outputs=[Output(data=content, type="video")]
            )
        except ProviderError:
            raise
        except Exception as exc:
            raise failure(exc, "视频结果读取") from None
