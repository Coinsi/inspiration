"""Offline vendor contracts for the media choices in Settings."""

from types import SimpleNamespace

import httpx
import pytest

from app.adapters.contracts import GenerationRequest, JobHandle, ReferenceImage, generation_registry
from app.adapters.generation import provider_media as adapters
from app.core.errors import ProviderError
from app.modules.generation.channels import discover_connection
from app.modules.generation.model_routing import resumable_profile
from app.modules.generation.provider_templates import BUILTINS, TemplateIn

URL = "https://media.example/test"
REF = ReferenceImage(blob_hash="a" * 64, data_url="data:image/png;base64,YQ==", role="reference")


def test_screenshot_suppliers_have_callable_routes():
    image = {
        "openai",
        "google",
        "minimax",
        "wavespeed",
        "openrouter",
        "byteplus",
        "xai",
        "ark",
        "kling",
        "zhipu",
        "bailian-media",
    }
    video = {
        "google",
        "minimax",
        "openrouter",
        "byteplus",
        "xai",
        "ark",
        "kling",
        "zhipu",
        "bailian-media",
        "heygen",
        "bfl",
        "vidu",
        "openai-compatible-video",
        "hunyuan",
        "happywan",
        "muse",
    }
    for modality, required in (("image", image), ("video", video)):
        for key in required:
            template = TemplateIn.model_validate(BUILTINS[key])
            route = next(r for r in template.routes if r.modality == modality)
            assert route.protocol in generation_registry.names()


@pytest.mark.parametrize(
    ("adapter", "create_path", "receipt", "query_path", "finished"),
    [
        (
            adapters.MiniMaxImage,
            "/image_generation",
            {"base_resp": {"status_code": 0}, "data": {"image_urls": [URL]}},
            None,
            None,
        ),
        (adapters.XaiImage, "/images/edits", {"data": [{"url": URL}]}, None, None),
        (adapters.ZhipuImage, "/images/generations", {"data": [{"url": URL}]}, None, None),
        (
            adapters.ZhipuVideo,
            "/videos/generations",
            {"id": "abc"},
            "/async-result/abc",
            {"task_status": "SUCCESS", "video_result": [{"url": URL}]},
        ),
        (
            adapters.XaiVideo,
            "/videos/generations",
            {"request_id": "abc"},
            "/videos/abc",
            {"status": "done", "video": {"url": URL}},
        ),
        (
            adapters.WaveSpeedImage,
            "/team/model",
            {"data": {"id": "abc"}},
            "/predictions/abc/result",
            {"data": {"status": "completed", "outputs": [URL]}},
        ),
        (
            adapters.ViduVideo,
            "/img2video",
            {"task_id": "abc"},
            "/tasks/abc/creations",
            {"state": "success", "creations": [{"url": URL}]},
        ),
        (
            adapters.HeyGenVideo,
            "/models/videos",
            {"data": {"video_id": "abc"}},
            "/models/videos/abc",
            {"data": {"status": "completed", "video_url": URL}},
        ),
        (
            adapters.KlingVideo,
            "/videos/image2video",
            {"code": 0, "data": {"task_id": "abc"}},
            "/videos/image2video/abc",
            {
                "code": 0,
                "data": {"task_status": "succeed", "task_result": {"videos": [{"url": URL}]}},
            },
        ),
        (
            adapters.KlingImage,
            "/images/generations",
            {"code": 0, "data": {"task_id": "abc"}},
            "/images/generations/abc",
            {
                "code": 0,
                "data": {"task_status": "succeed", "task_result": {"images": [{"url": URL}]}},
            },
        ),
        (
            adapters.BailianVideo,
            "/services/aigc/video-generation/video-synthesis",
            {"output": {"task_id": "abc"}},
            "/tasks/abc",
            {"output": {"task_status": "SUCCEEDED", "video_url": URL}},
        ),
        (
            adapters.BflVideo,
            "/v1/model",
            {"id": "abc", "polling_url": "https://api.eu1.bfl.ai/v1/get_result?id=abc"},
            "/v1/get_result",
            {"status": "Ready", "result": {"sample": URL}},
        ),
        (
            adapters.OpenRouterVideo,
            "/videos",
            {"id": "abc"},
            "/videos/abc",
            {"status": "completed"},
        ),
    ],
)
def test_create_reference_and_resume(
    monkeypatch, adapter, create_path, receipt, query_path, finished
):
    import json

    body = None
    seen = []
    base = "https://api.bfl.ai" if adapter is adapters.BflVideo else "https://example.test"

    def respond(req):
        nonlocal body
        seen.append((req.method, req.url.path))
        if req.method == "POST":
            assert req.url.path == create_path
            body = json.loads(req.content)
            return httpx.Response(200, json=receipt)
        if req.url.path.endswith("/content"):
            assert req.url.params["index"] == "0"
            return httpx.Response(200, content=b"mock video")
        assert req.url.path == query_path
        return httpx.Response(200, json=finished)

    client = httpx.Client
    monkeypatch.setattr(
        httpx, "Client", lambda **k: client(transport=httpx.MockTransport(respond), **k)
    )
    cfg = {
        "model": "team/model" if adapter is adapters.WaveSpeedImage else "model",
        "max_reference_images": adapter.max_refs,
    }
    token = "access:" + "s" * 32 if issubclass(adapter, adapters.Kling) else "test"
    provider = adapter(endpoint=base, token=token, config=cfg)
    request = GenerationRequest(
        request_type=provider.modality,
        prompt="morning light",
        references=[REF] if provider.max_refs else [],
    )
    handle = provider.submit(request)
    inputs = body.get("input", body)
    assert inputs["prompt"] == request.prompt
    if query_path:
        assert resumable_profile({"protocol": adapter.name})
        handle = JobHandle(external_job_id=handle.external_job_id)
    result = provider.poll(handle)
    assert result.status == "succeeded"
    assert len(result.outputs) == 1 and (
        result.outputs[0].url == URL or result.outputs[0].data == b"mock video"
    )
    assert len([r for r in seen if r[0] == "POST"]) == 1


