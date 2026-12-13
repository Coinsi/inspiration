"""No cloud calls. The official SDK talks to a loopback E2B protocol fixture."""

# ruff: noqa: F811
import io
import json
import uuid
from datetime import timedelta

import pytest
from PIL import Image
from sqlalchemy import func, select

from app.adapters import e2b_runner as runner
from app.core.config import settings
from app.core.errors import CapabilityUnsupported, Conflict, Forbidden, QuotaExceeded
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionRun, ProductionTask, SandboxExecution
from app.modules.harness import kernel, runtime, sandbox_tools, service
from app.modules.tools import capabilities
from tests.e2b_simulator import IMAGE, TEXT, server
from tests.test_harness_context import context, seed
from tests.test_harness_conversation import conversation, start
from tests.test_harness_runtime import command
from tests.test_media_workflow import studio  # noqa: F401


def test_offline_official_sdk_wire_contract(monkeypatch):
    approval = uuid.uuid4()
    with server(monkeypatch) as (requests, files):
        box = runner.create(approval)
        try:
            output = runner.run_code(
                box, TEXT, [], "text", still_authorized=lambda _: True, timeout=60
            )
            assert output.data == b"5050"
        finally:
            assert runner.kill(box)
        assert files["agent.py"] == TEXT.encode()
        assert [(method, path) for method, path, *_ in requests] == [
            ("POST", "/v2/sandboxes"),
            ("POST", "/files"),
            ("POST", "/process.Process/Start"),
            ("GET", "/files"),
            ("DELETE", "/sandboxes/test-only"),
        ]
        _, _, headers, body = requests[0]
        meta = json.loads(body)
        assert headers["idempotency-key"] == str(approval)
        assert meta["timeout"] == settings.e2b_sandbox_timeout_seconds
        assert meta["autoPause"] is False and meta["autoResume"]["enabled"] is False
        assert meta["allow_internet_access"] is False
        assert meta["network"] == {"allowPublicTraffic": False}
        assert meta["envVars"] == {}
        assert all(b"loopback-test-only" not in raw for _, _, _, raw in requests)
        assert all("x-api-key" not in headers for _, _, headers, _ in requests[1:-1])


def setup(studio, monkeypatch, *, image=False):
    _, sessions, ids = studio
    with sessions() as db:
        chat = conversation(db, ids)
        message, run, _ = start(
            db,
            ids,
            chat,
            content="用沙箱生成一个备选版本",
            agent_options={"allow_sandbox": True},
        )
        args = {
            "summary": "生成备选图" if image else "计算总和",
            "code": IMAGE if image else TEXT,
            "output": "image" if image else "text",
        }
        if image:
            raw = io.BytesIO()
            Image.new("RGB", (100, 70), "navy").save(raw, "PNG")
            ref = seed(db, ids, raw.getvalue(), "image", "image/png", width=100, height=70)
            args["inputs"] = [{**ref, "expected_blob_hash": runner.digest(raw.getvalue())}]
            run.context = {**run.context, "references": args["inputs"]}
        db.commit()

        def decide(config, packet, media):
            if not packet["steps"]:
                return {
                    "kind": "tool",
                    "tool": "capabilities.discover",
                    "arguments": {"names": ["sandbox.run"]},
                }
            if len(packet["steps"]) == 1:
                return {"kind": "tool", "tool": "sandbox.run", "arguments": args}
            return {"kind": "finish", "message": "处理完成"}

        monkeypatch.setitem(kernel._KERNELS, "mock", decide)
        rid = run.id
        for _ in range(2):
            step(sessions, rid)
        db.expire_all()
        (task,) = service.tasks(db, run)
        assert task.status == "waiting_review", (task.error, task.state.get("steps", [])[-1:])
        (review,) = message.context["production"]["reviews"]
        assert review["arguments"]["code"] == args["code"]
        assert review["sandbox"]["internet_access"] is False
        assert not db.scalar(select(SandboxExecution))
        return (
            sessions,
            ids,
            rid,
            {
                "task_ids": [task.id],
                "review_id": uuid.UUID(review["review_id"]),
                "request_key": uuid.uuid4(),
                "expected_revision": run.revision,
            },
        )


