"""A reset must preserve model identities across all three management scopes."""

import pytest

from tests.test_media_workflow import changing_video, studio  # noqa: F401
from tests.test_platform_models import admin


@pytest.mark.parametrize("scope", ["project", "platform", "personal"])
def test_reset_connection_scopes(studio, scope):  # noqa: F811
    client, sessions, ids = studio
    admin(sessions, ids)
    base = {
        "project": f"/api/v1/projects/{ids['project']}/model-channels",
        "platform": "/api/v1/admin/models/model-channels",
        "personal": "/api/v1/me/model-channels",
    }[scope]
    data = {
        "name": "工作组视频",
        "endpoint": "https://proxy.example/v1",
        "token": "fixture",
        "provider_template_id": "hunyuan",
    }
    ident = client.post(base, json=data).json()["id"]
    path = f"{base}/{ident}"
    model = {
        "name": "混元",
        "model": "hy-video-v1.5",
        "protocol": "hunyuan_video",
        "modality": "video",
    }
    model_id = client.post(path + "/models", json=model).json()["id"]

    def current():
        return next(c for c in client.get(base).json()["channels"] if c["id"] == ident)

    def reset(target, **fields):
        return client.post(
            path + "/reset", json={"revision": current()["revision"], "target": target, **fields}
        )

    stale_revision = current()["revision"]
    assert reset("credential").status_code == 200
    row = current()
    assert (
        row["name"] == data["name"] and row["endpoint"] == data["endpoint"] and not row["has_token"]
    )
    assert client.post(path + "/reset", json={"revision": stale_revision}).status_code == 409
    assert client.put(path, json={**data, "revision": row["revision"]}).status_code == 200
    assert reset("endpoint").status_code == 200
    row = current()
    assert row["endpoint"] == "https://tokenhub.tencentmaas.com/v1" and not row["has_token"]
    assert [m["id"] for m in row["models"]] == [model_id]
    assert (
        client.put(
            path, json={**data, "endpoint": row["endpoint"], "revision": row["revision"]}
        ).status_code
        == 200
    )
    assert reset("connection").status_code == 200
    assert current()["models"][0]["id"] == model_id and not current()["has_token"]
    assert reset("connection", remove_model_ids=[]).status_code == 409
    assert reset("credential", remove_model_ids=[model_id]).status_code == 422
    assert reset("connection", remove_model_ids=[model_id]).status_code == 200
    assert current()["models"] == [] and current()["name"] == data["name"]
    # Custom endpoints have no template address to restore.
    custom = {**data, "provider_template_id": None}
    ident = client.post(base, json=custom).json()["id"]
    path = f"{base}/{ident}"
    assert reset("connection").status_code == 200
    assert current()["endpoint"] == "" and not current()["has_token"]
    assert client.put(path, json={**custom, "revision": current()["revision"]}).status_code == 200
    assert current()["has_token"]


def test_video_template_to_saved_model(studio):  # noqa: F811
    client, _, ids = studio
    base = f"/api/v1/projects/{ids['project']}/model-channels"
    for template, code, endpoint, max_seconds in (
        ("hunyuan", "hy-video-v1.5", "https://tokenhub.tencentmaas.com/v1", 5),
        ("happywan", "happywan-prime", "https://ws-test.cn-beijing.maas.aliyuncs.com/api/v1", 45),
        ("muse", "muse-video", "https://videos.example/v1", 12),
    ):
        suggested = client.get(base).json()["suggestions"][template]
        choice = next(s for s in suggested if s["model"] == code)
        channel = client.post(
            base,
            json={
                "provider_template_id": template,
                "name": template,
                "endpoint": endpoint,
                "token": "fixture",
            },
        ).json()
        path = f"{base}/{channel['id']}"
        facts = client.get(
            path + "/model-capabilities",
            params={"model": code, "protocol": choice["protocol"], "modality": "video"},
        ).json()
        request = {
            k: choice[k]
            for k in ("model", "name", "protocol", "modality", "parameters", "max_video_seconds")
            if k in choice
        }
        saved = client.post(path + "/models", json=request)
        assert saved.status_code == 200, saved.text
        model = saved.json()
        assert model["max_video_seconds"] == max_seconds and model["parameters"]["duration"]
        if template == "happywan":
            assert model["max_reference_images"] == 16 and model["max_reference_videos"] == 10
            assert model["parameters"]["duration"] == list(range(2, 46))
            assert facts["model_images"] == 50
        if template == "hunyuan":
            assert model["max_reference_images"] == 1 and model["parameters"]["duration"] == [5]
        if template == "muse":
            assert not facts.get("documentation_url") and model["parameters"]["size"] == [
                "1280x720",
                "720x1280",
            ]


