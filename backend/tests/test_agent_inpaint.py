"""A chat plan must show the actual mask before reserving or dispatching."""

# ruff: noqa: F811
import base64
import copy
import io
import uuid

import pytest
from PIL import Image
from sqlalchemy import func, select

from app.adapters.generation.gpt_image import GptImageProvider
from app.core.errors import CapabilityUnsupported, Conflict, Forbidden, NotFound, QuotaExceeded
from app.models.billing import BillingSettings, CreditReservation
from app.models.conversation import ConversationMessage
from app.models.engineering import EngineeringDelivery
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.models.shot import Shot
from app.models.storage import Blob
from app.modules.billing import wallet
from app.modules.generation import jobs, media_engine
from app.modules.harness import inpaint_plan, job_authorization, service
from app.modules.tools.contracts import ToolContext
from app.storage import cas
from tests.test_agent_authoring import Author
from tests.test_agent_canvas import execute_children
from tests.test_creative_models import group
from tests.test_generation_billing import account
from tests.test_harness_context import context
from tests.test_harness_runtime import command
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_model_channels import add
from tests.test_platform_models import ROOT, shared


def setup(studio, monkeypatch):
    client, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    original = client.post(
        root + f"/media/shot/{ids['shot']}/upload",
        files={"file": ("coast.png", media_engine.mock_image(), "image/png")},
    ).json()
    channel = shared(client, sessions, ids)
    options = {
        "protocol": "gpt_image",
        "max_reference_images": 2,
        "parameters": {"size": ["640x360"]},
        "price": {"mode": "per_request", "amount": "1.25"},
    }
    first = add(client, ROOT, channel, model="gpt-image-1", mask_editing=True, **options)
    second = add(client, ROOT, channel, name="普通模型", model="gpt-image-2", **options)
    model = group(client, ROOT, [second, first])
    with sessions.begin() as db:
        db.add(BillingSettings(id=1, payment_required=True))
        wallet.change(db, ids["user"], "test_funding", uuid.uuid4(), available=1000)
    submits = []

    def upstream(self, request):
        submits.append(request.data)
        return {"data": [{"b64_json": base64.b64encode(media_engine.mock_image()).decode()}]}

    monkeypatch.setattr(GptImageProvider, "_http", upstream)
    args = {
        "provider": model["provider_name"],
        "prompt": "调整灯塔的颜色",
        "reference": {"generation_id": original["id"]},
        "expected_blob_hash": original["output_blob_hash"],
        "strokes": [
            {"radius": 0.14, "points": [[0.5, 0.4], [0.6, 0.4]]},
            {"radius": 0.02, "points": [[0.5, 0.4]], "erase": True},
        ],
    }
    return root, submits, args


def test_mask_proposal_must_respect_the_original_shot_scope(studio, monkeypatch):
    from tests.test_harness_context import context

    _, sessions, ids = studio
    _, submissions, args = setup(studio, monkeypatch)
    with sessions() as db:
        ctx = context(db, ids)
        for grant in (
            ToolContext(scope=[{"target_type": "shot", "target_id": str(uuid.uuid4())}]),
            ToolContext(input_context={"narrowed_scope": True}),
        ):
            with pytest.raises(Forbidden):
                inpaint_plan.propose(db, ctx, grant, inpaint_plan.MaskPlan(**args))
        selected = ToolContext(scope=[{"target_type": "shot", "target_id": ids["shot"]}])
        assert not inpaint_plan.propose(
            db, ctx, selected, inpaint_plan.MaskPlan(**args)
        )["submitted"]
    assert not submissions


def propose(studio, monkeypatch, args):
    _, sessions, _ = studio
    author = Author(studio, monkeypatch)
    author.action(
        kind="tool", tool="capabilities.discover", arguments={"names": ["media.inpaint_plan"]}
    )
    parent = author.action(kind="tool", tool="media.inpaint_plan", arguments=args)
    with sessions() as db:
        task = db.get(ProductionTask, parent)
        assert task.status == "waiting_plan", (task.status, task.error, task.state.get("steps"))
        prod = db.get(ConversationMessage, author.message_id).context["production"]
        assert prod["status"] == "needs_plan_approval"
        quote = prod["plan_estimate"]
        assert quote["status"] == "estimated" and quote["minimum_budget"] == 2
        assert not db.scalar(select(CreditReservation))
        assert "mask_hash" not in str(prod)
        return author, quote["items"][0]["inpaint"]["preview_key"]


def approve(author, token, *, budget=2):
    key = uuid.uuid4()
    for _ in range(2):
        with author.sessions.begin() as db:
            command(
                db,
                author.ids,
                author.run_id,
                "approve_plan",
                budget_points=budget,
                request_key=key,
                expected_revision=1,
                review_id=token,
            )


