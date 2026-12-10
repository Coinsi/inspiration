"""JSON media protocols used by the built-in provider directory.

Only the initial submit creates a paid job. Polling reconstructs its route from the
persisted handle and never needs to replay a prompt or upload.
"""

import json
import re
import time
import uuid
from urllib.parse import parse_qs, quote, urlsplit

import jwt

from app.adapters.contracts import GenerationResult, JobHandle, reference_error
from app.adapters.generation import video_specs
from app.adapters.generation.native_media import NativeMedia
from app.adapters.generation.openai_video import OpenAIVideoProvider
from app.adapters.generation.reference_transport import image_file
from app.core.errors import CapabilityUnsupported, ProviderError
from app.core.localization import display, msg
from app.core.media_limits import GENERATION_REFERENCE_LIMIT


def path_segment(value):
    if (
        not isinstance(value, str)
        or not re.fullmatch(r"[\w.-]{1,256}", value, re.ASCII)
        or value in {".", ".."}
    ):
        raise ProviderError(msg('adapters.invalidFormatOfModelOrTaskNumber'))
    return quote(value, safe="")


def first(values):
    return values[0] if isinstance(values, list) and values else None


class JsonMedia(NativeMedia):
    resumable = True
    max_refs = 0

    def submit(self, req):
        self.validate_request(req)
        path, body = self.submission(req)
        reply = self._request("POST", path, json=body)
        return self.accepted(reply, path)

    def body(self, req):
        return {"model": self.config["model"], "prompt": req.prompt, **req.provider_params}

    @staticmethod
    def handle(task):
        if not isinstance(task, str) or not task or len(task) > 1024:
            raise ProviderError(msg('adapters.supplierHasNotReturnedAValidTaskNumberPlease'))
        return JobHandle(external_job_id=task)

    def progress(self, state, url=None):
        if not isinstance(state, str):
            raise ProviderError(
                msg("adapters.taskStatusIsCurrentlyUnavailablePleaseContinueSearchingFor")
            )
        state = state.lower()
        if state in {
            "queued",
            "queueing",
            "submitted",
            "created",
            "pending",
            "running",
            "processing",
            "in_progress",
            "in_queue",
            "starting",
            "rendering",
        }:
            return GenerationResult.in_progress(state)
        if state in {"expired", "timeout", "deleted"}:
            raise ProviderError(msg('adapters.theSupplierSTaskRecordHasExpiredTimedOut'))
        if state in {
            "failed",
            "fail",
            "error",
            "canceled",
            "cancelled",
            "request moderated",
            "content moderated",
        }:
            if url:
                raise ProviderError(msg('adapters.theFailureStatusAndResultsReturnedByTheSupplier'))
            if state in {"canceled", "cancelled"}:
                return GenerationResult.confirmed_failure(
                    "供应商已取消生成", kind="provider_canceled"
                )
            if state in {"request moderated", "content moderated"}:
                return GenerationResult.confirmed_failure(
                    "本次生成未通过供应商的内容审核", kind="content_moderation"
                )
            return GenerationResult.confirmed_failure("供应商确认生成失败，请查看供应商任务记录")
        if state in {"completed", "success", "succeeded", "succeed", "done", "ready"}:
            return GenerationResult(status="succeeded", outputs=[self._output(url)])
        raise ProviderError(msg('adapters.supplierReturnedAnUnrecognizedTaskStatusYouCanContinue'))


class SyncImage(JsonMedia):
    modality = "image"
    resumable = False

    def accepted(self, reply, path):
        output = self._output(self.result_url(reply))
        return JobHandle(external_job_id="sync-" + uuid.uuid4().hex, raw={"url": output.url})

    @staticmethod
    def result_url(reply):
        return (first(reply.get("data")) or {}).get("url")

    def poll(self, handle):
        return self.progress("completed", handle.raw.get("url"))


