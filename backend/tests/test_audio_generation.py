"""Each audio route must deliver a playable result through the shared media workflow."""

# ruff: noqa: F811
import base64
import uuid

import pytest

from app.adapters.contracts import GenerationRequest, JobHandle
from app.adapters.generation.audio import AUDIO_ADAPTERS, Audio
from app.adapters.generation.video_specs import happywan_endpoint
from app.core.errors import ProviderError
from app.models.storage import Blob
from app.modules.generation import media_engine
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_model_channels import add, setup

CLIP = b"sample audio"
ENCODED = base64.b64encode(CLIP).decode()
URL = "https://example.com/result.mp3"
HEX_REPLY = {"base_resp": {"status_code": 0}, "data": {"audio": CLIP.hex()}}
ROUTES = {
    "minimax_speech": ("/t2a_v2", HEX_REPLY),
    "minimax_music": ("/music_generation", HEX_REPLY),
    "elevenlabs_music": ("/music", CLIP),
    "elevenlabs_speech": ("/text-to-speech/JBFqnCBsd6RMkjVDRZzb", CLIP),
    "elevenlabs_sfx": ("/sound-generation", CLIP),
    "stepfun_speech": ("/audio/speech", CLIP),
    "google_music": (
        "/v1beta/interactions",
        {"steps": [{"type": "model_output", "content": [{"type": "audio", "data": ENCODED}]}]},
    ),
    "mureka_music": (
        "/instrumental/generate",
        {"id": "task"},
        "/instrumental/query/task",
        {"status": "succeeded", "choices": [{"url": URL}]},
    ),
    "atlas_music": (
        "/model/generateAudio",
        {"data": {"id": "task"}},
        "/model/prediction/task",
        {"data": {"status": "completed", "outputs": [URL]}},
    ),
    "atlas_speech": (
        "/model/generateAudio",
        {"data": {"id": "task"}},
        "/model/prediction/task",
        {"data": {"status": "completed", "outputs": [URL]}},
    ),
    "sonilo_music": (
        "/text-to-music",
        {"task_id": "task"},
        "/tasks/task",
        {"status": "completed", "audio": [{"url": URL}]},
    ),
    "sonilo_sfx": (
        "/text-to-sfx",
        {"task_id": "task"},
        "/tasks/task",
        {"status": "completed", "audio": [{"url": URL}]},
    ),
    "stepfun_music": (
        "/audio/music/submit",
        {"task_id": "task"},
        "/audio/music/query",
        {"status": "SUCCESS", "audio": ENCODED},
    ),
}


@pytest.mark.parametrize("adapter", AUDIO_ADAPTERS, ids=lambda cls: cls.name)
def test_audio_protocol(adapter, monkeypatch):
    expected = ROUTES[adapter.name]
    calls = []

    def upstream(self, method, path, **kwargs):
        calls.append(path)
        if len(calls) == 1:
            assert method == "POST" and "保留原文" in str(kwargs)
            return expected[1]
        assert path == expected[2]
        return expected[3]

    monkeypatch.setattr(Audio, "_request", upstream)
    config = {"model": adapter.models[0]}
    route = adapter(config=config)
    handle = route.submit(GenerationRequest(request_type="audio", prompt="保留原文"))
    if route.resumable:
        route = adapter(config=config)
        handle = JobHandle(external_job_id=handle.external_job_id)
    result = route.poll(handle)
    assert calls == list(expected[::2])
    assert result.status == "succeeded" and len(result.outputs) == 1
    output = result.outputs[0]
    assert output.type == "audio" and (output.data == CLIP or output.url == URL)