def test_reset_respects_active_generations_and_shared_routes(studio):  # noqa: F811
    import uuid

    from app.models.generation import GenerationJob
    from tests.test_creative_models import group
    from tests.test_model_channels import add, setup

    client, sessions, ids = studio
    root, one = setup(client, ids["project"], name="主连接")
    _, two = setup(client, ids["project"], name="备用连接")
    first, second = add(client, root, one), add(client, root, two)
    logical = group(client, root, [first, second])
    job_id = uuid.uuid4()
    with sessions.begin() as db:
        db.add(
            GenerationJob(
                id=job_id,
                project_id=uuid.UUID(ids["project"]),
                target_type="shot",
                target_id=uuid.UUID(ids["shot"]),
                created_by=ids["user"],
                provider=first["provider_name"],
                input_snapshot={},
                status="running",
            )
        )
    path = f"{root}/model-channels/{one}/reset"
    assert client.post(path, json={"revision": 1}).status_code == 409
    with sessions.begin() as db:
        db.get(GenerationJob, job_id).status = "succeeded"
    assert client.post(path, json={"revision": 1}).status_code == 200

    def routes():
        return next(
            m for m in client.get(root + "/creative-models").json() if m["id"] == logical["id"]
        )

    assert routes()["available_routes"] == 1
    assert len(routes()["routes"]) == 2
    assert (
        client.post(path, json={"revision": 2, "remove_model_ids": [first["id"]]}).status_code
        == 200
    )
    assert [r["profile_id"] for r in routes()["routes"]] == [second["id"]]
    with sessions() as db:
        assert db.get(GenerationJob, job_id).status == "succeeded"


def test_new_video_channels_through_workbench_and_worker(studio, changing_video, monkeypatch):  # noqa: F811
    import io
    import urllib.request
    import uuid

    from app.adapters.generation.provider_media import JsonMedia
    from tests.test_model_channels import add, setup

    client, _, ids = studio
    output_url = "https://media.example/result.mp4"
    submissions = []

    def upstream(adapter, method, path, **kwargs):
        if method == "POST":
            submissions.append(adapter.name)
            return {
                "hunyuan_video": {"task_id": "sample"},
                "muse_video": {"id": "sample"},
                "happywan_video": {"output": {"task_id": "sample"}},
            }[adapter.name]
        return {
            "hunyuan_video": {"status": "succeeded", "videos": [{"url": output_url}]},
            "muse_video": {"status": "completed", "url": output_url},
            "happywan_video": {"output": {"task_status": "SUCCEEDED", "video_url": output_url}},
        }[adapter.name]

    def download(url, timeout):
        assert url == output_url
        return io.BytesIO(changing_video)

    monkeypatch.setattr(JsonMedia, "_request", upstream)
    monkeypatch.setattr(urllib.request, "urlopen", download)
    for template, code, endpoint in [
        ("hunyuan", "hy-video-v1.5", "https://tokenhub.tencentmaas.com/v1"),
        ("happywan", "happywan", "https://ws.cn-beijing.maas.aliyuncs.com/api/v1"),
        ("muse", "muse-video", "https://gateway.example/v1"),
    ]:
        root, channel = setup(
            client, ids["project"], provider_template_id=template, endpoint=endpoint
        )
        profile = add(
            client,
            root,
            channel,
            name=code,
            model=code,
            modality="video",
            protocol=template + "_video",
            parameters={"duration": [5]},
        )
        payload = {
            "request_key": str(uuid.uuid4()),
            "provider": profile["provider_name"],
            "request_type": "video",
            "prompt_override": "窗帘轻轻摆动",
            "provider_params": {"duration": 5},
        }
        result = client.post(root + "/workbench/generate", json=payload)
        assert result.status_code == 200 and result.json()["status"] == "succeeded", result.text
        target = result.json()["target_id"]
        outputs = client.get(
            root + "/generations", params={"target_type": "creation", "target_id": target}
        ).json()
        assert (
            len(outputs) == 1
            and outputs[0]["output_type"] == "video"
            and outputs[0]["output_blob_hash"]
        )
        assert (
            client.post(root + "/workbench/generate", json=payload).json()["id"]
            == result.json()["id"]
        )
    assert submissions == ["hunyuan_video", "happywan_video", "muse_video"]
