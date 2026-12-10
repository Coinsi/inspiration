"""Native Ark and MiniMax contracts; task polling never resubmits generation."""

import uuid
from urllib.parse import quote, urlsplit

import httpx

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
from app.adapters.generation import ark_models
from app.core.errors import CapabilityUnsupported, ProviderError


class NativeMedia(GenerationProvider):
    max_response_bytes = 2 * 1024 * 1024
    timeout = 180
    modality = "video"
    allowed_parameters = set()
    max_refs = 1
    supports_single_last_frame = False

    def __init__(self, endpoint=None, token=None, config=None, **_):
        self.endpoint = (endpoint or "").rstrip("/")
        self.token = token
        self.config = config or {}

    @classmethod
    def image_limit(cls, model):
        return cls.max_refs

    def capabilities(self):
        refs = min(
            self.image_limit(self.config.get("model")), self.config.get("max_reference_images", 0)
        )
        features = {"reference", "img2img"} if refs else set()
        if refs and self.modality == "video":
            features.add("first_frame")
        if refs and (refs > 1 or self.supports_single_last_frame) and self.modality == "video":
            features.add("last_frame")
        return Capabilities(
            modalities={self.modality},
            features=features,
            max_reference_images=refs,
            standalone_last_frame="last_frame" in features and self.supports_single_last_frame,
            reference_transports={"image": ["data_url"]} if refs else {},
            max_video_seconds=self.config.get("max_video_seconds", 12)
            if self.modality == "video"
            else None,
            param_schema=self.config.get("param_schema", {}),
            strict_parameters=True,
        )

    def validate_request(self, req):
        if req.request_type != self.modality or req.count != 1:
            raise CapabilityUnsupported("此接口每次生成一个结果，请将数量设为 1")
        if req.mask:
            raise CapabilityUnsupported("此接口不支持蒙版，请使用参考图编辑")
        if set(req.provider_params) - self.allowed_parameters:
            raise CapabilityUnsupported("当前模型不支持所选生成参数")
        caps = self.capabilities()
        for key, value in req.provider_params.items():
            if value not in caps.param_schema.get(key, {}).get("enum", []):
                raise CapabilityUnsupported("当前模型不支持所选参数值，请重新选择")
        self._validate_references(req.references, caps)

    def _validate_references(self, references, caps):
        if any(r.kind != "image" for r in references):
            raise CapabilityUnsupported("当前接口只接受图片参考")
        if len(references) > caps.max_reference_images:
            raise CapabilityUnsupported("参考图数量超出当前模型上限")
        if self.modality == "video":
            roles = [r.role for r in references]
            if any(r not in ("ref", "reference", "first_frame", "last_frame") for r in roles):
                raise CapabilityUnsupported("当前视频接口只支持首帧或首尾帧图片")
            if roles == ["last_frame"] and not self.supports_single_last_frame:
                raise CapabilityUnsupported("请先添加首帧图片，再使用尾帧")
            if len(roles) == 2 and sorted(roles) != ["first_frame", "last_frame"]:
                raise CapabilityUnsupported("两张参考图需要分别指定为首帧和尾帧")

    def estimate_cost(self, req):
        self.validate_request(req)
        return CostEstimate(
            points=0,
            detail={"pricing": "unknown", "message": "未配置内部积分，实际费用以上游账单为准"},
        )

    def _headers(self):
        return {"Authorization": "Bearer " + self.token}

    def _request(self, method, path, *, origin=None, binary=False, **kwargs):
        if not self.endpoint or not self.token:
            raise ProviderError("请先填写服务密钥")
        try:
            with httpx.Client(timeout=self.timeout, follow_redirects=False) as client:
                with client.stream(
                    method,
                    (origin or self.endpoint) + path,
                    headers=self._headers(),
                    **kwargs,
                ) as response:
                    if not response.is_success:
                        messages = {
                            400: "供应商拒绝了生成参数，请核对模型、提示词和参考素材",
                            401: "密钥无效，请更换服务密钥",
                            402: "供应商账户余额不足，请检查该服务的可用额度",
                            403: "此密钥没有模型权限，请到供应商开通模型",
                            404: "未找到模型或接口，请核对模型名称和服务地址",
                            422: "供应商拒绝了输入内容，请检查提示词和参考素材",
                            429: "服务额度不足或请求过于频繁，请检查余额并稍后再试",
                        }
                        # Preserve a bounded vendor error code, never echo raw bodies or keys.
                        import json
                        import re

                        raw = bytearray()
                        for chunk in response.iter_bytes():
                            raw.extend(chunk)
                            if len(raw) > 65536:
                                break
                        code = ""
                        try:
                            err = json.loads(raw).get("error", {})
                            candidate = err.get("code", "") if isinstance(err, dict) else ""
                            if isinstance(candidate, str) and re.fullmatch(
                                r"[A-Za-z][A-Za-z0-9_.-]{0,95}", candidate
                            ):
                                code = candidate
                        except (ValueError, AttributeError):
                            pass
                        message = messages.get(
                            response.status_code,
                            f"服务暂时异常（HTTP {response.status_code}），请稍后查询任务",
                        )
                        known = {
                            "ModelNotOpen": "尚未开通此模型，请在方舟控制台的模型开通页面启用",
                            "ModelNotOpenError": "尚未开通此模型，请在方舟控制台的模型开通页面启用",
                            "InvalidApiKey": "密钥无效，请核对方舟 API Key",
                            "AuthenticationError": "密钥鉴权失败，请核对方舟 API Key",
                            "InvalidEndpointOrModel.NotFound": (
                                "模型不存在或当前账号无权访问，请核对模型开通状态和模型 ID"
                            ),
                            "AccountOverdueError": "供应商账户欠费，请检查账户余额",
                        }
                        message = known.get(code, message)
                        if code:
                            message += f"（{code}）"
                        if method == "POST" and response.status_code in (
                            400,
                            401,
                            402,
                            403,
                            404,
                            422,
                            429,
                        ):
                            from app.modules.generation.model_routing import SubmissionRejected

                            raise SubmissionRejected.for_status(message, response.status_code)
                        raise ProviderError(message)
                    body = bytearray()
                    for chunk in response.iter_bytes():
                        body.extend(chunk)
                        if len(body) > self.max_response_bytes:
                            raise ProviderError("服务返回的数据超过接收上限")
                    import json

                    if binary:
                        return bytes(body)
                    data = json.loads(body)
                    if not isinstance(data, dict):
                        raise ValueError("Expected object")
                    return data
        except ProviderError:
            raise
        except Exception:
            # Do not expose upstream bodies, request URLs, prompts or credentials.
            raise ProviderError("服务连接或返回格式异常；若已提交，请先查询原任务") from None

    def _image(self, ref):
        from app.adapters.generation.reference_transport import image_data_url

        return image_data_url(ref)

    def _output(self, url):
        if not isinstance(url, str):
            raise ProviderError("任务已完成，但服务未返回结果地址；可继续查询原任务")
        parsed = urlsplit(url)
        if (
            parsed.scheme not in ("http", "https")
            or not parsed.hostname
            or parsed.username
            or parsed.password
        ):
            raise ProviderError("服务返回了无效的结果地址")
        return Output(url=url, type=self.modality, meta={"model": self.config["model"]})


