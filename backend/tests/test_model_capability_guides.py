"""Saved model evidence and reference limits must agree with the delivered request."""

import uuid
from types import SimpleNamespace

import httpx
import pytest
from pydantic import ValidationError

from app.adapters.contracts import GenerationRequest, ReferenceImage
from app.adapters.generation.native_media import ArkVideoProvider
from app.adapters.generation.provider_media import ViduVideo, XaiImage
from app.core.config import settings
from app.core.errors import CapabilityUnsupported
from app.modules.conversation.schemas import Send
from app.modules.generation import channels, model_catalog
from app.modules.generation.model_capabilities import creator_capabilities, guide
from app.modules.generation.provider_templates import BUILTINS
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_model_channels import setup


def channel(provider, endpoint=None):
    return SimpleNamespace(
        provider_template_id=provider,
        endpoint=endpoint or BUILTINS[provider]["endpoint"],
        directory_capabilities={},
    )


def test_sources_do_not_transfer_to_gateways_or_unknown_ids():
    model = "doubao-seedance-2-0-260128"
    facts = guide(channel("ark"), model, "video", "ark_video")
    assert (facts["suggested_images"], facts["suggested_videos"]) == (9, 3)
    assert facts["outputs_source"] == "documentation"
    gateway = guide(channel("ark", "https://gateway.example/v1"), model, "video", "ark_video")
    assert (
        "inputs" not in gateway
        and gateway["model_images"] is None
        and gateway["suggested_images"] == 0
    )
    endpoint = guide(channel("ark"), "ep-custom", "video", "ark_video")
    assert endpoint["limit_images"] == 2 and endpoint["model_images"] is None
    xai = guide(channel("xai"), "grok-imagine-video", "video", "xai_video")
    assert xai["model_images"] == 7 and xai["limit_images"] == 1
    assert xai["model_videos"] == 1 and xai["limit_videos"] == 0
    vidu = guide(channel("vidu"), "viduq2-pro", "video", "vidu_video")
    assert vidu["model_images"] == vidu["limit_images"] == 7 and vidu["limit_videos"] == 0
    cogview = guide(channel("zhipu"), "cogView-4-250304", "image", "zhipu_image")
    assert cogview["outputs"] == ["image"] and cogview["suggested_images"] == 0
    hailuo = guide(channel("minimax"), "MiniMax-Hailuo-2.3-Fast", "video", "minimax_video")
    assert hailuo["image_use"] == "first_frame" and hailuo["parameters"]["duration"] == [6, 10]


def test_bailian_catalog_distinguishes_text_and_first_frame_video():
    from app.adapters.generation.provider_media import BailianVideo
    from app.modules.generation.presets import suggestions

    examples = {item["model"]: item for item in suggestions()["bailian-media"]}
    req = GenerationRequest(request_type="video", prompt="晚风拂过窗帘")
    for code, first_frame in [("wan2.6-t2v", False), ("wan2.6-i2v", True)]:
        entry = examples[code]
        facts = guide(channel("bailian-media"), code, "video", entry["protocol"])
        assert facts["outputs"] == ["video"] and facts["inputs_source"] == "documentation"
        assert facts["parameters"] == entry["parameters"]
        assert facts["suggested_images"] == entry["max_reference_images"] == int(first_frame)
        adapter = BailianVideo(config=entry)
        if first_frame:
            with pytest.raises(CapabilityUnsupported, match="首帧"):
                adapter.validate_request(req)
        else:
            adapter.validate_request(req)


def test_directory_survives_reopen_and_restricts_writes(studio, monkeypatch):  # noqa: F811
    client, _, ids = studio
    base, cid = setup(client, ids["project"])
    path = f"{base}/model-channels/{cid}"
    real_client = httpx.Client
    upstream = {
        "id": "alias",
        "architecture": {"input_modalities": ["text", "image"], "output_modalities": ["image"]},
        "capabilities": {"max_reference_images": 3},
    }
    monkeypatch.setattr(
        channels.httpx,
        "Client",
        lambda **kw: real_client(
            transport=httpx.MockTransport(
                lambda request: httpx.Response(200, json={"data": [upstream]})
            ),
            **kw,
        ),
    )
    assert client.post(path + "/discover?purpose=image").is_success
    params = {"model": "alias", "modality": "image", "protocol": "gpt_image"}
    facts = client.get(path + "/model-capabilities", params=params).json()
    assert facts["inputs"] == ["text", "image"] and facts["model_images_source"] == "directory"
    assert facts["suggested_images"] == 3 and facts["model_videos"] == 0
    assert (
        client.post(
            path + "/models", json={**params, "name": "Test", "max_reference_images": 4}
        ).status_code
        == 422
    )
    created = client.post(path + "/models/batch", json={"models": [{**params, "name": "Test"}]})
    assert created.is_success
    saved_model = created.json()[0]
    assert saved_model["max_reference_images"] == 3
    disabled = client.put(
        path + "/models/" + saved_model["id"],
        json={
            **params,
            "name": "Test",
            "revision": saved_model["revision"],
            "max_reference_images": 0,
        },
    )
    assert disabled.is_success
    assert disabled.json()["max_reference_images"] == 0
    assert (
        client.post(
            path + "/models",
            json={**params, "name": "Test", "modality": "video", "protocol": "openai_video"},
        ).status_code
        == 422
    )
    saved = next(
        c for c in client.get(base + "/model-channels").json()["channels"] if str(c["id"]) == cid
    )
    assert client.put(
        path,
        json={
            "name": saved["name"],
            "endpoint": saved["endpoint"],
            "token": "replacement",
            "revision": saved["revision"],
        },
    ).is_success
    assert client.get(path + "/model-capabilities", params=params).json()["model_images"] is None