class MiniMaxImage(SyncImage):
    name = "minimax_image"
    max_refs = 1
    allowed_parameters = {"aspect_ratio"}

    def submission(self, req):
        body = {**self.body(req), "response_format": "url", "n": 1}
        if req.references:
            body["subject_reference"] = [
                {"type": "character", "image_file": self._image(req.references[0])}
            ]
        return "/image_generation", body

    def result_url(self, reply):
        if reply.get("base_resp", {}).get("status_code") != 0:
            raise ProviderError(msg('adapters.minimaxReturnedNoImageCheckModelPermissionsAndThe'))
        return first(reply.get("data", {}).get("image_urls"))


class ZhipuImage(SyncImage):
    name = "zhipu_image"
    allowed_parameters = {"size"}

    def submission(self, req):
        return "/images/generations", self.body(req)


class ZhipuVideo(JsonMedia):
    name = "zhipu_video"
    max_refs = 2
    allowed_parameters = {"duration", "size"}

    def submission(self, req):
        body = self.body(req)
        if req.references:
            ordered = sorted(req.references, key=lambda ref: ref.role == "last_frame")
            images = [self._image(ref) for ref in ordered]
            body["image_url"] = images[0] if len(images) == 1 else images
        return "/videos/generations", body

    def accepted(self, reply, path):
        return self.handle(reply.get("id"))

    def poll(self, handle):
        data = self._request("GET", "/async-result/" + path_segment(handle.external_job_id))
        item = first(data.get("video_result")) or {}
        return self.progress(data.get("task_status"), item.get("url"))


class XaiImage(SyncImage):
    name = "xai_image"
    max_refs = 1
    allowed_parameters = {"aspect_ratio", "resolution"}

    @classmethod
    def image_limit(cls, model):
        return 5 if model == "grok-imagine-image-2.0" else cls.max_refs

    def submission(self, req):
        body = self.body(req)
        if req.references:
            images = [{"url": self._image(ref), "type": "image_url"} for ref in req.references]
            if len(images) == 1:
                body["image"] = images[0]
            else:
                body["images"] = images
            return "/images/edits", body
        return "/images/generations", body


class XaiVideo(JsonMedia):
    name = "xai_video"
    max_refs = 1
    allowed_parameters = {"aspect_ratio", "duration", "resolution"}

    def submission(self, req):
        body = self.body(req)
        if req.references:
            body["image"] = {"url": self._image(req.references[0])}
        return "/videos/generations", body

    def accepted(self, reply, path):
        return self.handle(reply.get("request_id"))

    def poll(self, handle):
        reply = self._request("GET", "/videos/" + path_segment(handle.external_job_id))
        return self.progress(reply.get("status"), (reply.get("video") or {}).get("url"))


class WaveSpeedImage(JsonMedia):
    name = "wavespeed_image"
    modality = "image"
    allowed_parameters = {"size"}

    def submission(self, req):
        segments = self.config["model"].split("/")
        if len(segments) < 2:
            raise CapabilityUnsupported(
                msg("adapters.copyTheModelIdContainingTheServiceProviderPrefix")
            )
        return "/" + "/".join(path_segment(s) for s in segments), {
            "prompt": req.prompt,
            **req.provider_params,
        }

    def accepted(self, reply, path):
        return self.handle(reply.get("data", {}).get("id"))

    def poll(self, handle):
        reply = self._request(
            "GET", "/predictions/" + path_segment(handle.external_job_id) + "/result"
        )
        data = reply.get("data", {})
        return self.progress(data.get("status"), first(data.get("outputs")))


