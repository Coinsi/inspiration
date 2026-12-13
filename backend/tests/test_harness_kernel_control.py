"""Kernel replacement never changes project state or replays completed production."""

# ruff: noqa: F811
import json
import uuid
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.core.crypto import encrypt
from app.core.errors import CapabilityUnsupported, Conflict, Forbidden
from app.models.harness import ProductionEvent, ProductionRun
from app.models.identity import Membership, User
from app.modules.generation import channels
from app.modules.harness import kernel, runtime, schemas, service
from app.modules.harness.kernel_control import SwitchKernelRequest, switch
from tests.test_harness_context import context
from tests.test_harness_runtime import command, plan, seeded
from tests.test_media_workflow import studio  # noqa: F401


def request(db, rid, engine="mock", **kw):
    return SwitchKernelRequest(
        engine=engine,
        expected_revision=db.get(ProductionRun, rid).revision,
        request_key=kw.pop("request_key", uuid.uuid4()),
        **kw,
    )


def profile(name, key="isolated-secret"):
    return SimpleNamespace(
        id=uuid.uuid4(), provider_name=name, endpoint="http://127.0.0.1:1",
        credentials_encrypted=encrypt(key), config={"model": "fixture-text"},
    )


def switch_then_disconnect(sessions, ids, rid, monkeypatch):
    """A valid replacement at switch time can go offline before the next claim."""
    from app.modules.harness import kernel_modalities

    def outage(*_, **__):
        pytest.fail("a server-owned operation tried to contact the language model")

    monkeypatch.setattr(
        channels, "selected_llm", lambda *a, **kw: profile("changed"),
    )
    with sessions.begin() as db:
        command(db, ids, rid, "pause")
    with sessions.begin() as db:
        data = request(db, rid, "cloud_llm", provider="changed")
        switch(db, context(db, ids), rid, data)
        event = db.scalar(
            select(ProductionEvent).where(ProductionEvent.request_key == data.request_key)
        )
        assert not event.payload["discarded_pending_action_tasks"]
    with sessions.begin() as db:
        command(db, ids, rid, "resume")
    monkeypatch.setattr(kernel_modalities, "resolve_cloud_input", outage)


def test_bound_retry_cannot_be_replaced_by_a_model_action_or_a_boolean():
    from app.modules.harness import checkpoint

    action = {"kind": "tool", "tool": "media.generate", "arguments": {"count": 1}}
    state = checkpoint.bind_retry({}, action)
    assert checkpoint.pending_origin(state) == "credit_retry"
    for changed in (
        {"tool": "media.export_timeline"}, {"arguments": {"count": True}},
        {"arguments": {"count": 2}},
    ):
        with pytest.raises(Conflict):
            checkpoint.pending_origin({**state, "pending_action": {**action, **changed}})
    assert checkpoint.pending_origin({"pending_action": action}) is None
    with pytest.raises(Conflict):
        checkpoint.pending_origin({**state, "pending_model_context": {"engine": "fixture"}})


def test_switch_requires_explicit_pause_and_settled_lease(studio):
    sessions, ids, rid = seeded(studio)
    with sessions() as db:
        with pytest.raises(Conflict):
            switch(db, context(db, ids), rid, request(db, rid))
        ticket = service.claim(db, rid)
        db.commit()
        command(db, ids, rid, "pause")
        db.commit()
        with pytest.raises(Conflict):
            switch(db, context(db, ids), rid, request(db, rid))
        assert db.get(ProductionRun, rid).engine == "fixture"
        service.finish_attempt(db, ticket, status="succeeded", result={"kept": True})
        db.commit()
        changed = switch(db, context(db, ids), rid, request(db, rid))
        assert changed["engine"] == "mock" and changed["status"] == "paused"