def step(sessions, rid):
    with sessions() as db:
        ticket = service.claim(db, rid)
        db.commit()
        assert ticket, (db.get(ProductionRun, rid).status, db.get(ProductionRun, rid).error)
    runtime.execute(ticket, sessions)
    return ticket


@pytest.mark.parametrize("image", [False, True])
def test_review_once_and_immutable_chat_result(studio, monkeypatch, image):
    with server(monkeypatch) as (requests, files):
        sessions, ids, rid, review = setup(studio, monkeypatch, image=image)
        with sessions() as db:
            assert not service.claim(db, rid)
            command(db, ids, rid, "approve_tool", **review)
            db.commit()
            command(db, ids, rid, "approve_tool", **review)
            db.commit()
            assert not requests
            assert db.scalar(select(func.count()).select_from(SandboxExecution)) == 1
        ticket = step(sessions, rid)
        runtime.execute(ticket, sessions)
        with sessions() as db:
            row = db.get(SandboxExecution, review["review_id"])
            task = db.get(ProductionTask, row.task_id)
            assert row.state == "succeeded", task.error
            assert row.cleaned_at and row.expires_at
            assert sum(path == "/v2/sandboxes" for _, path, *_ in requests) == 1
            assert sum(path == "/process.Process/Start" for _, path, *_ in requests) == 1
            assert requests[-1][0] == "DELETE"
            if image:
                assert files["input_1.png"].startswith(b"\x89PNG")
                assert task.status == "waiting_job"
                assert db.scalar(select(func.count()).select_from(Generation)) == 1
                job = db.scalar(select(GenerationJob))
                assert str(job.id) == row.result["job_id"] and job.actual_cost == 0
                assert "code" not in job.input_snapshot
                step(sessions, rid)
                db.expire_all()
                assert task.state["job_receipt"]["data"]["technical_validated"] is True
            else:
                assert row.result["text"] == "5050"
                assert not db.scalar(select(GenerationJob))
        step(sessions, rid)
        with sessions() as db:
            assert db.get(ProductionRun, rid).status == "succeeded"


def test_disabled_denied_changed_and_unpinned_are_safe(studio, monkeypatch):
    monkeypatch.setattr(settings, "e2b_enabled", False)
    with pytest.raises(CapabilityUnsupported):
        runner.create(uuid.uuid4())
    with server(monkeypatch) as (requests, files):
        sessions, ids, rid, review = setup(studio, monkeypatch)
        with sessions() as db:
            run = db.get(ProductionRun, rid)
            task = db.get(ProductionTask, review["task_ids"][0])
            context_ = runtime.tool_context(
                run, {"task_id": str(task.id), "lease_token": "dummy", "attempt_id": "dummy"}, task
            )
            context_.input_context["allow_sandbox"] = False
            assert not capabilities.get_capability("sandbox.run", context=context_).available
            ref = seed(db, ids, b"synthetic", "image", "image/png")
            program = sandbox_tools.Program(
                summary="禁止隐式外发",
                code=IMAGE,
                output="image",
                inputs=[{**ref, "expected_blob_hash": runner.digest(b"synthetic")}],
            )
            with pytest.raises(Forbidden):
                sandbox_tools.proposal(db, context(db, ids), run, task, program)
            db.rollback()
            with monkeypatch.context() as changed:
                changed.setattr(settings, "e2b_template", "different")
                with pytest.raises(Conflict):
                    command(db, ids, rid, "approve_tool", **review)
            db.rollback()
            command(db, ids, rid, "reject_tool", **review)
            db.commit()
            assert not db.scalar(select(SandboxExecution))
        assert not requests and not files


def test_fixed_text_cannot_substitute_for_an_artifact(studio, monkeypatch):
    with server(monkeypatch) as (requests, _):
        sessions, ids, rid, review = setup(studio, monkeypatch)
        with sessions() as db:
            task = db.get(ProductionTask, review["task_ids"][0])
            task.kind = "tool"
            task.specification = {**task.specification, "expected_output": "artifact"}
            with pytest.raises(CapabilityUnsupported):
                command(db, ids, rid, "approve_tool", **review)
        assert not requests