class ViduVideo(JsonMedia):
    name = "vidu_video"
    max_refs = 1
    multi_image_models = {"viduq3-turbo", "viduq2-pro"}
    allowed_parameters = {"duration", "resolution", "aspect_ratio"}

    def _headers(self):
        return {"Authorization": "Token " + self.token}

    @classmethod
    def image_limit(cls, model):
        return 7 if model in cls.multi_image_models else cls.max_refs

    def capabilities(self):
        caps = super().capabilities()
        caps.exclusive_frame_references = self.config.get("model") in self.multi_image_models
        return caps

    def _validate_references(self, references, caps):
        if not caps.exclusive_frame_references:
            return super()._validate_references(references, caps)
        from app.adapters.contracts import reference_error

        if problem := reference_error(references, caps):
            raise CapabilityUnsupported(problem)

    def submission(self, req):
        body = self.body(req)
        if not req.references:
            return "/text2video", body
        refs = sorted(req.references, key=lambda ref: ref.role == "last_frame")
        body["images"] = [self._image(ref) for ref in refs]
        if len(json.dumps(body, ensure_ascii=False).encode()) > 20_000_000:
            raise CapabilityUnsupported(msg('adapters.theEncodedRequestExceedsViduS20MbLimit'))
        if self.config.get("model") in self.multi_image_models:
            if any(ref.role == "last_frame" for ref in refs):
                return "/start-end2video", body
            if all(ref.role in ("reference", "ref") for ref in refs):
                return "/reference2video", body
        return "/img2video", body

    def accepted(self, reply, path):
        return self.handle(reply.get("task_id"))

    def poll(self, handle):
        reply = self._request(
            "GET", "/tasks/" + path_segment(handle.external_job_id) + "/creations"
        )
        return self.progress(reply.get("state"), (first(reply.get("creations")) or {}).get("url"))


class HeyGenVideo(JsonMedia):
    name = "heygen_video"
    max_refs = 1
    allowed_parameters = {"duration", "aspect_ratio", "resolution"}

    def _headers(self):
        return {"X-Api-Key": self.token}

    def submission(self, req):
        body = {**self.body(req), "mode": "text_to_video"}
        if req.references:
            mime, encoded = self._image(req.references[0]).split(",", 1)
            body.update(
                mode="image_to_video",
                image={"type": "base64", "media_type": mime[5:-7], "data": encoded},
            )
        return "/models/videos", body

    def accepted(self, reply, path):
        return self.handle(reply.get("data", reply).get("video_id"))

    def poll(self, handle):
        reply = self._request("GET", "/models/videos/" + path_segment(handle.external_job_id))
        data = reply.get("data", reply)
        return self.progress(data.get("status"), data.get("video_url"))


class Kling(JsonMedia):
    max_refs = 1

    def _headers(self):
        access, separator, secret = self.token.partition(":")
        if not separator or not access or not secret:
            raise CapabilityUnsupported(msg('adapters.pleaseFillInTheAccessKeyAndSecretKey'))
        now = int(time.time())
        token = jwt.encode(
            {"iss": access, "exp": now + 300, "nbf": now - 5}, secret, algorithm="HS256"
        )
        return {"Authorization": "Bearer " + token}

    def submission(self, req):
        path = (
            "/images/generations"
            if self.modality == "image"
            else ("/videos/image2video" if req.references else "/videos/text2video")
        )
        body = {"model_name": self.config["model"], "prompt": req.prompt, **req.provider_params}
        if "duration" in body:
            body["duration"] = str(body["duration"])
        if req.references:
            body["image"] = self._image(req.references[0]).split(",", 1)[1]
        return path, body

    @staticmethod
    def task(reply):
        if reply.get("code") != 0:
            raise ProviderError(msg('adapters.theLingInterfaceHasNotReturnedATaskPlease'))
        return reply.get("data", {})

    def accepted(self, reply, path):
        task_id = self.task(reply).get("task_id")
        return self.handle(path.rsplit("/", 1)[-1] + ":" + path_segment(task_id))

    def poll(self, handle):
        mode, _, task_id = handle.external_job_id.partition(":")
        routes = {
            "generations": "/images/generations/",
            "text2video": "/videos/text2video/",
            "image2video": "/videos/image2video/",
        }
        if mode not in routes:
            raise ProviderError(msg('adapters.unableToRecognizeTheSavedQuingTaskType'))
        data = self.task(self._request("GET", routes[mode] + path_segment(task_id)))
        outputs = (data.get("task_result") or {}).get(
            "images" if self.modality == "image" else "videos"
        )
        return self.progress(data.get("task_status"), (first(outputs) or {}).get("url"))


