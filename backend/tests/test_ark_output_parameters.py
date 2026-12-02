"""Configuration, model discovery and generation must agree on Ark's output options."""

import uuid
from types import SimpleNamespace

import pytest

from app.adapters.contracts import GenerationRequest
from app.adapters.generation.ark_models import ARK_ENDPOINT, BYTEPLUS_ENDPOINT
from app.adapters.generation.native_media import ArkVideoProvider
from app.core.errors import CapabilityUnsupported
from app.modules.generation import channels, personal, personal_channels
from app.modules.generation.model_capabilities import guide
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_model_channels import add, setup

MODEL = "doubao-seedance-2-5-260628"


@pytest.mark.parametrize(
    ("model", "endpoint", "maximum", "supports_4k", "frame_ratio"),
    [
        (MODEL, ARK_ENDPOINT, 30, True, True),
        ("dreamina-seedance-2-5-flash-261115", BYTEPLUS_ENDPOINT, 30, False, True),
        ("doubao-seedance-2-0-260128", ARK_ENDPOINT, 15, True, False),
        ("doubao-seedance-2-0-fast-260128", ARK_ENDPOINT, 15, False, False),
        ("doubao-seedance-2-0-mini-260615", ARK_ENDPOINT, 15, False, False),
    ],
)
def test_guide_and_old_empty_profiles_agree(model, endpoint, maximum, supports_4k, frame_ratio):
    channel = SimpleNamespace(endpoint=endpoint)
    guide_data = guide(channel, model, "video", "ark_video")
    config = {
        "model": model,
        "modality": "video",
        "protocol": "ark_video",
        "param_schema": {},
        "max_reference_images": 1,
    }
    caps = ArkVideoProvider(config=config, endpoint=endpoint).capabilities()
    options = {key: field["enum"] for key, field in caps.param_schema.items()}
    assert guide_data["inherits_output_parameters"]
    assert options == guide_data["parameters"]
    assert options["resolution"] == (
        ["720p", "480p", "1080p", "4k"] if supports_4k else ["720p", "480p"]
    )
    assert options["duration"] == list(range(4, maximum + 1))
    assert options["aspect_ratio"][0] == "adaptive" and "16:9" in options["aspect_ratio"]
    assert caps.max_video_seconds == maximum
    assert guide_data["aspect_ratio_from_first_frame"] is frame_ratio
    assert caps.aspect_ratio_from_first_frame is frame_ratio
    assert config["param_schema"] == {}


def test_unknown_model_or_custom_gateway_keeps_existing_config():
    for model, endpoint in [(MODEL, "https://my-gateway.example/v3"), ("ep-user", ARK_ENDPOINT)]:
        config = {"model": model, "modality": "video", "protocol": "ark_video", "param_schema": {}}
        assert channels.video_profile(config, endpoint) is config
        assert not guide(SimpleNamespace(endpoint=endpoint), model, "video", "ark_video").get(
            "inherits_output_parameters"
        )


def test_partial_override_preserves_order_and_only_fills_missing_parameters():
    spec = {
        "name": "Seedance",
        "model": MODEL,
        "modality": "video",
        "protocol": "ark_video",
        "parameters": {"resolution": ["4k", "720p"]},
        "max_video_seconds": 7,
    }
    profile = personal.profile(spec, ARK_ENDPOINT)
    assert profile["param_schema"]["duration"]["enum"] == [4, 5, 6, 7]
    assert profile["param_schema"]["resolution"]["enum"] == ["4k", "720p"]
    row = SimpleNamespace(
        models={"key": spec}, id=uuid.uuid4(), endpoint=ARK_ENDPOINT, verification={}, revision=1
    )
    view = personal_channels.public_model(row, "key")
    assert view["configured_parameters"] == {"resolution": ["4k", "720p"]}
    assert view["parameters"]["duration"] == [4, 5, 6, 7]


def test_request_without_parameters_respects_channel_limits(monkeypatch):
    provider = ArkVideoProvider(
        endpoint=ARK_ENDPOINT,
        config={
            "model": MODEL,
            "max_video_seconds": 8,
            "param_schema": {"resolution": {"enum": ["1080p"]}, "aspect_ratio": {"enum": ["9:16"]}},
        },
    )
    payload = {}

    def submit(_method, _path, *, json):
        payload.update(json)
        return {"id": "fake-task"}

    monkeypatch.setattr(provider, "_request", submit)
    provider.submit(GenerationRequest(request_type="video", prompt="sunset"))
    assert (payload["duration"], payload["resolution"], payload["ratio"]) == (4, "1080p", "9:16")


@pytest.mark.parametrize(
    "config,label",
    [
        ({"max_video_seconds": 3}, "时长"),
        ({"param_schema": {"resolution": {"enum": ["unsupported"]}}}, "分辨率"),
    ],
)
def test_impossible_old_restrictions_stop_generation(config, label):
    provider = ArkVideoProvider(config={"model": MODEL, **config}, endpoint=ARK_ENDPOINT)
    with pytest.raises(CapabilityUnsupported, match=label):
        provider.validate_request(GenerationRequest(request_type="video", prompt="sunset"))


def test_saved_channel_defaults_visible_to_editor_and_project_composer(studio):  # noqa: F811
    client, _, ids = studio
    base, cid = setup(client, ids["project"], endpoint=ARK_ENDPOINT)
    model = add(client, base, cid, model=MODEL, modality="video", protocol="ark_video")
    assert model["configured_parameters"] == {}
    assert model["parameters"]["duration"] == list(range(4, 31))
    caps = client.get(f"{base}/providers/{model['provider_name']}/capabilities").json()
    assert caps["param_schema"] == {k: {"enum": v} for k, v in model["parameters"].items()}
    invalid = client.put(
        f"{base}/model-channels/{cid}/models/{model['id']}",
        json={
            "model": MODEL,
            "name": "Seedance",
            "modality": "video",
            "protocol": "ark_video",
            "revision": model["revision"],
            "parameters": {"resolution": ["invalid"]},
        },
    )
    assert invalid.status_code == 422