def test_switch_keeps_completed_work_and_invalidates_only_unexecuted_agent_decision(studio):
    sessions, ids, rid = seeded(studio, plan(("done", {}), ("next", {"dependencies": ["done"]})))
    with sessions() as db:
        ticket = service.claim(db, rid)
        service.finish_attempt(db, ticket, status="succeeded", result={"material": "retain"})
        run = db.get(ProductionRun, rid)
        run.context = {"kernel_binding": "old", "kernel_profile": {"provider_name": "old"}}
        rows = service.tasks(db, run)
        todo = next(task for task in rows if task.key == "next")
        todo.state = {
            "pending_action": {"kind": "finish", "message": "old decision"},
            "loaded_tools": ["project.overview"],
        }
        db.commit()
        command(db, ids, rid, "pause")
        db.commit()
        before = [(t.id, t.revision, t.status, dict(t.result)) for t in rows]
        data = request(db, rid)
        switched = switch(db, context(db, ids), rid, data)
        db.commit()
        assert [(t.id, t.revision, t.status, t.result) for t in rows] == before
        assert todo.state == {"loaded_tools": ["project.overview"]}
        assert switched["status"] == "paused"
        assert "kernel_binding" not in run.context and "kernel_profile" not in run.context
        event = db.scalar(
            select(ProductionEvent).where(ProductionEvent.request_key == data.request_key)
        )
        assert event.payload["previous"] == {"engine": "fixture", "provider": None}
        assert event.payload["discarded_pending_action_tasks"] == [str(todo.id)]
        assert service.claim(db, rid) is None
        command(db, ids, rid, "resume")
        db.commit()
        assert service.claim(db, rid)["task_id"] == str(todo.id)


def test_switch_key_is_idempotent_after_resume_but_cannot_retarget(studio):
    sessions, ids, rid = seeded(studio)
    with sessions() as db:
        command(db, ids, rid, "pause")
        data = request(db, rid)
        first = switch(db, context(db, ids), rid, data)
        db.commit()
        command(db, ids, rid, "resume")
        db.commit()
        resumed_revision = db.get(ProductionRun, rid).revision
        replay = switch(db, context(db, ids), rid, data)
        assert replay["revision"] == resumed_revision > first["revision"]
        assert replay["status"] != "paused"
        with pytest.raises(Conflict):
            switch(db, context(db, ids), rid, data.model_copy(update={"engine": "cloud_llm"}))


@pytest.mark.parametrize("invalid", ["version", "engine", "adapter_protocol", "provider"])
def test_invalid_kernel_switch_is_atomic_and_never_falls_back(studio, monkeypatch, invalid):
    sessions, ids, rid = seeded(studio)
    with sessions() as db:
        command(db, ids, rid, "pause")
        db.commit()
        previous = db.get(ProductionRun, rid).revision
        args = {}
        engine = "mock"
        if invalid == "version":
            args["protocol_version"] = 2
        elif invalid == "engine":
            engine = "not_installed"
        elif invalid == "adapter_protocol":

            def bad(*_):
                return {}

            bad.protocol_version = 2
            monkeypatch.setitem(kernel._KERNELS, "incompatible", bad)
            engine = "incompatible"
        else:
            args["provider"] = "unused-profile"
        data = request(db, rid, engine, **args)
        with pytest.raises(CapabilityUnsupported):
            switch(db, context(db, ids), rid, data)
        run = db.get(ProductionRun, rid)
        assert run.engine == "fixture" and run.revision == previous
        assert not db.scalar(
            select(ProductionEvent).where(ProductionEvent.request_key == data.request_key)
        )


def test_cloud_model_configuration_is_validated_without_disclosing_credentials(studio, monkeypatch):

    sessions, ids, rid = seeded(studio)
    secret = "isolated-provider-key-must-not-be-stored"
    checked = []

    selected = profile("chosen-model", secret)

    def configured(db, project, provider, user_id, *, for_request):
        checked.append((project, for_request, provider, user_id))
        return selected

    monkeypatch.setattr(channels, "selected_llm", configured)
    with sessions() as db:
        command(db, ids, rid, "pause")
        db.commit()
        data = request(db, rid, "cloud_llm", provider="chosen-model")
        result = switch(db, context(db, ids), rid, data)
        db.commit()
        assert result["engine"] == "cloud_llm" and result["model_provider"] == "chosen-model"
        assert checked == [(uuid.UUID(ids["project"]), True, "chosen-model", ids["user"])]
        config = db.get(ProductionRun, rid).context
        assert config["kernel_profile"]["profile_id"] == str(selected.id)
        assert secret not in json.dumps(config, default=str)
        events = [event.payload for event in db.scalars(select(ProductionEvent))]
        assert secret not in json.dumps([result, events], default=str)
        monkeypatch.setattr(channels, "llm_config", lambda *_a, **_kw: profile("bad", ""))
        with pytest.raises(CapabilityUnsupported):
            switch(db, context(db, ids), rid, request(db, rid, "cloud_llm"))
        assert db.get(ProductionRun, rid).model_provider == "chosen-model"