def test_three_audio_models_share_connection_and_deliver_playable_results(
    studio, monkeypatch, tmp_path
):  # noqa: F811
    client, sessions, ids = studio
    root, channel = setup(
        client,
        ids["project"],
        provider_template_id="elevenlabs",
        endpoint="https://api.elevenlabs.io/v1",
    )
    path = tmp_path / "fixture.mp3"
    media_engine.run(
        ["-f", "lavfi", "-i", "sine=frequency=440:duration=0.3", "-c:a", "libmp3lame", str(path)]
    )
    submissions = []

    def upstream(self, method, path_name, **kwargs):
        assert method == "POST" and kwargs["binary"]
        assert (kwargs["json"].get("text") or kwargs["json"].get("prompt")) == "雨落在窗上。"
        submissions.append(path_name)
        return path.read_bytes()

    monkeypatch.setattr(Audio, "_request", upstream)
    profiles = []
    for adapter in [a for a in AUDIO_ADAPTERS if a.name.startswith("elevenlabs_")]:
        profile = add(
            client,
            root,
            channel,
            name=adapter.name,
            model=adapter.models[0],
            modality="audio",
            protocol=adapter.name,
            parameters={},
        )
        profiles.append(profile["id"])
        payload = {
            "request_key": str(uuid.uuid4()),
            "provider": profile["provider_name"],
            "request_type": "audio",
            "prompt_override": "雨落在窗上。",
        }
        response = client.post(root + "/workbench/generate", json=payload)
        assert response.status_code == 200 and response.json()["status"] == "succeeded", (
            response.text
        )
        job = response.json()
        result = client.get(
            root + "/generations", params={"target_type": "creation", "target_id": job["target_id"]}
        ).json()
        assert len(result) == 1 and result[0]["output_type"] == "audio"
        material = client.get(root + "/library/generated/" + result[0]["id"]).json()
        assert material["output_type"] == "audio" and material["duration_ms"] > 0
        listing = client.get(
            root + "/library/materials", params={"source": "generated", "kind": "audio"}
        ).json()
        assert any(item["id"] == material["id"] for item in listing["items"])
        sources = client.get(root + "/audio-sources").json()
        assert any(item["id"] == material["id"] for item in sources["items"])
        with sessions() as db:
            blob = db.get(Blob, result[0]["output_blob_hash"])
            assert blob.mime == "audio/mpeg" and blob.duration_ms > 0
        assert client.post(root + "/workbench/generate", json=payload).json()["id"] == job["id"]
    mixed = client.post(
        root + "/creative-models",
        json={
            "name": "错误的备用线路",
            "modality": "audio",
            "routes": [{"profile_id": key} for key in profiles[:2]],
        },
    )
    assert mixed.status_code >= 400 and "相同的音频用途" in mixed.text
    assert submissions == ["/music", "/text-to-speech/JBFqnCBsd6RMkjVDRZzb", "/sound-generation"]


def test_bailian_happywan_workspace(studio):  # noqa: F811
    client, _, ids = studio
    endpoint = "https://dashscope.aliyuncs.com/api/v1"
    root, channel = setup(
        client, ids["project"], provider_template_id="bailian-media", endpoint=endpoint
    )
    choices = client.get(root + "/model-channels").json()["suggestions"]["bailian-media"]
    assert any(c["model"] == "happywan-prime" for c in choices)
    model = {
        "name": "测试",
        "model": "happywan-prime",
        "protocol": "happywan_video",
        "modality": "video",
    }
    url = f"{root}/model-channels/{channel}/models"
    assert client.post(url, json=model).status_code >= 400
    saved = client.post(url, json={**model, "workspace_id": "ws-test"})
    assert saved.status_code == 200 and saved.json()["workspace_id"] == "ws-test", saved.text
    assert (
        happywan_endpoint(endpoint, "ws-test")
        == "https://ws-test.cn-beijing.maas.aliyuncs.com/api/v1"
    )


def test_invalid_output_and_private_audio_url_rejected():
    from app.adapters.generation.audio_download import fetch_audio

    with pytest.raises(ValueError):
        media_engine.validate_output(b"incorrect format", "audio")
    with pytest.raises(ProviderError):
        fetch_audio("https://127.0.0.1/test.mp3", 1024)
