"""Cross-run admission uses the same configured gates in local and Temporal workers."""

# ruff: noqa: F811
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from sqlalchemy import event

from app.core.config import settings
from app.models.harness import ProductionRun
from app.modules.harness import operations, resources, scheduler, service
from app.modules.harness.temporal_activities import inspect_run
from tests.test_harness_runtime import plan, seeded
from tests.test_media_workflow import studio  # noqa: F401

GATES = (
    "production_user_concurrency",
    "production_project_concurrency",
    "production_project_provider_concurrency",
)


def configure(monkeypatch, *limits):
    for name, value in zip(GATES, limits, strict=True):
        monkeypatch.setattr(settings, name, value)


def seed(studio, *, provider="writer", temporal=False):
    graph = plan(*[(f"clip{i}", {}) for i in range(10)])
    sessions, _, rid = seeded(studio, graph, max_parallel=8)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        run.model_provider = provider
        if temporal:
            run.orchestrator = "temporal"
            run.temporal_target = settings.temporal_target
        db.commit()
    return rid


def test_disabled_gates_skip_shared_locks_counts_and_scheduler_cte(studio, monkeypatch):
    configure(monkeypatch, 0, 0, 0)
    _, sessions, _ = studio
    rid = seed(studio)
    other = seed(studio, temporal=True)
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        queries = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: queries.append(a[2]))
        assert resources.available_slots(db, run, lock=True) == 8
        assert not queries
        assert scheduler.candidates(db) == [rid]
        assert len(queries) == 1 and "active_slots" not in queries[0]
        assert operations.describe(db, rid)["action_limits_here"] == {}
    with sessions() as db:
        tickets = [service.claim(db, rid) for _ in range(8)]
        assert all(tickets) and len({t["task_id"] for t in tickets}) == 8
        assert service.claim(db, rid) is None
        db.commit()
    assert inspect_run(sessions, other)["ready"] == 8


@pytest.mark.parametrize("limits", [(1, 0, 0), (0, 1, 0), (0, 0, 1), (2, 2, 1)])
def test_contending_workers_honor_individual_and_combined_gates(studio, monkeypatch, limits):
    configure(monkeypatch, *limits)
    _, sessions, _ = studio
    first, second, third = seed(studio), seed(studio), seed(studio, temporal=True)
    other = seed(studio, provider="another")
    barrier = Barrier(3)

    def take(rid):
        with sessions() as db:
            barrier.wait(timeout=20)
            ticket = service.claim(db, rid, orchestrator="temporal" if rid == third else "local")
            db.commit()
            return bool(ticket)

    with ThreadPoolExecutor(3) as pool:
        assert sum(pool.map(take, [first, second, third])) == 1
    with sessions() as db:
        candidates = scheduler.candidates(db)
        assert not {first, second}.intersection(candidates)
        assert (other in candidates) == bool(limits[-1])
        status = operations.describe(db, third)
        assert status["max_parallel"] == 8
        assert status["action_limits_here"] == {
            name: {"active": 1, "limit": cap}
            for name, cap in zip(("user", "project", "project_provider"), limits, strict=True)
            if cap
        }
    assert inspect_run(sessions, third)["ready"] == 0


def test_provider_gate_does_not_gate_unassigned_runs(studio, monkeypatch):
    configure(monkeypatch, 0, 0, 1)
    _, sessions, _ = studio
    rid = seed(studio, provider=None)
    with sessions() as db:
        assert service.claim(db, rid)
        db.commit()
        assert rid in scheduler.candidates(db)
        assert service.claim(db, rid)