def test_revoked_actor_and_other_project_admin_cannot_switch(studio):
    sessions, ids, rid = seeded(studio)
    with sessions() as db:
        command(db, ids, rid, "pause")
        db.commit()
        actor = context(db, ids)
        other = User(
            username="other_controller",
            email="other@example.test",
            password_hash="unused",
            display_name="Other",
        )
        db.add(other)
        db.flush()
        db.add(Membership(project_id=uuid.UUID(ids["project"]), user_id=other.id, role="admin"))
        db.commit()
        other_ctx = context(db, {**ids, "user": other.id})
        with pytest.raises(Forbidden):
            switch(db, other_ctx, rid, request(db, rid))
        db.delete(actor.membership)
        db.commit()
        with pytest.raises(Forbidden):
            switch(db, actor, rid, request(db, rid))


@pytest.mark.parametrize("change", ["credentials", "removed", "unauthorized", "capabilities"])
def test_model_drift_parks_before_tool_and_can_be_reconfirmed_in_place(
    studio, monkeypatch, change
):
    from app.adapters.model_sdk import _chat_failure
    from app.models.generation import GenerationJob
    from tests.test_harness_credit_retry import claim

    sessions, ids, rid = seeded(studio)
    primary, other = profile("primary"), profile("replacement")
    available = {"primary": primary, "replacement": other}
    calls = []

    def configured(db, project, name, **kw):
        if name not in available:
            raise CapabilityUnsupported("route removed")
        return available[name]

    def infer(engine, config, *_args, **_kwargs):
        calls.append(config["model"])
        if change == "unauthorized" and len(calls) == 1:
            failure = RuntimeError("private")
            failure.status_code = 401
            raise _chat_failure(failure, receiving=False)
        return schemas.FinishAction(kind="finish", message="done"), None

    other.config = {"model": "next"}
    monkeypatch.setattr(channels, "selected_llm", configured)
    monkeypatch.setattr(kernel, "decide_with_usage", infer)
    with sessions.begin() as db:
        command(db, ids, rid, "pause")
        selected = request(db, rid, "cloud_llm", provider="primary")
        switch(db, context(db, ids), rid, selected)
        command(db, ids, rid, "resume")
    if change == "credentials":
        primary.credentials_encrypted = encrypt("changed-key")
    elif change == "removed":
        del available["primary"]
    elif change == "capabilities":
        primary.config["input_capabilities"] = {"modalities": ["text", "image"], "max_images": 2}
    runtime.execute(claim(sessions, rid), sessions)
    assert calls == (["fixture-text"] if change == "unauthorized" else [])
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        task, = service.tasks(db, run)
        assert run.status == "paused" and run.error["code"] == "MODEL_CONFIGURATION_REQUIRED"
        assert task.status == "queued" and task.attempts == 1 and not task.lease_token
        assert not db.scalar(select(GenerationJob))
        assert not service.claim(db, rid)
        with pytest.raises(Conflict):
            command(db, ids, rid, "resume")
        # A duplicate confirmation of the old route cannot clear this new stop.
        switch(db, context(db, ids), rid, selected)
        assert run.error["code"] == "MODEL_CONFIGURATION_REQUIRED"
        with pytest.raises(CapabilityUnsupported):
            switch(db, context(db, ids), rid, request(db, rid, "cloud_llm", provider="absent"))
        assert run.status == "paused" and run.model_provider == "primary"
        update = request(db, rid, "cloud_llm", provider="replacement")
        result = switch(db, context(db, ids), rid, update, view="inspector")
        assert result["status"] == "paused" and not result["error"]
        assert result["tasks"][0]["status"] == "queued" and not result["tasks"][0]["error"]
        assert not service.claim(db, rid)
        assert run.context["kernel_profile"]["profile_id"] == str(other.id)
        command(db, ids, rid, "resume")
    runtime.execute(claim(sessions, rid), sessions)
    assert calls[-1] == "next" and calls.count("next") == 1
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        task, = service.tasks(db, run)
        assert run.status == "succeeded" and task.attempts == 2
        assert not db.scalar(select(GenerationJob))
        assert "changed-key" not in json.dumps(run.context, default=str)


