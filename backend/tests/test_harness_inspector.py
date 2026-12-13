"""Real PostgreSQL coverage of the conditional, bounded inspector read."""
# ruff: noqa: F811

import json
import uuid

from sqlalchemy import text

from app.models.harness import ProductionAttempt, ProductionRun
from app.modules.harness import inspector, service
from tests.test_harness_credit_retry import endpoint
from tests.test_harness_media_tools import ctx, setup_run
from tests.test_harness_runtime import seeded
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_production_scaling import queries


def _inspect(url, cursor=None):
    return url + "?view=inspector" + (f"&known={cursor}" if cursor else "")


def test_large_inspector_skips_task_payloads_on_idle_and_refreshes_without_revision(studio):
    client, sessions, ids = studio
    rid, _ = setup_run(sessions, ids, task_count=192)
    url = endpoint(ids, rid)
    secret = "unused-checkpoint-data/" + "x" * 32768
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        run.context = {
            "facts": [secret], "resource_reservations": {
                "observed": {"reserved": {"model_tokens": 8192}, "actual": {"model_tokens": 20}},
                "pending": {"reserved": {"output_storage_bytes": 450}},
            },
        }
        run.plan = {"summary": secret}
        run.result = {"message": secret}
        for i, task in enumerate(service.tasks(db, run)):
            task.status = "waiting_job" if i % 2 else "succeeded"
            task.plan_position = 192 - i
            task.state = {"steps": [secret], "review": {"review": {"tool": "old"}}}
            task.result = {"data": secret}
        db.commit()

    with sessions() as db:
        user = ctx(db, ids)
        with queries(db) as statements:
            first = inspector.read(db, user, rid)
            assert inspector.read(db, user, rid, first["cursor"]) is None
        assert len(statements) == 2
        assert not any("production_attempt" in sql for sql in statements)
        # Verify PostgreSQL actually skips the payload subplan on a cache hit.
        plan = inspector._snapshot(user, rid, first["cursor"]).compile(
            dialect=db.bind.dialect, compile_kwargs={"literal_binds": True},
            schema_translate_map=db.bind.get_execution_options()["schema_translate_map"],
            render_schema_translate=True,
        )
        explain = "\n".join(db.scalars(text("EXPLAIN ANALYZE " + str(plan))))
        assert "never executed" in explain

    full = client.get(url)
    light = client.get(_inspect(url))
    assert light.status_code == full.status_code == 200
    data = light.json()
    assert data["cursor"] == first["cursor"]
    assert data["resources"] == full.json()["resources"]
    assert data["resources"]["model_tokens"]["measured"] == 20
    assert data["resources"]["output_storage_bytes"]["reserved_or_unknown"] == 450
    assert data["plan"] is None and "result" not in data
    assert [r["id"] for r in data["tasks"]] == [r["id"] for r in full.json()["tasks"]]
    assert len(data["tasks"]) == 192
    assert b"unused-checkpoint-data" not in light.content
    assert len(light.content) * 100 < len(full.content)
    cached = client.get(_inspect(url, data["cursor"]))
    assert cached.status_code == 204 and not cached.content
    assert "no-store" in cached.headers["cache-control"]
    print("Inspector response bytes, full / fresh / unchanged:", len(full.content),
          len(light.content), len(cached.content))

    with sessions() as db:
        run = db.get(ProductionRun, rid)
        task = service.tasks(db, run)[0]
        task.status = "waiting_input"
        task.state = {"question": "Continue?", "steps": [secret]}
        db.commit()
    delta = client.get(_inspect(url, data["cursor"])).json()
    assert delta["revision"] == data["revision"]
    assert delta["event_sequence"] == data["event_sequence"]
    assert delta["cursor"] != data["cursor"]
    assert delta["tasks"][0]["state"]["question"] == "Continue?"
    assert "unused-checkpoint-data" not in json.dumps(delta)


def test_review_estimate_and_input_use_current_step_only(studio):
    client, sessions, ids = studio
    rid, _ = setup_run(sessions, ids, task_count=6)
    pending = {"steps": [{"points": 34, "purpose": "mask"}]}
    review = {"tool": "sandbox.run", "result": {"code": "print(1)", "fingerprint": "ok"}}
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        tasks = service.tasks(db, run)
        run.status = "needs_plan_approval"
        run.context = {"pending_plan_task_id": str(tasks[1].id)}
        run.plan = {"summary": "Validate", "tasks": [{"goal": "Current plan"}]}
        for t, quote in zip(tasks, [{"steps": []}, pending], strict=False):
            t.status = "waiting_plan"
            t.state = {"pending_plan_estimate": quote, "compiled": ["hidden"]}
        for t in tasks[2:4]:
            t.status = "waiting_review"
            t.state = {"review_id": str(t.id), "review": {"review": {"tool": "fallback"}}}
        tasks[2].result = {"review": review, "ignore": "internal"}
        tasks[4].status = "waiting_input"
        tasks[4].state = {"guidance_confirmation": {"guidance_id": "gid", "task_ids": []}}
        tasks[5].status = "waiting_candidate"
        tasks[5].state = {"waiting_candidate": {"change_id": "cid", "work_id": "wid"}}
        db.commit()
    url = endpoint(ids, rid)
    light = client.get(_inspect(url)).json()
    full = client.get(url).json()
    assert light["plan_estimate"] == pending == full["plan_estimate"]
    assert light["plan"] == full["plan"]
    steps = light["tasks"]
    assert "state" not in steps[1] and "compiled" not in json.dumps(steps)
    assert steps[2]["result"] == {"review": review}
    assert steps[2]["state"]["review_id"] == steps[2]["id"]
    assert steps[3]["result"]["review"]["tool"] == "fallback"
    assert steps[4]["state"]["guidance_confirmation"]["guidance_id"] == "gid"
    assert steps[5]["state"]["waiting_candidate"]["work_id"] == "wid"