def test_expired_external_sandbox_lease_does_not_reissue(studio, monkeypatch):
    with server(monkeypatch) as (requests, _):
        sessions, ids, rid, review = setup(studio, monkeypatch)
        with sessions() as db:
            command(db, ids, rid, "approve_tool", **review)
            db.commit()
            ticket = service.claim(db, rid)
            db.commit()
            assert runtime.prepare(db, ticket)["sandbox_execution_id"]
            row = db.get(SandboxExecution, review["review_id"])
            row.state = "running"
            task = db.get(ProductionTask, row.task_id)
            task.lease_expires_at = service.now() - timedelta(seconds=1)
            db.commit()
            assert not service.claim(db, rid)
            db.commit()
            assert not service.claim(db, rid)
            db.commit()
            assert task.status == "uncertain"
            assert task.error["code"] == "SANDBOX_INTERRUPTED"
            assert row.state == "interrupted"
        assert not requests


@pytest.mark.parametrize("cleanup_ok", [True, False])
def test_timeout_and_cleanup_failure_do_not_leak_or_run_twice(studio, monkeypatch, cleanup_ok):
    with server(monkeypatch) as (requests, _):
        sessions, ids, rid, review = setup(studio, monkeypatch)
        with sessions() as db:
            command(db, ids, rid, "approve_tool", **review)
            db.commit()
        if not cleanup_ok:
            monkeypatch.setattr(runner, "kill", lambda box: False)
        monkeypatch.setattr(
            runner, "run_code", lambda *a, **kw: (_ for _ in ()).throw(TimeoutError("sensitive"))
        )
        step(sessions, rid)
        with sessions() as db:
            row = db.get(SandboxExecution, review["review_id"])
            task = db.get(ProductionTask, row.task_id)
            assert task.status == "failed" and "sensitive" not in str(task.error)
            assert not task.error["retryable"]
            assert (row.cleaned_at is not None) == cleanup_ok
            assert row.expires_at is not None
            assert not service.claim(db, rid)
        assert [method for method, *_ in requests] == (
            ["POST", "DELETE"] if cleanup_ok else ["POST"]
        )


def test_quota_and_cancellation_before_creation(studio, monkeypatch):
    with server(monkeypatch) as (requests, _):
        sessions, ids, rid, review = setup(studio, monkeypatch)
        with sessions() as db:
            with monkeypatch.context() as limited:
                limited.setattr(sandbox_tools, "daily_usage", lambda *args: 10)
                with pytest.raises(QuotaExceeded):
                    command(db, ids, rid, "approve_tool", **review)
            db.rollback()
            command(db, ids, rid, "approve_tool", **review)
            db.commit()
            command(db, ids, rid, "cancel")
            db.commit()
            assert db.get(SandboxExecution, review["review_id"]).state == "canceled"
            assert not service.claim(db, rid)
        assert not requests


def test_rejects_wrong_output_type_oversize_and_appended_content():
    raw = io.BytesIO()
    Image.new("RGB", (16, 8), "navy").save(raw, format="PNG")
    for data, kind in ((b"x", "image"), (b"x" * (runner.MAX_TEXT + 1), "text"), (b"\0", "text")):
        with pytest.raises(CapabilityUnsupported):
            runner.validate(data, kind)
    assert b"extra-data" not in runner.validate(raw.getvalue() + b"extra-data", "image").data