@pytest.mark.parametrize("default", [True, False])
def test_switch_pins_weighted_selection_and_rechecks_only_that_route(studio, monkeypatch, default):
    from sqlalchemy import event

    from app.models.generation import CreativeModel
    from app.modules.generation import model_catalog
    from tests.test_harness_credit_retry import claim

    sessions, ids, rid = seeded(studio)
    with sessions.begin() as db:
        ctx = context(db, ids)
        ch = channels.save_channel(
            db, ctx, channels.ChannelIn(
                name="test", endpoint="https://fixture.invalid/v1", token="isolated-placeholder"
            ),
        )
        first, second = [
            channels.save_model(
                db, ctx, ch.id, channels.ModelIn(
                    name=key, model=key, protocol="cloud_llm", modality="text"
                )
            )
            for key in ("primary", "secondary")
        ]
        logical = CreativeModel(
            project_id=ctx.project.id, name="weighted", modality="text",
            definition={
                "is_default": default,
                "routes": [
                    {"profile_id": str(row.id), "enabled": True, "priority": 1, "weight": 1}
                    for row in (first, second)
                ]
            },
        )
        db.add(logical)
        db.flush()
        lid = logical.id
        chosen = str(second.id)
        selector = None if default else model_catalog.PREFIX + str(lid)
        monkeypatch.setattr(
            model_catalog, "ordered",
            lambda candidates: sorted(candidates, key=lambda c: c["profile_id"] != chosen),
        )
        command(db, ids, rid, "pause")
        selected = request(db, rid, "cloud_llm", provider=selector)
        switch(db, ctx, rid, selected)
        profile = db.get(ProductionRun, rid).context["kernel_profile"]
        assert profile["profile_id"] == chosen
        assert profile["selector"] == selector
        command(db, ids, rid, "resume")

    monkeypatch.setattr(
        model_catalog, "ordered", lambda *_: pytest.fail("an approved route must not be redrawn")
    )
    ticket = claim(sessions, rid)
    with sessions() as db:
        reads = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: reads.append(a[2]))
        assert runtime.prepare(db, ticket)["config"]["model"] == "secondary"
        for table in ("creative_model", "provider_config", "model_channel"):
            assert sum(table in q for q in reads if q.startswith("SELECT")) == 1
        db.rollback()

    with sessions.begin() as db:
        original = db.get(CreativeModel, lid)
        original.definition = {
            **original.definition, "routes": original.definition["routes"][:1],
        }
    with sessions.begin() as db:
        # The physical profile and channel are still live. Removing only
        # the binding from the catalog must still stop the queued decision.
        assert runtime.prepare(db, ticket) is None
        run = db.get(ProductionRun, rid)
        assert run.status == "paused" and run.error["code"] == "MODEL_CONFIGURATION_REQUIRED"
        assert run.context["kernel_profile"]["profile_id"] == chosen
        assert not service.claim(db, rid)


def test_model_confirmation_waits_for_resume_before_running_pending_guidance(studio, monkeypatch):
    from app.modules.harness import guidance, scheduler
    from tests.test_harness_credit_retry import claim

    sessions, ids, rid = seeded(studio)
    selection = profile("primary")
    monkeypatch.setattr(channels, "selected_llm", lambda *_a, **_kw: selection)
    with sessions.begin() as db:
        command(db, ids, rid, "pause")
        selected = request(db, rid, "cloud_llm", provider="primary")
        switch(db, context(db, ids), rid, selected)
        command(db, ids, rid, "resume")
    selection.credentials_encrypted = encrypt("changed")
    runtime.execute(claim(sessions, rid), sessions)

    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        assert run.status == "paused"
        guidance.receive(db, context(db, ids), rid, uuid.uuid4(), "先把开场的雨声调低")
        assert guidance.pending(run)
        assert rid not in scheduler.candidates(db)
        assert service.claim(db, rid) is None
        switch(db, context(db, ids), rid, request(db, rid, "cloud_llm", provider="primary"))
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        assert run.status == "paused" and not run.error
        assert rid not in scheduler.candidates(db)
        assert service.claim(db, rid) is None
        command(db, ids, rid, "resume")
        ticket = service.claim(db, rid)
        assert ticket
        assert ticket["task_id"] == run.context["guidance_inbox"][-1]["impact_task_id"]