def image(n, role="reference"):
    return ReferenceImage(
        blob_hash=f"{n:064x}", role=role, mime="image/png", data_url="data:image/png;base64,eA=="
    )


def test_ark_mixed_request_and_exclusive_frames(monkeypatch):
    monkeypatch.setattr(
        settings, "generation_reference_public_base_url", "https://media.example.com"
    )
    monkeypatch.setattr(settings, "secret_key", "a" * 40)
    provider = ArkVideoProvider(
        config={
            "model": "doubao-seedance-2-0-260128",
            "max_reference_images": 9,
            "max_reference_videos": 3,
        }
    )
    received = []

    def receive(method, path, *, json):
        received.append(json["content"])
        return {"id": "task"}

    monkeypatch.setattr(provider, "_request", receive)
    images = [image(i) for i in range(9)]
    videos = [
        ReferenceImage(blob_hash=f"{i:064x}", kind="video", role="reference", mime="video/mp4")
        for i in range(9, 12)
    ]

    def submit(refs):
        return provider.submit(
            GenerationRequest(prompt="test", request_type="video", references=refs)
        )

    submit(images + videos)
    assert [item["role"] for item in received[0][1:]] == ["reference_image"] * 9 + [
        "reference_video"
    ] * 3
    assert received[0][-1]["video_url"]["url"].startswith("https://media.example.com/")
    submit([image(1, "first_frame"), image(2, "last_frame")])
    assert [item["role"] for item in received[1][1:]] == ["first_frame", "last_frame"]
    for invalid in (
        images + [image(12)],
        [image(1, "first_frame"), videos[0]],
        [image(1, "last_frame")],
    ):
        with pytest.raises(CapabilityUnsupported):
            submit(invalid)
    assert len(received) == 2


def test_other_providers_deliver_all_ordered_images():
    vidu = ViduVideo(config={"model": "viduq3-turbo", "max_reference_images": 7})
    prompt = GenerationRequest(
        prompt="test", request_type="video", references=[image(i) for i in range(7)]
    )
    vidu.validate_request(prompt)
    path, body = vidu.submission(prompt)
    assert path == "/reference2video" and len(body["images"]) == 7
    frames = prompt.model_copy(
        update={"references": [image(2, "last_frame"), image(1, "first_frame")]}
    )
    assert vidu.submission(frames)[0] == "/start-end2video"
    old = ViduVideo(config={"model": "unlisted", "max_reference_images": 1})
    assert old.submission(prompt.model_copy(update={"references": [image(1)]}))[0] == "/img2video"
    xai = XaiImage(config={"model": "grok-imagine-image-2.0", "max_reference_images": 5})
    images = prompt.model_copy(
        update={"request_type": "image", "references": [image(i) for i in range(5)]}
    )
    xai.validate_request(images)
    path, body = xai.submission(images)
    assert path == "/images/edits" and len(body["images"]) == 5


def test_generation_and_chat_have_distinct_combined_limits():
    attachments = [{"attachment_id": uuid.uuid4()} for _ in range(8)]
    refs = [{"media_version_id": uuid.uuid4()} for _ in range(8)]
    common = {"request_key": uuid.uuid4(), "content": "test", "attachments": attachments}
    media = {"provider": "test", "request_type": "video", "references": refs}
    assert Send(**common, media=media).media.references
    with pytest.raises(ValidationError):
        Send(**common, media={**media, "references": refs + [{"media_version_id": uuid.uuid4()}]})
    with pytest.raises(ValidationError):
        Send(**common, references=refs[:1])


def test_creator_reference_counts_do_not_include_frame_aliases(monkeypatch):
    frame_route = ArkVideoProvider(config={"model": "legacy", "max_reference_images": 2})
    multi_route = ViduVideo(config={"model": "viduq2-pro", "max_reference_images": 1})
    frames, ordinary = (creator_capabilities(p) for p in (frame_route, multi_route))
    assert (frames.max_reference_images, frames.max_reference_only_images) == (2, 0)
    assert (ordinary.max_reference_images, ordinary.max_reference_only_images) == (1, 1)
    assert frames.supports_frame_pair and not ordinary.supports_frame_pair
    routes = [{"capabilities": c.model_dump(mode="json")} for c in (frames, ordinary)]
    monkeypatch.setattr(model_catalog, "all_candidates", lambda db, row, *, directory=None: (routes, []))
    combined = model_catalog.aggregate(None, SimpleNamespace(modality="video"))
    assert (combined.max_reference_images, combined.max_reference_only_images) == (2, 1)
    assert combined.supports_frame_pair