@generation_registry.register("ark_image")
class ArkImageProvider(NativeMedia):
    name = "ark_image"
    modality = "image"
    max_refs = 14
    allowed_parameters = {"size"}

    def submit(self, req):
        self.validate_request(req)
        body = {
            "model": self.config["model"],
            "prompt": req.prompt,
            "response_format": "url",
            "stream": False,
            "sequential_image_generation": "disabled",
            **req.provider_params,
        }
        if req.references:
            body["image"] = [self._image(r) for r in req.references]
        data = self._request("POST", "/images/generations", json=body)
        items = data.get("data")
        if not isinstance(items, list) or len(items) != 1 or not isinstance(items[0], dict):
            raise ProviderError("图片服务未返回完整结果，请核对上游记录")
        output = self._output(items[0].get("url"))
        return JobHandle(external_job_id="sync-" + uuid.uuid4().hex, raw={"url": output.url})

    def poll(self, handle):
        return GenerationResult(status="succeeded", outputs=[self._output(handle.raw.get("url"))])


@generation_registry.register("ark_video")
class ArkVideoProvider(NativeMedia):
    name = "ark_video"
    max_refs = 2
    allowed_parameters = {"duration", "resolution", "aspect_ratio"}

    def __init__(self, endpoint=None, token=None, config=None, **kwargs):
        config = ark_models.video_profile(
            {**(config or {}), "protocol": self.name, "modality": self.modality}, endpoint
        )
        super().__init__(endpoint, token, config, **kwargs)

    def capabilities(self):
        caps = super().capabilities()
        limits = ark_models.ARK_MULTIMODAL.get(self.config.get("model"))
        if limits is None:
            return caps
        caps.exclusive_frame_references = True
        caps.max_reference_images = min(limits.images, self.config.get("max_reference_images", 0))
        caps.aspect_ratio_from_first_frame = bool(
            caps.max_reference_images and self.config.get("aspect_ratio_from_first_frame")
        )
        videos = min(limits.videos, self.config.get("max_reference_videos", 0))
        if videos:
            from app.modules.media.generation_reference import public_base

            if public_base():
                caps.max_reference_videos = videos
                caps.features.add("video_reference")
                caps.reference_transports["video"] = ["public_url"]
            else:
                caps.reference_unavailable_reason = "参考视频需要可从公网访问的 HTTPS 素材地址"
        return caps

    def validate_request(self, req):
        self._validated_output_parameters(req)

    def _validated_output_parameters(self, req):
        super().validate_request(req)
        params = dict(req.provider_params)
        # Resolved and frozen official profiles include this policy (also False on 2.0).
        # A gateway with the same model name must keep its own parameter contract.
        if "aspect_ratio_from_first_frame" not in self.config:
            return params
        model = ark_models.ARK_MULTIMODAL[self.config["model"]]
        frame_ratio = self.config["aspect_ratio_from_first_frame"] and any(
            ref.role == "first_frame" for ref in req.references
        )
        if frame_ratio and params.get("aspect_ratio") not in (None, "adaptive"):
            raise CapabilityUnsupported("首帧或首尾帧生成时，画面比例由首帧决定")
        labels = {"duration": "时长", "resolution": "分辨率", "aspect_ratio": "画面比例"}
        for key, documented in model.parameters(model.seconds).items():
            allowed = self.config["param_schema"][key]["enum"]
            if not allowed:
                raise CapabilityUnsupported(
                    f"此模型没有可用的{labels[key]}，请检查模型服务中的限制"
                )
            if key in params or (frame_ratio and key == "aspect_ratio"):
                continue
            # Ark may choose any duration automatically, but resolution and ratio have
            # fixed upstream defaults (the first documented option). Honor channel caps
            # even for older callers that send no output parameters.
            upstream_default_allowed = (
                set(allowed) == set(documented) if key == "duration" else documented[0] in allowed
            )
            if not upstream_default_allowed:
                params[key] = allowed[0]
        return params

    def _validate_references(self, references, caps):
        if not caps.exclusive_frame_references:
            return super()._validate_references(references, caps)
        if problem := reference_error(references, caps):
            raise CapabilityUnsupported(problem)
        if any(
            r.kind == "video" and r.mime and r.mime not in ("video/mp4", "video/quicktime")
            for r in references
        ):
            raise CapabilityUnsupported("方舟视频参考支持 MP4 或 MOV 格式")

    def submit(self, req):
        params = self._validated_output_parameters(req)
        content = [{"type": "text", "text": req.prompt}]
        multimodal = self.config.get("model") in ark_models.ARK_MULTIMODAL
        for ref in req.references:
            if ref.kind == "video":
                from app.modules.media.generation_reference import reference_url

                if ref.mime not in ("video/mp4", "video/quicktime"):
                    raise CapabilityUnsupported("请选择已校验的 MP4 或 MOV 参考视频")
                content.append(
                    {
                        "type": "video_url",
                        "video_url": {"url": reference_url(ref.blob_hash)},
                        "role": "reference_video",
                    }
                )
            else:
                role = ref.role
                if role in ("ref", "reference"):
                    role = "reference_image" if multimodal else "first_frame"
                content.append(
                    {"type": "image_url", "image_url": {"url": self._image(ref)}, "role": role}
                )
        body = {"model": self.config["model"], "content": content}
        for key, value in params.items():
            body["ratio" if key == "aspect_ratio" else key] = value
        data = self._request("POST", "/contents/generations/tasks", json=body)
        if not isinstance(data.get("id"), str) or not data["id"]:
            raise ProviderError("服务未返回任务编号，请先核对上游记录")
        return JobHandle(external_job_id=data["id"])

    def poll(self, handle):
        data = self._request(
            "GET", "/contents/generations/tasks/" + quote(handle.external_job_id, safe="")
        )
        if data.get("id") and data["id"] != handle.external_job_id:
            raise ProviderError("视频服务返回了其他任务的回执，请核对原任务")
        status = data.get("status")
        if status in ("queued", "running"):
            return GenerationResult(status="running")
        if status == "expired":
            raise ProviderError("视频任务已过期，请核对原任务的结果")
        content = data.get("content")
        if (
            status in ("failed", "cancelled")
            and isinstance(content, dict)
            and content.get("video_url")
        ):
            raise ProviderError("视频服务返回的失败状态与结果不一致，请核对原任务")
        if status == "cancelled":
            return GenerationResult.confirmed_failure(
                "供应商已取消视频生成", kind="provider_canceled"
            )
        if status == "failed":
            return GenerationResult.confirmed_failure(
                "供应商确认视频生成失败，请查看供应商任务记录"
            )
        if status != "succeeded":
            raise ProviderError("服务返回未知任务状态，请继续查询原任务")
        return GenerationResult(
            status="succeeded", outputs=[self._output((data.get("content") or {}).get("video_url"))]
        )


