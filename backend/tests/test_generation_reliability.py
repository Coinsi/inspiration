# ruff: noqa: F811
import base64
import json
import uuid
from types import SimpleNamespace

import pytest
from sqlalchemy import func, select

from app.adapters.generation.provider_media import JsonMedia
from app.core.config import settings
from app.core.crypto import encrypt
from app.models.billing import BillingSettings, CreditReservation
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.models.personal_model import PersonalModelService
from app.modules.billing import wallet
from app.modules.conversation import production
from app.modules.generation import jobs, media_engine, personal
from app.modules.harness import runtime
from tests.test_creative_models import group
from tests.test_generation_billing import account
from tests.test_generation_receipt_recovery import make_poll_due
from tests.test_harness_finish_validation import claim, queue_finish
from tests.test_harness_runtime import registered_fixture_kernel  # noqa: F401
from tests.test_litellm_sdk import js, upstream
from tests.test_media_workflow import changing_video, studio  # noqa: F401
from tests.test_model_channels import add, setup
from tests.test_platform_models import ROOT, admin


def ok(r):
    assert r.status_code == 200, r.text
    return r.json()


def rid():
    return str(uuid.uuid4())


def root(ids):
    return "/api/v1/projects/" + str(ids["project"])


def jobbody(model, n=1):
    return {
        "request_key": rid(),
        "prompt_override": "studio portrait",
        "provider": model["provider_name"],
        "count": n,
    }


def single_image(*_):
    return js(
        {"created": 1, "data": [{"b64_json": base64.b64encode(media_engine.mock_image()).decode()}]}
    )


@pytest.mark.parametrize(
    ("protocol", "request_counts"), [("litellm", [3]), ("gpt_image", [1, 1, 1])]
)
def test_incomplete_image_batch_releases_entire_reservation(
    studio, monkeypatch, protocol, request_counts
):
    client, sessions, ids = studio
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")
    admin(sessions, ids)
    replies = iter([single_image(), js({"data": []}), js({"data": []})])
    with upstream(lambda *_: next(replies)) as (endpoint, calls):
        cid = ok(
            client.post(
                ROOT + "/model-channels",
                json={"name": "billed", "endpoint": endpoint, "token": "dummy"},
            )
        )["id"]
        profile = add(
            client,
            ROOT,
            cid,
            model="gpt-image-1",
            protocol=protocol,
            sdk_provider="openai",
            price={"mode": "per_request", "amount": "1.25"},
        )
        model = group(client, ROOT, [profile])
        with sessions() as db:
            db.add(BillingSettings(id=1, payment_required=True))
            wallet.change(db, ids["user"], "test_funding", uuid.uuid4(), available=1000)
            db.commit()
        job = ok(client.post(root(ids) + "/workbench/generate", json=jobbody(model, 3)))
        assert [json.loads(call[3]).get("n", 1) for call in calls] == request_counts
        assert (
            job["status"] == "failed"
            and job["routing_state"]["failure"]["code"] == "OUTPUT_COUNT_MISMATCH"
        )
        assert job["credit_reservation"]["status"] == "released"
        with sessions() as db:
            assert db.scalar(select(func.count()).select_from(Generation)) == 0
            res = db.get(CreditReservation, uuid.UUID(job["id"]))
            assert res is not None and res.status == "released", account(studio)
        assert account(studio) == (1000, 0)
        detail = ok(client.get(root(ids) + "/jobs/" + job["id"]))
        english = ok(
            client.get(root(ids) + "/jobs/" + job["id"], headers={"Accept-Language": "en"})
        )
        assert "expected 3, received 1" in english["error"] and "实际返回 1" in detail["error"]
        history = ok(client.get(root(ids) + "/workbench/creations"))
        assert (
            job["credit_reservation"]
            == detail["credit_reservation"]
            == history[0]["jobs"][0]["credit_reservation"]
        )


