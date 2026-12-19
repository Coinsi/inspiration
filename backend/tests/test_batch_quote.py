"""The preview and the confirmed sequence share one input resolver and price."""

# ruff: noqa: F811
import uuid

from sqlalchemy import func, select

from app.adapters.generation.mock import MockProvider
from app.models.billing import CreditReservation
from app.models.generation import GenerationJob
from app.models.shot import ShotBatch
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def batch(client, ids):
    root = f"/api/v1/projects/{ids['project']}"
    scene = client.get(root + "/shots/" + ids["shot"]).json()["scene_id"]
    scope = root + f"/scenes/{scene}"
    second = post_ok(client, scope + "/shots", {"title": "End", "description": "The pier."})
    data = {
        "request_key": str(uuid.uuid4()),
        "provider": "mock",
        "shot_ids": [ids["shot"], second["id"]],
    }
    return root, scope + "/generation-batches", data


def test_review_is_free_stale_inputs_block_all_jobs_and_retry_reuses(studio, monkeypatch):
    client, sessions, ids = studio
    root, path, data = batch(client, ids)
    calls = []
    original = MockProvider.submit

    def count(self, req):
        calls.append(req.prompt)
        return original(self, req)

    monkeypatch.setattr(MockProvider, "submit", count)
    quote = post_ok(client, path + "/preview", data)
    assert quote["estimated_points"] == "20" and quote["reserved_points"] == "0"
    assert len(quote["items"]) == 2 and all(not item["reused"] for item in quote["items"])
    assert post_ok(client, path + "/preview", data) == quote
    assert client.patch(
        root + "/shots/" + ids["shot"], json={"prompt_override": "New light"}
    ).is_success
    stale = client.post(path, json={**data, "quote_key": quote["quote_key"]})
    assert stale.status_code == 409, stale.text
    assert calls == []
    with sessions() as db:
        for table in (GenerationJob, CreditReservation, ShotBatch):
            assert db.scalar(select(func.count()).select_from(table)) == 0
    current = post_ok(client, path + "/preview", data)
    assert current["items"][0]["prompt"] == "New light"
    payload = {**data, "quote_key": current["quote_key"]}

    def submit(body):
        response = client.post(path, json=body)
        assert response.status_code == 202, response.text
        return response.json()

    first = submit(payload)
    assert submit(payload)["id"] == first["id"]
    assert calls == [row["prompt"] for row in current["items"]]
    again = {**data, "request_key": str(uuid.uuid4())}
    reused = post_ok(client, path + "/preview", again)
    assert all(item["reused"] for item in reused["items"]) and reused["estimated_points"] == "0"
    repeated = submit({**again, "quote_key": reused["quote_key"]})
    assert len(calls) == 2 and {r["job_id"] for r in first["items"]} == {
        r["job_id"] for r in repeated["items"]
    }


def test_review_shows_video_first_frame_and_rejects_unavailable_shot(studio, monkeypatch):
    client, _, ids = studio
    root, path, data = batch(client, ids)
    post_ok(client, root + "/shots/" + ids["shot"] + "/generate", {})
    image = client.get(
        root + "/generations", params={"target_type": "shot", "target_id": ids["shot"]}
    ).json()[0]
    post_ok(client, root + f"/generations/{image['id']}/select", {})
    caps = (
        MockProvider()
        .capabilities()
        .model_copy(
            update={
                "features": {"first_frame"},
                "max_reference_images": 1,
            }
        )
    )
    monkeypatch.setattr(MockProvider, "capabilities", lambda self: caps)
    data["media_type"] = "video"
    review = post_ok(client, path + "/preview", data)
    assert review["items"][0]["references"] == [
        {"blob_hash": image["output_blob_hash"], "role": "first_frame", "names": []}
    ]
    assert not review["items"][1]["references"]
    assert all("input_snapshot" not in item for item in review["items"])
    assert client.delete(root + "/shots/" + data["shot_ids"][1]).is_success
    assert client.post(path, json={**data, "quote_key": review["quote_key"]}).status_code == 404
    assert not client.get(path).json()
    data["shot_ids"] = [str(uuid.uuid4())]
    assert client.post(path + "/preview", json=data).status_code == 404


def test_blocked_model_has_no_confirmable_quote(studio, monkeypatch):
    client, _, ids = studio
    root, path, data = batch(client, ids)
    caps = MockProvider().capabilities().model_copy(update={"modalities": {"video"}})
    monkeypatch.setattr(MockProvider, "capabilities", lambda self: caps)
    result = post_ok(client, path + "/preview", data)
    assert result["quote_key"] is None and result["estimated_points"] is None
    assert all(item["error"] for item in result["items"])
    assert not client.get(path).json()


def test_reservations_and_quota_are_distinct_and_repricing_requires_review(studio, monkeypatch):
    from app.modules.billing import wallet
    from app.modules.generation import billing

    client, sessions, ids = studio
    _, path, data = batch(client, ids)
    monkeypatch.setattr(wallet, "payment_required", lambda db: True)
    monkeypatch.setattr(billing, "platform_funded", lambda db, job: True)
    monkeypatch.setattr(billing, "quoted_units", lambda job: wallet.points_to_units("17.75"))
    result = post_ok(client, path + "/preview", data)
    assert result["estimated_points"] == "20"
    assert result["reserved_points"] == "35.5"
    monkeypatch.setattr(billing, "quoted_units", lambda job: wallet.points_to_units("18"))
    changed = client.post(path, json={**data, "quote_key": result["quote_key"]})
    assert changed.status_code == 409
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(CreditReservation)) == 0
        assert db.scalar(select(func.count()).select_from(GenerationJob)) == 0