@generation_registry.register("minimax_video")
class MiniMaxVideoProvider(NativeMedia):
    name = "minimax_video"
    allowed_parameters = {"duration", "resolution"}

    def validate_request(self, req):
        super().validate_request(req)
        if (
            req.provider_params.get("resolution") == "1080P"
            and req.provider_params.get("duration", 6) != 6
        ):
            raise CapabilityUnsupported("海螺 1080P 视频支持 6 秒，请调整清晰度或时长")
        if len(req.prompt) > 2000:
            raise CapabilityUnsupported("海螺提示词最多 2000 个字符，请缩短描述")

    def _checked(self, method, path, **kwargs):
        data = self._request(method, path, **kwargs)
        base = data.get("base_resp")
        if not isinstance(base, dict) or base.get("status_code") != 0:
            # Unknown application errors are not proof that no task was created.
            raise ProviderError("海螺服务返回错误，请检查密钥、余额、模型权限和上游任务记录")
        return data

    def submit(self, req):
        self.validate_request(req)
        body = {
            "model": self.config["model"],
            "prompt": req.prompt,
            "duration": 6,
            "resolution": "768P",
            **req.provider_params,
        }
        if req.references:
            body["first_frame_image"] = self._image(req.references[0])
        data = self._checked("POST", "/video_generation", json=body)
        task = data.get("task_id")
        if not isinstance(task, str) or not task:
            raise ProviderError("海螺服务未返回任务编号，请核对上游记录")
        return JobHandle(external_job_id=task)

    def poll(self, handle):
        data = self._checked(
            "GET", "/query/video_generation", params={"task_id": handle.external_job_id}
        )
        if data.get("task_id") and str(data["task_id"]) != handle.external_job_id:
            raise ProviderError("海螺返回了其他任务的回执，请核对原任务")
        if data.get("status") in ("Preparing", "Queueing", "Processing"):
            return GenerationResult(status="running")
        if data.get("status") == "Fail":
            if data.get("file_id"):
                raise ProviderError("海螺返回的失败状态与结果文件不一致，请核对原任务")
            return GenerationResult.confirmed_failure("海螺确认视频生成失败，请查看供应商任务记录")
        if data.get("status") != "Success" or not data.get("file_id"):
            raise ProviderError("海螺任务状态或结果暂不可用，请继续查询原任务")
        file = self._checked("GET", "/files/retrieve", params={"file_id": data["file_id"]})
        return GenerationResult(
            status="succeeded", outputs=[self._output((file.get("file") or {}).get("download_url"))]
        )