def test_authorize_even_if_cursor_matches_and_isolate_localized_errors(studio):
    client, sessions, ids = studio
    rid, _ = setup_run(sessions, ids)
    url = endpoint(ids, rid)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        run.conversation_id = uuid.uuid4()
        db.commit()
    token = client.get(_inspect(url), headers={"Accept-Language": "zh"}).json()["cursor"]
    other_lang = client.get(_inspect(url, token), headers={"Accept-Language": "en"})
    assert other_lang.status_code == 200 and other_lang.json()["cursor"] != token
    assert client.get(_inspect(url, "invalid")).status_code == 422
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        run.created_by = uuid.uuid4()
        db.commit()
    assert client.get(_inspect(url, token)).status_code == 404
    assert client.get(_inspect(url)).status_code == client.get(url).status_code == 404
    assert client.get(url + "/events").status_code == 404
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        run.created_by, run.project_id = ids["user"], ids["other"]
        db.commit()
    assert client.get(_inspect(url)).status_code == 404


def test_controls_return_versioned_inspector_without_extra_event_on_replay(studio):
    client, _, _ = studio
    sessions, ids, rid = seeded(studio)
    url = endpoint(ids, rid)
    initial = client.get(_inspect(url)).json()
    body = {"action": "pause", "request_key": str(uuid.uuid4()), "expected_revision": 1}
    result = client.post(_inspect(url + "/control"), json=body)
    assert result.status_code == 200
    paused = result.json()
    assert paused["status"] == "paused" and paused["cursor"] != initial["cursor"]
    repeated = client.post(_inspect(url + "/control"), json=body).json()
    assert repeated == paused
    assert client.get(_inspect(url, paused["cursor"])).status_code == 204
    with sessions() as db:
        user = ctx(db, ids)
        with queries(db) as statements:
            from app.modules.harness import router

            events = router.events(rid, user, db, after=0)
        assert len(statements) == 2 and "production_run.context" not in statements[0]
    assert len([e for e in events if e["kind"].startswith("user.")]) == 1


def test_batch_quota_controls_require_live_receipt_lookup(studio):
    _, sessions, ids = studio
    rid, _ = setup_run(sessions, ids, task_count=32)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        run.status = "failed"
        tasks = service.tasks(db, run)
        for t in tasks:
            t.status = "failed"
            t.error = {"code": "QUOTA_EXCEEDED"}
            db.add(ProductionAttempt(
                task_id=t.id, number=1, status="failed", lease_token=t.lease_token,
                operation={"tool": "media.generate", "arguments": {"prompt": "never expose"}},
            ))
        tasks[0].state = {"waiting_job_id": str(uuid.uuid4())}
        tasks[1].state = {"retries": 2}
        tasks[2].state = {"authorized_receipt_job_id": str(uuid.uuid4())}
        db.commit()
    with sessions() as db:
        user = ctx(db, ids)
        with queries(db) as statements:
            light = inspector.read(db, user, rid)
        assert len(statements) == 2
        assert "production_attempt.result" not in statements[1]
        assert "workbench_creation" in statements[1] and "generation_job" in statements[1]
        assert "cursor" not in light and "never expose" not in str(light)
        assert [t["error"]["retryable"] for t in light["tasks"]] == [False] * 3 + [True] * 29