class KlingImage(Kling):
    name = "kling_image"
    modality = "image"
    allowed_parameters = {"aspect_ratio"}


class KlingVideo(Kling):
    name = "kling_video"
    allowed_parameters = {"aspect_ratio", "duration"}


class BailianVideo(JsonMedia):
    name = "bailian_video"
    max_refs = 1
    allowed_parameters = {"duration", "size", "resolution"}

    @classmethod
    def image_limit(cls, model):
        if model in video_specs.WAN_VIDEO_INPUTS:
            return int(video_specs.WAN_VIDEO_INPUTS[model])
        return cls.max_refs

    def _validate_references(self, references, caps):
        super()._validate_references(references, caps)
        if video_specs.WAN_VIDEO_INPUTS.get(self.config.get("model")) and not references:
            raise CapabilityUnsupported(
                msg("adapters.thisVideoGenerationModelRequiresAFirstFrameImage")
            )

    def _headers(self):
        return {**super()._headers(), "X-DashScope-Async": "enable"}

    def submission(self, req):
        inputs = {"prompt": req.prompt}
        if req.references:
            inputs["img_url"] = self._image(req.references[0])
        return "/services/aigc/video-generation/video-synthesis", {
            "model": self.config["model"],
            "input": inputs,
            "parameters": req.provider_params,
        }

    def accepted(self, reply, path):
        return self.handle(reply.get("output", {}).get("task_id"))

    def poll(self, handle):
        data = self._request("GET", "/tasks/" + path_segment(handle.external_job_id)).get(
            "output", {}
        )
        return self.progress(data.get("task_status"), data.get("video_url"))


class HunyuanVideo(JsonMedia):
    name = "hunyuan_video"
    max_refs = 1
    allowed_parameters = {"duration", "aspect_ratio", "resolution"}

    def capabilities(self):
        caps = super().capabilities()
        caps.aspect_ratio_from_image = True
        return caps

    def _validate_references(self, references, caps):
        super()._validate_references(references, caps)
        for ref in references:
            if (ref.mime and ref.mime not in ("image/jpeg", "image/png")) or (
                ref.size_bytes or 0
            ) > 10 * 1024 * 1024:
                raise CapabilityUnsupported(msg('adapters.theFirstFrameOfTheHunyuanVideoMustBeA'))

    def submission(self, req):
        body = {**self.body(req), **video_specs.output_parameters(self.config, self.endpoint, req)}
        if req.references:
            ref = req.references[0]
            _, data, mime = image_file(ref)
            if mime not in ("image/jpeg", "image/png") or len(data) > 10 * 1024 * 1024:
                raise CapabilityUnsupported(msg('adapters.theFirstFrameOfTheHunyuanVideoMustBeA'))
            body["image"] = ref.data_url
            body.pop("aspect_ratio", None)
        return "/wand/hunyuan-video/generation", body

    def accepted(self, reply, path):
        task_id = reply.get("task_id")
        error = reply.get("error")
        if task_id == "" and reply.get("status") == "failed" and isinstance(error, dict):
            from app.modules.generation.model_routing import SubmissionRejected

            code = str(error.get("code", ""))
            message = "腾讯混元已拒绝创建视频任务"
            if re.fullmatch(r"[A-Za-z0-9._-]{1,64}", code):
                message += f"（错误码 {code}）"
            raise SubmissionRejected(message)
        return self.handle(task_id)

    def poll(self, handle):
        reply = self._request(
            "GET", "/wand/hunyuan-video/tasks/" + path_segment(handle.external_job_id)
        )
        return self.progress(reply.get("status"), (first(reply.get("videos")) or {}).get("url"))


