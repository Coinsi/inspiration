"""Text model selection stays scoped and survives a queued creative request."""

import uuid

from app.adapters.decomposition import cloud_llm
from app.core.crypto import encrypt
from tests.model_fixture import channel_profile
from app.modules.generation import editing
from app.modules.narrative import tasks
from tests.test_media_workflow import studio  # noqa: F401


def test_text_override_is_scoped_and_reaches_queued_and_immediate_calls(studio, monkeypatch):  # noqa: F811
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    with sessions.begin() as db:
        for name, kind, project in [
            ("primary", "llm", ids["project"]),
            ("editor", "llm", ids["project"]),
            ("other", "llm", ids["other"]),
            ("camera", "generation", ids["project"]),
        ]:
            db.add(
                channel_profile(
                    db,
                    project_id=uuid.UUID(str(project)),
                    provider_name=name,
                    kind=kind,
                    enabled=True,
                    endpoint="https://example.invalid/v1",
                    credentials_encrypted=encrypt("test"),
                    config={"model": name, "is_default": name == "primary"},
                )
            )
    called = []

    def upstream(system, content, endpoint, key, model, *, sdk_provider):
        called.append(model)
        return '{"prompt":"Revised","avoid":"","explanation":"","assumptions":[]}'

    monkeypatch.setattr(editing, "_chat", upstream)
    for params, expected in [
        ({}, "primary"),
        ({"model_provider": "editor"}, "editor"),
        ({}, "primary"),
    ]:
        response = client.post(root + "/prompts/optimize", json={"prompt": "scene", **params})
        assert response.status_code == 200, response.text
        assert response.json()["optimizer_model"] == expected
    for name in ("other", "camera"):
        assert (
            client.post(
                root + "/prompts/optimize", json={"prompt": "scene", "model_provider": name}
            ).status_code
            == 404
        )
    assert called == ["primary", "editor", "primary"]
    novel = client.post(
        root + "/novels/import",
        files={"file": ("novel.txt", "第一章 清晨\n天亮了。".encode(), "text/plain")},
    ).json()
    chapter = client.get(root + f"/novels/{novel['id']}/directory").json()["chapters"][0]["id"]
    assert (
        client.post(
            root + "/script-tasks", json={"chapter_id": chapter, "model_provider": "other"}
        ).status_code
        == 404
    )
    task = client.post(
        root + "/script-tasks", json={"chapter_id": chapter, "model_provider": "editor"}
    )
    assert task.status_code == 202, task.text
    assert (
        client.post(
            root + "/script-tasks", json={"chapter_id": chapter, "model_provider": "primary"}
        ).status_code
        == 409
    )

    def write_script(system, content, endpoint, key, model, *, sdk_provider):
        called.append(model)
        return '{"blocks":[{"type":"action","text":"The sun rises."}]}'

    monkeypatch.setattr(cloud_llm, "_chat", write_script)
    monkeypatch.setattr(tasks, "SessionLocal", sessions)
    assert tasks.run_once()
    assert client.get(root + f"/chapters/{chapter}/script-task").json()["status"] == "succeeded"
    assert called[-1] == "editor"