def test_bfl_polling_scope_and_role_validation():
    provider = adapters.BflVideo(endpoint="https://api.bfl.ai", token="test")
    with pytest.raises(ProviderError):
        provider.polling_origin("https://unrelated.test/v1/get_result?id=t")


def test_discovery_returns_names_and_requests_only_current_output(monkeypatch):
    from app.core.crypto import encrypt

    def upstream(request):
        assert request.url.params.get("output_modalities") == "video"
        return httpx.Response(
            200,
            json={
                "data": [
                    {
                        "id": "vendor/video",
                        "name": "Video",
                        "architecture": {"output_modalities": ["video"]},
                    },
                    {"id": "manual-id"},
                ]
            },
        )

    client = httpx.Client
    monkeypatch.setattr(
        httpx, "Client", lambda **k: client(transport=httpx.MockTransport(upstream), **k)
    )
    ch = SimpleNamespace(endpoint="https://example.test", credentials_encrypted=encrypt("fixture"))
    result = discover_connection(ch, "openrouter", purpose="video")
    assert result["models"] == ["manual-id", "vendor/video"]
    assert result["details"] == [
        {"id": "manual-id"},
        {"id": "vendor/video", "name": "Video", "outputs": ["video"]},
    ]


@pytest.mark.parametrize("kind", ["hunyuan", "happywan", "muse"])
def test_video_gateway_job_resumes_without_resubmission(monkeypatch, kind):
    import json

    from app.core.errors import CapabilityUnsupported

    base = "https://videos.example/v1"
    path, poll_path, receipt, working, done, failed = {
        "hunyuan": (
            "/wand/hunyuan-video/generation",
            "/wand/hunyuan-video/tasks/t1",
            {"task_id": "t1"},
            {"status": "queued"},
            {"status": "succeeded", "videos": [{"url": URL}]},
            {"status": "failed"},
        ),
        "happywan": (
            "/services/aigc/video-generation/video-synthesis",
            "/tasks/t1",
            {"output": {"task_id": "t1"}},
            {"output": {"task_status": "RUNNING"}},
            {"output": {"task_status": "SUCCEEDED", "video_url": URL}},
            {"output": {"task_status": "FAILED"}},
        ),
        "muse": (
            "/videos",
            "/videos/t1",
            {"id": "t1"},
            {"status": "in_progress"},
            {"status": "completed", "url": URL},
            {"status": "failed"},
        ),
    }[kind]
    protocol = kind + "_video"
    cfg = {
        "model": {"hunyuan": "hy-video-v1.5", "happywan": "happywan-prime", "muse": "muse-video"}[
            kind
        ],
        "max_reference_images": 1 if kind == "hunyuan" else 3,
        "max_reference_videos": 2,
        "param_schema": {"duration": {"enum": [5]}, "aspect_ratio": {"enum": ["16:9"]}},
    }

    def create():
        return generation_registry.create(protocol, endpoint=base, token="fixture", config=cfg)

    assert resumable_profile({"protocol": protocol})
    calls = []
    statuses = iter([working, done, failed])

    def reply(request):
        assert request.headers["Authorization"] == "Bearer fixture"
        calls.append(request.method)
        if request.method == "GET":
            assert str(request.url) == base + poll_path
            return httpx.Response(200, json=next(statuses))
        assert str(request.url) == base + path
        if kind == "muse":
            assert request.content.count(b'name="image";') == 2
            assert b'name="seconds"' in request.content
        else:
            body = json.loads(request.content)
            if kind == "hunyuan":
                assert body["image"] == REF.data_url and "aspect_ratio" not in body
            else:
                assert request.headers["X-DashScope-Async"] == "enable"
                assert body["input"]["media"] == [{"type": "last_frame", "url": REF.data_url}]
                assert body["parameters"] == {
                    "duration": 5,
                    "ratio": "adaptive",
                    "reference_task_type": "auto",
                }
        return httpx.Response(200, json=receipt)

    client = httpx.Client
    monkeypatch.setattr(
        httpx, "Client", lambda **kw: client(transport=httpx.MockTransport(reply), **kw)
    )
    request = GenerationRequest(
        request_type="video",
        prompt="风拂过窗帘",
        provider_params={"duration": 5},
        references=[REF, REF]
        if kind == "muse"
        else [
            REF.model_copy(update={"role": "last_frame" if kind == "happywan" else "first_frame"})
        ],
    )
    if kind == "hunyuan":
        request.provider_params["aspect_ratio"] = "16:9"
    provider = create()
    handle = provider.submit(request)
    resumed = create()
    assert resumed.poll(handle).status == "running"
    assert resumed.poll(handle).outputs[0].url == URL
    assert resumed.poll(handle).status == "failed"
    if kind == "happywan":
        with pytest.raises(CapabilityUnsupported):
            provider.submit(request.model_copy(update={"references": [*request.references, REF]}))
    assert calls == ["POST", "GET", "GET", "GET"]