def test_stacked_limits_require_explicit_recovery_and_preserve_same_attempts(studio):
    client, _, _ = studio
    sessions, ids, rid = seeded(
        studio, max_total_actions=1, max_active_seconds=60, max_output_storage_bytes=77801,
    )
    url = endpoint(ids, rid)
    with sessions.begin() as db:
        ticket = service.claim(db, rid)
        service.finish_attempt(db, ticket, status="queued", result={"kept": 42})
        run = db.get(ProductionRun, rid)
        run.active_elapsed_ms = 61_250
        run.context = {**run.context, "preview_reservations": {"watch": ["internal-id"]}}
    with sessions.begin() as db:
        assert service.claim(db, rid) is None

    paused = client.get(_inspect(url)).json()
    assert paused["error"]["code"] == "TOTAL_ACTION_LIMIT"
    assert paused["execution"] == client.get(url).json()["execution"] == {
        "tasks": 1, "actions": 1, "peak_attempts": 1, "active_ms": 61250, "preview_jobs": 1,
    }
    assert "internal-id" not in json.dumps(paused)

    def post(run, action, status=200, **data):
        request = {"action": action, "expected_revision": run["revision"],
                   "request_key": str(uuid.uuid4()), **data}
        result = client.post(_inspect(url + "/control"), json=request)
        assert result.status_code == status, result.text
        if status == 200:
            assert client.post(_inspect(url + "/control"), json=request).json() == result.json()
        else:
            assert client.get(_inspect(url, run["cursor"])).status_code == 204
        return result.json()

    post(paused, "resume", status=409)
    other = post(paused, "update_limits", limits={"max_preview_jobs": 2})
    assert other["error"] == paused["error"]
    half = post(other, "update_limits", limits={"max_total_actions": 2})
    assert half["error"]["code"] == "ACTIVE_TIME_LIMIT"
    post(half, "resume", status=409)
    fixed = post(half, "update_limits", limits={"max_active_seconds": 62})
    assert fixed["status"] == "paused" and not fixed["error"]
    assert fixed["execution"] == paused["execution"]
    assert fixed["policy"]["max_output_storage_bytes"] == 77801
    result = post(fixed, "resume")
    assert result["status"] == "running"
    with sessions.begin() as db:
        next_ticket = service.claim(db, rid)
        assert next_ticket["task_id"] == ticket["task_id"]
        assert next_ticket["attempt_id"] != ticket["attempt_id"]
        service.finish_attempt(db, next_ticket, status="succeeded")
    final = client.get(_inspect(url)).json()
    assert final["status"] == "succeeded"
    assert final["execution"]["actions"] == final["execution"]["peak_attempts"] == 2


def test_inspector_can_cache_resource_blocks_without_loading_attempt_payloads(studio):
    _, sessions, ids = studio
    rid, _ = setup_run(sessions, ids, task_count=64)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        run.status = "failed"
        run.policy = {**run.policy, "max_model_tokens": 1}
        for task in service.tasks(db, run):
            task.status = "failed"
            task.error = {"code": "QUOTA_EXCEEDED", "detail": {
                "run_limits": {"max_model_tokens": 24000}
            }}
        db.commit()
    with sessions() as db:
        user = ctx(db, ids)
        with queries(db) as statements:
            view = inspector.read(db, user, rid)
            assert all(not task["error"]["retryable"] for task in view["tasks"])
            assert inspector.read(db, user, rid, view["cursor"]) is None
        assert len(statements) == 2
        assert all("production_attempt" not in sql for sql in statements)


def test_only_the_latest_valid_request_can_offer_a_retry(studio):
    # A single inspect checks all rows without parsing inputs or copying stored prompts.
    from app.models.creation import Creation

    _, sessions, ids = studio
    rid, _ = setup_run(sessions, ids, task_count=10)
    existing = uuid.uuid4()
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        run.status = "failed"
        db.add(Creation(
            project_id=run.project_id, created_by=run.created_by,
            request_key=existing, title="已经受理", request={},
        ))
        tasks = service.tasks(db, run)
        for i, task in enumerate(tasks):
            task.status = "failed"
            task.error = {"code": "QUOTA_EXCEEDED"}
            original = {"tool": "media.generate", "arguments": {"prompt": "x" * 16000}}
            db.add(ProductionAttempt(
                task_id=task.id, number=1, status="failed", lease_token=task.lease_token,
                operation=original, result={"evidence": "y" * 50000},
            ))
            override = [
                {"request_key": None}, {"request_key": "bad"}, {"request_key": str(existing)},
                {"request_key": 123}, {"request_key": [str(existing)]}, {"arguments": None},
                {"tool": "media.process"}, {}, {"request_key": str(uuid.uuid4())},
                {"request_key": uuid.uuid4().hex},
            ][i]
            db.add(ProductionAttempt(
                task_id=task.id, number=2, status="failed", lease_token=uuid.uuid4(),
                operation={**original, **override},
            ))
        db.commit()

    with sessions() as db:
        user = ctx(db, ids)
        with queries(db) as statements:
            view = inspector.read(db, user, rid)
        assert len(statements) == 2 and "production_attempt.result" not in statements[1]
        assert [t["error"]["retryable"] for t in view["tasks"]] == [False] * 7 + [True] * 3
        assert len(json.dumps(view, default=str)) < 15000


def test_progress_counts_exclude_private_check_data_in_a_single_inspector_query(studio):
    _, sessions, ids = studio
    rid, _ = setup_run(sessions, ids, task_count=4)
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        tasks = service.tasks(db, run)
        for i, task in enumerate(tasks):
            task.status = ["running", "validating_job", "succeeded", "validating_job"][i]
            task.result = {
                "validated_files": 24 if i < 3 else 48, "total_files": 48,
                "technical_checks": [{"private": "unused-decode-proof" * 1000}],
            }
        db.flush()
        user = ctx(db, ids)
        with queries(db) as statements:
            value = inspector.read(db, user, rid)
        assert len(statements) == 1
        assert "unused-decode-proof" not in str(value)
        assert [step.get("validation") for step in value["tasks"]] == [
            {"done": 24, "total": 48}, {"done": 24, "total": 48}, None, None,
        ]