@pytest.mark.parametrize("change", ["source", "role", "during_upload"])
def test_revocation_at_external_boundaries_stops_subsequent_transfers(studio, monkeypatch, change):
    from app.models.enums import Role
    from app.models.identity import Membership
    from app.models.library import LibraryMedia
    from app.modules.harness import sandbox_execution

    with server(monkeypatch) as (requests, files):
        sessions, ids, rid, review = setup(studio, monkeypatch, image=True)
        with sessions() as db:
            command(db, ids, rid, "approve_tool", **review)
            db.commit()
        create = runner.create
        alive = sandbox_execution._alive

        def revoke():
            with sessions() as db:
                run = db.get(ProductionRun, rid)
                if change == "source":
                    db.scalars(select(LibraryMedia).where(
                        LibraryMedia.project_id == run.project_id
                    )).one().deleted_at = service.now()
                else:
                    # Writers may run an agent but cannot produce image candidates.
                    db.scalars(select(Membership).where(
                        Membership.project_id == run.project_id,
                        Membership.user_id == run.created_by,
                    )).one().role = Role.writer
                db.commit()

        def slow_create(approval):
            box = create(approval)
            if change != "during_upload":
                revoke()
            return box

        def authorize(*args, **kwargs):
            if change == "during_upload" and files:
                revoke()
            return alive(*args, **kwargs)

        monkeypatch.setattr(runner, "create", slow_create)
        monkeypatch.setattr(sandbox_execution, "_alive", authorize)
        ticket = step(sessions, rid)
        runtime.execute(ticket, sessions)
        with sessions() as db:
            row = db.get(SandboxExecution, review["review_id"])
            assert row.state == "failed" and row.cleaned_at
            assert row.sandbox_id == "test-only"
            assert db.scalar(select(func.count()).select_from(GenerationJob)) == 0
        assert list(files) == (["input_1.png"] if change == "during_upload" else [])
        assert [req[1] for req in requests] == [
            "/v2/sandboxes", *(["/files"] if files else []), "/sandboxes/test-only",
        ]


@pytest.mark.parametrize("state", ["approved", "creating", "running", "canceled"])
def test_late_input_error_cannot_consume_a_reclaimed_grant(studio, monkeypatch, state):
    from types import SimpleNamespace

    from app.modules.harness import sandbox_execution

    with server(monkeypatch) as (requests, _):
        sessions, ids, rid, review = setup(studio, monkeypatch, image=True)
        ident = review["review_id"]
        with sessions.begin() as db:
            command(db, ids, rid, "approve_tool", **review)
        with sessions.begin() as db:
            old = service.claim(db, rid)
            assert runtime.prepare(db, old)["sandbox_execution_id"] == str(ident)
        # The original owner is reading inputs outside the lock. A new worker
        # can safely recover the unconsumed approval while that read is stuck.
        with sessions.begin() as db:
            if state == "canceled":
                command(db, ids, rid, "cancel")
            else:
                task = db.get(ProductionTask, review["task_ids"][0])
                task.lease_expires_at = service.now() - timedelta(seconds=1)
        if state != "canceled":
            with sessions.begin() as db:
                assert not service.claim(db, rid)  # First local poll marks the lease uncertain.
            with sessions.begin() as db:
                new = service.claim(db, rid)
                assert new and new["lease_token"] != old["lease_token"]
                assert runtime.prepare(db, new)["sandbox_execution_id"] == str(ident)
            if state != "approved":
                program, snapshot, _ = sandbox_execution._prepare(sessions, new, ident)
                if state == "running":
                    sandbox_execution._connected(
                        sessions, new, ident, SimpleNamespace(sandbox_id="other"), program, snapshot
                    )
        sandbox_execution._failed(sessions, old, ident, TimeoutError(), False)
        with sessions() as db:
            row = db.get(SandboxExecution, ident)
            assert row.state == state
            assert row.sandbox_id == ("other" if state == "running" else None)
            if state != "canceled":
                assert service.lock_active_attempt(db, new)
        assert not requests