class HappyWanVideo(BailianVideo):
    def __init__(self, endpoint=None, token=None, config=None, **kwargs):
        super().__init__(
            video_specs.happywan_endpoint(endpoint, (config or {}).get("workspace_id")),
            token, config, **kwargs,
        )

    name = "happywan_video"
    supports_single_last_frame = True
    max_refs = GENERATION_REFERENCE_LIMIT
    allowed_parameters = {"duration", "aspect_ratio", "resolution"}

    def capabilities(self):
        from app.modules.media.generation_reference import public_base

        caps = super().capabilities()
        caps.exclusive_frame_references = True
        caps.standalone_last_frame = True
        caps.aspect_ratio_from_first_frame = True
        videos = min(10, self.config.get("max_reference_videos", 0))
        if videos and public_base():
            caps.max_reference_videos = videos
            caps.features.add("video_reference")
            caps.reference_transports["video"] = ["public_url"]
        elif videos:
            caps.reference_unavailable_reason = display(
                "generation.pleaseProvideAPubliclyAccessibleHttpsMaterialAddressFor"
            )
        return caps

    def _validate_references(self, references, caps):
        if problem := reference_error(references, caps):
            raise CapabilityUnsupported(problem)
        videos = [r for r in references if r.kind == "video"]
        if any(r.mime and r.mime not in ("video/mp4", "video/quicktime") for r in videos):
            raise CapabilityUnsupported(
                msg("adapters.happywanVideoReferenceSupportsMp4OrMovFormats")
            )
        if any((r.size_bytes or 0) > 200 * 1024 * 1024 for r in videos):
            raise CapabilityUnsupported(
                msg("adapters.happywanSIndividualReferenceVideosMustBeWithin200")
            )
        if (
            any(r.duration_ms is not None and not 2000 <= r.duration_ms <= 45000 for r in videos)
            or sum(r.duration_ms or 0 for r in videos) > 45000
        ):
            raise CapabilityUnsupported(
                msg("adapters.happywanSIndividualReferenceVideosShouldBe2To")
            )

    def submission(self, req):
        from app.modules.media.generation_reference import reference_url

        inputs = {"prompt": req.prompt}
        media = []
        for ref in req.references:
            if ref.kind == "video":
                media.append({"type": "reference_video", "url": reference_url(ref.blob_hash)})
            else:
                _, data, _ = image_file(ref)
                if len(data) > 30 * 1024 * 1024:
                    raise CapabilityUnsupported(
                        msg("adapters.happywanSReferenceImagesMustBeWithin30Mb")
                    )
                role = ref.role if ref.role in ("first_frame", "last_frame") else "reference_image"
                media.append({"type": role, "url": ref.data_url})
        if media:
            inputs["media"] = media
        frames = any(r.role in ("first_frame", "last_frame") for r in req.references)
        params = video_specs.output_parameters(self.config, self.endpoint, req)
        ratio = params.pop("aspect_ratio", None)
        if frames:
            params["ratio"] = "adaptive"
        elif ratio:
            params["ratio"] = ratio
        params["reference_task_type"] = "reference" if media and not frames else "auto"
        return "/services/aigc/video-generation/video-synthesis", {
            "model": self.config["model"],
            "input": inputs,
            "parameters": params,
        }


class MuseVideo(JsonMedia):
    """OpenAI-style Videos form; compatible gateways may opt into repeated image fields."""

    name = "muse_video"
    max_refs = 10
    allowed_parameters = {"duration", "size"}

    def capabilities(self):
        caps = super().capabilities()
        caps.features -= {"first_frame", "last_frame"}
        if caps.max_reference_images:
            caps.reference_transports["image"] = ["multipart"]
        return caps

    def _validate_references(self, references, caps):
        if problem := reference_error(references, caps):
            raise CapabilityUnsupported(problem)

    def submit(self, req):
        self.validate_request(req)
        fields = {"model": self.config["model"], "prompt": req.prompt}
        if "duration" in req.provider_params:
            fields["seconds"] = str(req.provider_params["duration"])
        if "size" in req.provider_params:
            fields["size"] = req.provider_params["size"]
        form = [(key, (None, value)) for key, value in fields.items()]
        image_field = "input_reference" if len(req.references) == 1 else "image"
        form.extend((image_field, image_file(ref)) for ref in req.references)
        reply = self._request("POST", "/videos", files=form)
        return self.handle(reply.get("id"))

    def poll(self, handle):
        path = "/videos/" + path_segment(handle.external_job_id)
        reply = self._request("GET", path)
        url = reply.get("url") or reply.get("video_url")
        if reply.get("status") == "completed" and not url:
            download = OpenAIVideoProvider(self.endpoint, self.token, self.config)
            download.content_redirects = True
            return download._download(path)
        return self.progress(reply.get("status"), url)


