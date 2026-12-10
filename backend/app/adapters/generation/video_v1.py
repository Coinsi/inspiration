"""Explicit JSON video.v1 text-to-video protocol; never infer it from a model name.

Reference media use short-lived public URLs, minted only at submission time.
"""

from app.adapters.contracts import Capabilities, JobHandle, generation_registry, reference_error
from app.adapters.generation.openai_video import OpenAIVideoProvider
from app.core.errors import CapabilityUnsupported, ProviderError
from app.core.localization import display, msg


@generation_registry.register("video_v1")
class VideoV1Provider(OpenAIVideoProvider):
    name = "video_v1"
    content_query = "?download=1"
    content_redirects = True

    def capabilities(self):
        from app.modules.media.generation_reference import public_base

        refs = min(int(self.config.get("max_reference_images", 0)), 14)
        videos = min(int(self.config.get("max_reference_videos", 0)), 10)
        reason = None
        if not refs and not videos:
            reason = display('generation.thisModelHasNotYetEnabledReferenceImagesOr')
        elif not public_base():
            reason = (
                display('generation.thisSupplierOnlyAcceptsPublicHttpsReferenceMaterialLinks')
            )
            refs = 0
            videos = 0
        return Capabilities(
            modalities={"video"},
            features=({"reference", "img2img"} if refs else set())
            | ({"video_reference"} if videos else set()),
            max_reference_images=refs,
            max_reference_videos=videos,
            reference_transports={"image": ["public_url"], "video": ["public_url"]},
            reference_unavailable_reason=reason,
            max_video_seconds=self.config.get("max_video_seconds", 30),
            param_schema=self.config.get("param_schema", {}),
            strict_parameters=True,
        )

    def validate_request(self, req):
        if req.request_type != "video" or req.count != 1:
            raise CapabilityUnsupported(msg('adapters.videoV1GeneratesOneVideoPerRequestSet'))
        if req.mask:
            raise CapabilityUnsupported(msg('adapters.theVideoV1DoesNotSupportMaskInput'))
        if req.references:
            caps = self.capabilities()
            if problem := reference_error(req.references, caps):
                raise CapabilityUnsupported(problem)
            if any(r.role not in ("ref", "reference") for r in req.references):
                raise CapabilityUnsupported(
                    msg("adapters.thisAccessUsesAGeneralReferenceImageAndDoes")
                )
        values = req.provider_params
        if set(values) - {"duration", "resolution", "aspect_ratio"}:
            raise CapabilityUnsupported(
                msg("adapters.videoV1SupportsParametersForDurationResolutionAndAspect")
            )
        if "duration" not in values:
            raise CapabilityUnsupported(
                msg("adapters.pleaseSpecifyTheVideoDurationAvoidUsingTheDefault")
            )
        for key, value in values.items():
            if value not in self.config.get("param_schema", {}).get(key, {}).get("enum", []):
                raise CapabilityUnsupported(
                    msg("adapters.theCurrentModelDoesNotDeclareSupportForThisParameter", value=key)
                )

    def estimate_cost(self, req):
        self.validate_request(req)
        return super().estimate_cost(req)

    def submit(self, req):
        self.validate_request(req)
        fields = {
            "version": "video.v1",
            "model": self.config["model"],
            "operation": "text_to_video",
            "prompt": req.prompt,
            "duration_seconds": req.provider_params["duration"],
        }
        for name in ("resolution", "aspect_ratio"):
            if name in req.provider_params:
                fields[name] = req.provider_params[name]
        if req.references:
            from app.modules.media.generation_reference import reference_url

            if any(
                r.kind == "image"
                and (
                    not r.data_url
                    or not r.data_url.startswith(
                        ("data:image/png;", "data:image/jpeg;", "data:image/webp;")
                    )
                )
                for r in req.references
            ):
                raise CapabilityUnsupported(msg('adapters.theReferenceImageMustBeAReadOnlyPng'))
            if any(
                r.kind == "video" and r.mime not in {"video/mp4", "video/webm", "video/quicktime"}
                for r in req.references
            ):
                raise CapabilityUnsupported(msg('adapters.theReferenceVideoMustBeAVerifiedMp4Webm'))
            fields["operation"] = (
                "video_to_video"
                if any(r.kind == "video" for r in req.references)
                else "image_to_video"
            )
            fields["media_inputs"] = [
                {"kind": r.kind, "role": "reference", "url": reference_url(r.blob_hash)}
                for r in req.references
            ]
        result = self._request("POST", "/videos", json=fields)
        if not isinstance(result.get("id"), str) or not result["id"]:
            raise ProviderError(msg('adapters.theTaskNumberWasNotReturnedByTheVideo'))
        return JobHandle(external_job_id=result["id"])