def _use_text_routes(sessions, ids, rid, monkeypatch):
    primary, alias, other = profile("primary"), profile("same-server"), profile("other")
    # Same HTTP service with an alternate path, key or model is still
    # subject to the first Retry-After, even through a different selector.
    alias.endpoint += "/other"
    alias.config = {"model": "alias"}
    other.endpoint = "http://127.0.0.1:2"
    other.config = {"model": "other"}
    available = {"primary": primary, "same-server": alias, "other": other}
    requests = []

    def infer(engine, config, *_args, **_kwargs):
        from tests.test_harness_model_retry import unavailable

        requests.append(config["model"])
        if config["model"] != "other":
            raise unavailable(7200)
        return schemas.FinishAction(kind="finish", message="done"), None

    monkeypatch.setattr(channels, "selected_llm", lambda db, pid, name, **kw: available[name])
    monkeypatch.setattr(kernel, "decide_with_usage", infer)
    with sessions.begin() as db:
        command(db, ids, rid, "pause")
        switch(db, context(db, ids), rid, request(db, rid, "cloud_llm", provider="primary"))
        command(db, ids, rid, "resume")
    return requests


def test_model_retry_timer_follows_original_service_during_explicit_switch(studio, monkeypatch):
    from tests.test_harness_credit_retry import claim

    sessions, ids, rid = seeded(studio, max_model_service_retries=6)
    requests = _use_text_routes(sessions, ids, rid, monkeypatch)
    runtime.execute(claim(sessions, rid), sessions)
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        task, = service.tasks(db, run)
        due = task.state["retry_after"]
        note = task.error["model_retry"]
        assert due - service.now().timestamp() > 7100
        command(db, ids, rid, "pause")
        for name in ("same-server", "other", "primary", "other"):
            selection = request(db, rid, "cloud_llm", provider=name)
            result = switch(db, context(db, ids), rid, selection, view="inspector")
            assert result["status"] == "paused" and not service.claim(db, rid)
            assert task.state["model_service_retries"] == 1
            if name == "other":
                assert "retry_after" not in task.state and not result["tasks"][0]["error"]
            else:
                assert task.state["retry_after"] == due
                assert result["tasks"][0]["error"]["model_retry"] == note
                command(db, ids, rid, "resume")
                assert not service.claim(db, rid)
                command(db, ids, rid, "pause")
        command(db, ids, rid, "resume")
    runtime.execute(claim(sessions, rid), sessions)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        task, = service.tasks(db, run)
        assert run.status == "succeeded" and requests == ["fixture-text", "other"]
        assert "model_waits" not in task.state


def test_exhausted_text_service_can_be_replaced_without_starting_a_retry(studio, monkeypatch):
    from tests.test_harness_credit_retry import claim

    sessions, ids, rid = seeded(studio, max_model_service_retries=0)
    requests = _use_text_routes(sessions, ids, rid, monkeypatch)
    runtime.execute(claim(sessions, rid), sessions)
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        task, = service.tasks(db, run)
        assert run.status == "failed" and task.error["model_service"] is True
        for engine in ("mock", "fixture"):
            with pytest.raises(Conflict):
                switch(db, context(db, ids), rid, request(db, rid, engine))
        data = request(db, rid, "cloud_llm", provider="other")
        for _ in range(2):
            latest = switch(db, context(db, ids), rid, data, view="inspector")
            assert latest["status"] == "failed"
            assert latest["revision"] == data.expected_revision + 1
            assert latest["tasks"][0]["error"]["model_service"] is True
            assert not task.state.get("retries")
            assert not service.claim(db, rid)
        command(db, ids, rid, "retry", task_ids=[task.id])
    runtime.execute(claim(sessions, rid), sessions)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        task, = service.tasks(db, run)
        assert run.status == "succeeded" and requests == ["fixture-text", "other"]
        assert task.state["retries"] == 1


@pytest.mark.parametrize("reason", ["media", "spent", "ambiguous"])
def test_other_failed_runs_cannot_use_model_switch_to_bypass_recovery(studio, reason):
    sessions, ids, rid = seeded(studio, max_retries=2)
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        task, = service.tasks(db, run)
        run.engine, run.status, task.status = "cloud_llm", "failed", "failed"
        task.error = {"code": "PROVIDER_ERROR", "retryable": reason != "ambiguous"}
        if reason == "spent":
            task.error = {**task.error, "model_service": True}
            task.state = {"retries": 2}
        with pytest.raises(Conflict):
            switch(db, context(db, ids), rid, request(db, rid, "cloud_llm", provider="other"))
        assert run.status == "failed" and not run.model_provider