class BflVideo(JsonMedia):
    name = "bfl_video"
    max_refs = 2
    allowed_parameters = {"duration", "aspect_ratio"}

    def _headers(self):
        return {"x-key": self.token}

    def submission(self, req):
        body = {"prompt": req.prompt, "mode": "t2v", **req.provider_params}
        if req.references:
            refs = sorted(req.references, key=lambda ref: ref.role == "last_frame")
            images = [self._image(r).split(",", 1)[1] for r in refs]
            body.update(mode="i2v", keyframes=images[0] if len(images) == 1 else images)
        return "/v1/" + path_segment(self.config["model"]), body

    def polling_origin(self, url):
        target, base = urlsplit(url), urlsplit(self.endpoint)
        same_origin = (target.scheme, target.netloc) == (base.scheme, base.netloc)
        official = (
            base.scheme == target.scheme == "https"
            and base.hostname
            in {
                "api.bfl.ai",
                "api.eu1.bfl.ai",
                "api.us1.bfl.ai",
                "api.eu2.bfl.ai",
                "api.us2.bfl.ai",
            }
            and re.fullmatch(r"api\.(?:[a-z]{2}\d+\.)?bfl\.ai", target.netloc) is not None
        )
        if (
            not (same_origin or official)
            or target.username
            or target.password
            or target.fragment
            or target.path != base.path.rstrip("/") + "/v1/get_result"
            or set(parse_qs(target.query)) != {"id"}
        ):
            raise ProviderError(msg('adapters.theQueryAddressForBflDoesNotMatchThe'))
        return target

    def accepted(self, reply, path):
        url = reply.get("polling_url") or ""
        target = self.polling_origin(url)
        if parse_qs(target.query).get("id") != [reply.get("id")]:
            raise ProviderError(msg('adapters.bflDidNotReturnTheCorrespondingTaskQueryAddress'))
        return self.handle(url)

    def poll(self, handle):
        target = self.polling_origin(handle.external_job_id)
        data = self._request(
            "GET",
            target.path,
            origin=target.scheme + "://" + target.netloc,
            params=parse_qs(target.query),
        )
        return self.progress(data.get("status"), (data.get("result") or {}).get("sample"))


class OpenRouterVideo(JsonMedia):
    name = "openrouter_video"
    max_refs = 2
    allowed_parameters = {"aspect_ratio", "duration", "resolution"}

    def submission(self, req):
        body = self.body(req)
        if req.references:
            body["frame_images"] = [
                {
                    "type": "image_url",
                    "frame_type": "last_frame" if r.role == "last_frame" else "first_frame",
                    "image_url": {"url": self._image(r)},
                }
                for r in req.references
            ]
        return "/videos", body

    def accepted(self, reply, path):
        return self.handle(reply.get("id"))

    def poll(self, handle):
        path = "/videos/" + path_segment(handle.external_job_id)
        data = self._request("GET", path)
        if data.get("status") == "completed":
            downloader = OpenAIVideoProvider(self.endpoint, self.token, self.config)
            downloader.content_query = "?index=0"
            downloader.content_redirects = True
            return downloader._download(path)
        return self.progress(data.get("status"))


# Shared by the registry, capability editor, and job recovery, so adding a directory
# entry can never advertise a missing adapter or forget how to resume its jobs.
MEDIA_ADAPTERS = (
    MiniMaxImage,
    ZhipuImage,
    ZhipuVideo,
    XaiImage,
    XaiVideo,
    WaveSpeedImage,
    ViduVideo,
    HeyGenVideo,
    KlingImage,
    KlingVideo,
    BailianVideo,
    HunyuanVideo,
    HappyWanVideo,
    MuseVideo,
    BflVideo,
    OpenRouterVideo,
)