def preview_url(root, author, key):
    return root + f"/production/runs/{author.run_id}/mask-preview?preview_key={key}"


def test_chat_inpainting_shows_real_selection_and_recovers_lost_acknowledgement(
    studio, monkeypatch
):
    client, sessions, ids = studio
    root, posts, args = setup(studio, monkeypatch)
    author, key = propose(studio, monkeypatch, args)
    url = preview_url(root, author, key)
    for review_id in (None, uuid.uuid4()):
        with pytest.raises(Conflict):
            approve(author, review_id)
    view = client.get(url)
    assert view.is_success, view.text
    assert "no-store" in view.headers["cache-control"]
    token = uuid.UUID(view.json()["review_id"])
    preview = Image.open(io.BytesIO(base64.b64decode(view.json()["image"])))
    assert preview.size == (640, 360)
    high_contrast = Image.open(io.BytesIO(base64.b64decode(view.json()["selection"])))
    assert high_contrast.getpixel((352, 144)) == 255 and high_contrast.getpixel((20, 20)) == 0
    assert uuid.UUID(client.get(url).json()["review_id"]) == token
    assert account(studio) == (1000, 0) and not posts
    with pytest.raises(QuotaExceeded):
        approve(author, token, budget=1)
    approve(author, token)
    assert client.get(url).status_code == 404
    original = jobs.dispatch

    def lose_response(db, job):
        original(db, job)
        raise TimeoutError("Lost the reply after the provider accepted the job.")

    monkeypatch.setattr(jobs, "dispatch", lose_response)
    execute_children(author, 2)
    with sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        (child,) = [t for t in service.tasks(db, run) if t.parent_id]
        assert child.status == "succeeded", (child.status, child.error)
        job = db.scalars(
            select(GenerationJob).where(
                GenerationJob.input_snapshot["operation"].astext == "inpaint"
            )
        ).one()
        snapshot = job.input_snapshot
        assert len(snapshot["routing"]["candidates"]) == 1
        assert len(posts) == 1 and b'name="mask"' in posts[0]
        assert snapshot["edit_source_id"] == args["reference"]["generation_id"]
        assert snapshot["references"][0]["blob_hash"] == args["expected_blob_hash"]
        assert db.get(EngineeringDelivery, job.id).dispatch_run_id == run.id
        assert db.get(Shot, uuid.UUID(ids["shot"])).selected_generation_id is None
        assert db.scalar(select(func.count()).select_from(Generation)) == 2
        mask = cas.read_bytes(db.get(Blob, snapshot["mask"]["blob_hash"]))
        assert mask in posts[0]
        with Image.open(io.BytesIO(mask)) as image:
            assert image.getpixel((320, 144))[3] == 255  # erased
            assert image.getpixel((352, 144))[3] == 0  # selected
            assert image.getpixel((20, 20))[3] == 255  # untouched
        tampered = copy.deepcopy(snapshot)
        tampered["mask"]["blob_hash"] = args["expected_blob_hash"]
        with pytest.raises(Conflict):
            inpaint_plan.validate_job(child, job, tampered)
        with pytest.raises((Conflict, Forbidden)):
            job_authorization.validate_job(db, job, snapshot=tampered)
    assert account(studio) == (875, 0)


def test_source_drift_and_expired_preview_cannot_be_approved(studio, monkeypatch):
    client, sessions, ids = studio
    root, posts, args = setup(studio, monkeypatch)
    author, key = propose(studio, monkeypatch, args)
    url = preview_url(root, author, key)
    assert client.get(preview_url(root, author, "a" * 64)).status_code == 404
    token = uuid.UUID(client.get(url).json()["review_id"])
    with sessions.begin() as db:
        source = db.get(Generation, uuid.UUID(args["reference"]["generation_id"]))
        source.project_id = ids["other"]
    assert client.get(url).status_code == 404
    with pytest.raises(NotFound):
        approve(author, token)
    assert not posts and account(studio) == (1000, 0)


def test_missing_support_and_ambiguous_inputs_fail_before_charging(studio, monkeypatch):
    _, sessions, ids = studio
    _, posts, args = setup(studio, monkeypatch)
    with sessions() as db:
        ctx = context(db, ids)
        for overrides, error in (
            ({"provider": "mock"}, CapabilityUnsupported),
            ({"expected_blob_hash": "a" * 64}, Conflict),
            (
                {"strokes": [{"radius": 0.1, "points": [[0.5, 0.5]], "erase": True}]},
                CapabilityUnsupported,
            ),
        ):
            with pytest.raises(error):
                inpaint_plan.propose(
                    db, ctx, ToolContext(), inpaint_plan.MaskPlan(**{**args, **overrides})
                )
    assert not posts and account(studio) == (1000, 0)