def test_route_change_between_queue_and_first_dispatch(studio, monkeypatch):
    client, sessions, ids = studio
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")
    monkeypatch.setattr(jobs, "dispatch", lambda db, job: job)
    with upstream(single_image) as (ep1, c1), upstream(single_image) as (ep2, c2):
        base, cid = setup(client, ids["project"], endpoint=ep1)
        p = add(client, base, cid, model="gpt-image-1", protocol="litellm", sdk_provider="openai")
        m = group(client, base, [p])
        direct = ok(client.post(base + "/workbench/generate", json=jobbody(p)))
        routed = ok(client.post(base + "/workbench/generate", json=jobbody(m)))
        ok(
            client.put(
                base + "/model-channels/" + cid,
                json={
                    "name": "new service",
                    "endpoint": ep2,
                    "token": "dummy2",
                    "enabled": True,
                    "revision": 1,
                },
            )
        )
        for target in (direct, routed):
            with sessions() as db:
                jobs.execute(db, uuid.UUID(target["id"]))
        assert not c1 and not c2
        assert ok(client.get(base + "/jobs/" + direct["id"]))["status"] == "failed"
        result = ok(client.get(base + "/jobs/" + routed["id"]))
        assert result["status"] == "failed" and result["routing_state"]["phase"] == "skipped"


def test_unrelated_text_config_preserves_accepted_personal_video(studio, monkeypatch):
    client, sessions, ids = studio
    monkeypatch.setattr(settings, "celery_eager", False)
    monkeypatch.setattr(personal, "validate_endpoint", lambda *a, **kw: None)
    with sessions() as db:
        row = PersonalModelService(
            user_id=ids["user"],
            name="test service",
            preset_id="custom-fixture",
            endpoint="https://offline.invalid/v1",
            credentials_encrypted=encrypt("fake"),
            models={
                "video": {
                    "modality": "video",
                    "model": "muse-video",
                    "protocol": "muse_video",
                    "name": "video",
                },
                "text": {
                    "modality": "text",
                    "model": "writer",
                    "protocol": "cloud_llm",
                    "name": "text",
                },
            },
        )
        db.add(row)
        db.commit()
        mid, rev = row.id, row.revision
    calls = []

    def upstream_call(self, method, path, **kw):
        calls.append(method)
        return {"id": "fixed-video"} if method == "POST" else {"status": "in_progress"}

    monkeypatch.setattr(JsonMedia, "_request", upstream_call)
    base = root(ids)
    job = ok(
        client.post(
            base + "/workbench/generate",
            json={
                "request_key": rid(),
                "provider": personal.provider_name(mid, "video"),
                "request_type": "video",
                "prompt_override": "scene",
            },
        )
    )
    jid = uuid.UUID(job["id"])
    with sessions() as db:
        jobs.execute(db, jid)
    with sessions() as db:
        jobs.execute(db, jid, receipt_only=True)
    assert calls == ["POST", "GET"]
    ok(
        client.patch(
            f"/api/v1/me/model-services/{mid}/models/text/input-capabilities",
            json={
                "revision": rev,
                "input_capabilities": {"modalities": ["text", "image"], "max_images": 1},
            },
        )
    )
    with sessions() as db:
        make_poll_due(db, jid)
        jobs.execute(db, jid, receipt_only=True)
    result = ok(client.get(base + "/jobs/" + str(jid)))
    assert result["status"] == "running", result["error"]
    with sessions() as db:
        assert db.get(GenerationJob, jid).external_job_id == "fixed-video"
    assert calls == ["POST", "GET", "GET"]


def test_chat_projects_only_the_selected_final_artifact(studio, changing_video):
    sessions, ids, rid_, parent, video = queue_finish(studio, changing_video)
    runtime.execute(claim(sessions, rid_), sessions)
    runtime.execute(claim(sessions, rid_), sessions)
    with sessions() as db:
        run = db.get(ProductionRun, rid_)
        assert run.status == "succeeded"
        selected = db.get(ProductionTask, parent).result["verified_outputs"]
        assert [out["reference"] for out in selected] == [video]
        message = SimpleNamespace(context={})
        production._project(db, message, run)
        assert message.status == "completed"
        projected = message.context["outputs"]
        assert [(p["id"], p["type"]) for p in projected] == [(video["id"], "video")]