def test_hunyuan_explicit_rejection_and_ambiguous_receipt():
    from app.modules.generation.model_routing import SubmissionRejected

    provider = adapters.HunyuanVideo("https://videos.example/v1", "fixture", {})
    with pytest.raises(SubmissionRejected, match="1300"):
        provider.accepted({"task_id": "", "status": "failed", "error": {"code": "1300"}}, "")
    with pytest.raises(ProviderError) as missing:
        provider.accepted({}, "")
    assert not isinstance(missing.value, SubmissionRejected)
    receipt = provider.accepted({"task_id": "job-1", "status": "failed"}, "")
    assert receipt.external_job_id == "job-1"


def test_happywan_mixed_references_and_duration_limits(monkeypatch):
    from app.adapters.generation import video_specs
    from app.core.errors import CapabilityUnsupported
    from app.modules.media import generation_reference

    monkeypatch.setattr(generation_reference, "public_base", lambda: "https://site.example")
    monkeypatch.setattr(
        generation_reference, "reference_url", lambda _: "https://site.example/signed-clip"
    )
    provider = adapters.HappyWanVideo(
        "https://ws.cn-beijing.maas.aliyuncs.com/api/v1",
        "fixture",
        {
            "protocol": "happywan_video",
            "model": "happywan",
            "max_reference_images": 2,
            "max_reference_videos": 2,
            "max_video_seconds": 4,
        },
    )
    clip = ReferenceImage(blob_hash="b" * 64, kind="video", mime="video/mp4", duration_ms=30000)
    request = GenerationRequest(request_type="video", prompt="窗边光线变化", references=[REF, clip])
    provider.validate_request(request)
    _, body = provider.submission(request)
    assert body["input"]["media"] == [
        {"type": "reference_image", "url": REF.data_url},
        {"type": "reference_video", "url": "https://site.example/signed-clip"},
    ]
    params = body["parameters"]
    assert params["reference_task_type"] == "reference" and 2 <= params["duration"] <= 4
    assert params["ratio"] in video_specs.HAPPYWAN_PARAMS["aspect_ratio"]
    with pytest.raises(CapabilityUnsupported, match="45 秒"):
        provider.validate_request(request.model_copy(update={"references": [clip, clip]}))
    monkeypatch.setattr(generation_reference, "public_base", lambda: "")
    with pytest.raises(CapabilityUnsupported, match="HTTPS"):
        provider.validate_request(request)


def test_muse_single_image_content_fallback(monkeypatch):
    def reply(request):
        if request.method == "POST":
            assert b'name="input_reference";' in request.content
            return httpx.Response(200, json={"id": "fixture"})
        if request.url.path.endswith("/content"):
            return httpx.Response(200, content=b"test video bytes")
        return httpx.Response(200, json={"status": "completed"})

    client = httpx.Client
    monkeypatch.setattr(
        httpx, "Client", lambda **kw: client(transport=httpx.MockTransport(reply), **kw)
    )
    provider = adapters.MuseVideo(
        "https://gateway.example/v1", "fixture", {"model": "muse-video", "max_reference_images": 1}
    )
    handle = provider.submit(
        GenerationRequest(request_type="video", prompt="落叶", references=[REF])
    )
    assert provider.poll(handle).outputs[0].data == b"test video bytes"


def test_hunyuan_directory_distinguishes_documented_and_reported_models(monkeypatch):
    from app.adapters.generation import video_specs
    from app.core.crypto import encrypt

    ch = SimpleNamespace(
        endpoint=video_specs.HUNYUAN_ENDPOINT, credentials_encrypted=encrypt("fixture")
    )
    directory = [{"id": "some-text-model"}]
    client = httpx.Client
    transport = httpx.MockTransport(lambda _: httpx.Response(200, json={"data": directory}))
    monkeypatch.setattr(httpx, "Client", lambda **kw: client(transport=transport, **kw))
    result = discover_connection(ch, purpose="video")
    assert not result["models"] and result["documented_models"][0]["id"] == video_specs.HUNYUAN_ID
    directory.append({"id": video_specs.HUNYUAN_ID})
    result = discover_connection(ch, purpose="video")
    assert result["models"] == [video_specs.HUNYUAN_ID] and not result["documented_models"]