def test_route_revision_change_rejects_an_old_review(studio, monkeypatch):
    from app.models.generation import CreativeModel

    client, sessions, _ = studio
    root, posts, data = setup(studio, monkeypatch)
    author, key = propose(studio, monkeypatch, data)
    token = uuid.UUID(client.get(preview_url(root, author, key)).json()["review_id"])
    with sessions.begin() as db:
        db.scalars(select(CreativeModel)).one().revision += 1
    with pytest.raises(Conflict):
        approve(author, token)
    assert not posts and account(studio) == (1000, 0)


def test_private_attachment_becomes_separate_candidate_only_for_its_owner(studio, monkeypatch):
    from tests.test_attachment_model_context import seed

    client, sessions, ids = studio
    root, posts, data = setup(studio, monkeypatch)
    with sessions.begin() as db:
        uploaded = seed(db, ids, media_engine.mock_image(), width=640, height=360)
        data["reference"] = {"attachment_id": str(uploaded["id"])}
    author, key = propose(studio, monkeypatch, data)
    with sessions() as db:
        ctx = context(db, ids)
        from types import SimpleNamespace

        ctx.user = SimpleNamespace(id=uuid.uuid4())
        with pytest.raises(NotFound):
            inpaint_plan.preview(db, ctx, author.run_id, key)
    token = uuid.UUID(client.get(preview_url(root, author, key)).json()["review_id"])
    approve(author, token)
    execute_children(author, 2)
    with sessions() as db:
        job = db.scalars(
            select(GenerationJob).where(
                GenerationJob.input_snapshot["operation"].astext == "inpaint"
            )
        ).one()
        assert job.status == "succeeded" and len(posts) == 1
        assert job.target_type == "creation" and not job.input_snapshot["edit_source_id"]
        assert job.input_snapshot["reference_sources"][0]["attachment_id"] == str(uploaded["id"])
        assert not db.scalar(select(Generation).where(Generation.job_id == job.id)).is_selected
    assert account(studio) == (875, 0)


def test_paused_masked_edit_is_not_published_and_damaged_file_never_sent(studio, monkeypatch):
    from datetime import UTC, datetime

    from app.core.config import settings
    from app.modules.engineering import delivery

    client, sessions, ids = studio
    root, posts, args = setup(studio, monkeypatch)
    author, key = propose(studio, monkeypatch, args)
    approve(author, uuid.UUID(client.get(preview_url(root, author, key)).json()["review_id"]))
    monkeypatch.setattr(settings, "celery_eager", False)
    execute_children(author, 1)
    with sessions() as db:
        job = db.scalars(
            select(GenerationJob).where(
                GenerationJob.input_snapshot["operation"].astext == "inpaint"
            )
        ).one()
        jid = job.id
        assert job.status == "pending" and not posts
        command(db, ids, author.run_id, "pause")
        db.commit()
        assert not delivery._ready_batch(db, datetime.now(UTC), 10)
        command(db, ids, author.run_id, "resume")
        db.commit()
        (pair,) = delivery._ready_batch(db, datetime.now(UTC), 10)
        assert pair[0].dispatch_run_id == author.run_id and pair[1].id == jid
        original = cas.read_bytes
        mask_hash = job.input_snapshot["mask"]["blob_hash"]
        db.commit()

        def corrupted(blob):
            return b"unapproved selection" if blob.hash == mask_hash else original(blob)

        monkeypatch.setattr(cas, "read_bytes", corrupted)
        jobs.execute(db, jid)
        db.expire_all()
        assert db.get(GenerationJob, jid).status == "failed"
    assert not posts and account(studio) == (1000, 0)


def test_many_duplicate_roles_share_one_blob_query_and_one_read_per_file(studio, monkeypatch):
    from sqlalchemy import event

    from app.adapters.contracts import ReferenceImage
    from app.modules.generation.service import _materialize_references
    from tests.test_attachment_model_context import picture

    _, sessions, _ = studio
    with sessions.begin() as db:
        hashes = [cas.put_bytes(db, picture((i, 25, 140)), "image/png").hash for i in range(12)]
    reads = []
    original = cas.read_bytes

    def record(blob):
        reads.append(blob.hash)
        return original(blob)

    monkeypatch.setattr(cas, "read_bytes", record)
    refs = [
        ReferenceImage(blob_hash=key, role=role)
        for role in ("reference", "mask") for key in hashes
    ]
    with sessions() as db:
        statements = []

        @event.listens_for(db.connection(), "before_cursor_execute")
        def count(_conn, _cursor, statement, *_):
            if statement.lstrip().upper().startswith("SELECT"):
                statements.append(statement)

        out = _materialize_references(db, refs)
        assert len(statements) == 1, statements
        assert reads == hashes
        assert [(r.blob_hash, r.role) for r in out] == [(r.blob_hash, r.role) for r in refs]
        assert all(m.data_url == o.data_url for m, o in zip(out[12:], out[:12], strict=True))