def test_cleanup_after_cancellation_is_recorded_only_for_original_box(studio, monkeypatch):
    from app.modules.harness import sandbox_execution

    with server(monkeypatch) as (requests, _):
        sessions, ids, rid, review = setup(studio, monkeypatch)
        ident = review["review_id"]
        with sessions.begin() as db:
            command(db, ids, rid, "approve_tool", **review)
        with sessions.begin() as db:
            ticket = service.claim(db, rid)
            assert runtime.prepare(db, ticket)["sandbox_execution_id"] == str(ident)
        program, snapshot, _ = sandbox_execution._prepare(sessions, ticket, ident)
        box = runner.create(ident)
        try:
            sandbox_execution._connected(sessions, ticket, ident, box, program, snapshot)
            with sessions.begin() as db:
                command(db, ids, rid, "cancel")
                assert db.get(SandboxExecution, ident).state == "interrupted"
            sandbox_execution._failed(
                sessions, ticket, ident, TimeoutError(), True, sandbox_id="other"
            )
            with sessions() as db:
                assert db.get(SandboxExecution, ident).cleaned_at is None
        finally:
            assert runner.kill(box)
        sandbox_execution._failed(
            sessions, ticket, ident, TimeoutError(), True, sandbox_id=box.sandbox_id
        )
        sandbox_execution._failed(
            sessions, ticket, ident, TimeoutError(), False, sandbox_id=box.sandbox_id
        )
        with sessions() as db:
            row = db.get(SandboxExecution, ident)
            assert row.state == "interrupted" and row.cleaned_at
            assert row.sandbox_id == box.sandbox_id
            assert db.get(ProductionRun, rid).status == "canceled"
            assert not service.claim(db, rid)
        assert [method for method, *_ in requests] == ["POST", "DELETE"]


def test_expiry_during_sandbox_import_rolls_back_candidate(studio, monkeypatch):
    from app.modules.harness import sandbox_execution

    with server(monkeypatch) as (requests, _):
        sessions, ids, rid, review = setup(studio, monkeypatch, image=True)
        with sessions.begin() as db:
            command(db, ids, rid, "approve_tool", **review)
        save = sandbox_execution._image

        def slow_save(db, run, task, *args):
            candidate = save(db, run, task, *args)
            task.lease_expires_at = service.now() - timedelta(seconds=1)
            return candidate

        monkeypatch.setattr(sandbox_execution, "_image", slow_save)
        step(sessions, rid)
        with sessions() as db:
            row = db.get(SandboxExecution, review["review_id"])
            assert row.state != "succeeded" and row.cleaned_at
            assert db.scalar(select(func.count()).select_from(GenerationJob)) == 0
            assert db.scalar(select(func.count()).select_from(Generation)) == 0
            assert not service.claim(db, rid)
        assert [item[1] for item in requests].count("/process.Process/Start") == 1


@pytest.mark.parametrize("boundary", ["upload", "command", "guidance", "readback"])
def test_pause_blocks_further_sandbox_dispatch_but_keeps_completed_work(
    studio, monkeypatch, boundary
):
    from app.modules.harness import sandbox_execution

    with server(monkeypatch) as (requests, files):
        sessions, ids, rid, review = setup(studio, monkeypatch, image=True)
        with sessions.begin() as db:
            command(db, ids, rid, "approve_tool", **review)
        alive = sandbox_execution._alive
        changed = False

        def authorize(*args, **kwargs):
            nonlocal changed
            if not changed and (
                (boundary == "upload" and files)
                or (boundary in {"guidance", "command"} and "agent.py" in files)
                or (boundary == "readback" and any(
                    req[1] == "/process.Process/Start" for req in requests
                ))
            ):
                with sessions.begin() as db:
                    if boundary == "guidance":
                        run = db.get(ProductionRun, rid)
                        run.context = {**run.context, "guidance_pending": str(uuid.uuid4())}
                    else:
                        command(db, ids, rid, "pause")
                changed = True
            return alive(*args, **kwargs)

        monkeypatch.setattr(sandbox_execution, "_alive", authorize)
        step(sessions, rid)
        assert changed
        assert len(files.keys() - {"result.png"}) == (1 if boundary == "upload" else 2)
        sent = boundary == "readback"
        paths = [req[1] for req in requests]
        assert paths.count("/process.Process/Start") == int(sent)
        assert paths.count("/v2/sandboxes") == paths.count("/sandboxes/test-only") == 1
        with sessions() as db:
            row = db.get(SandboxExecution, review["review_id"])
            assert row.state == ("succeeded" if sent else "failed") and row.cleaned_at
            assert db.scalar(select(func.count()).select_from(GenerationJob)) == int(sent)
            if boundary != "guidance":
                assert db.get(ProductionRun, rid).status == "paused"
