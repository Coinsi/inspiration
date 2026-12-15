"""Financial and role boundaries with real transactions and no external providers."""

# ruff: noqa: F811
import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import event, func, select

from app.core.config import settings
from app.models.billing import BillingOrder, CreditEntry, CreditReservation
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun
from app.models.identity import User
from app.modules.admin.monitoring import ZONE
from app.modules.billing import wallet
from tests.test_admin_operations import read
from tests.test_billing_wallet import fund, term
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_platform_admin import ROOT, action, setup, token


def generation(ids, **updates):
    fields = dict(
        id=uuid.uuid4(),
        project_id=ids["project"],
        created_by=ids["user"],
        target_type="creation",
        target_id=uuid.uuid4(),
        provider="offline",
        request_type="video",
        status="failed",
    )
    return GenerationJob(**{**fields, **updates})


def test_role_changes_revoke_existing_sessions_across_admin_routers(studio):
    client, _, ids, basic, user = setup(studio)
    for revision, role in enumerate(("support", "finance", "editor", "admin", "user"), start=1):
        grant = action(client, user, "set_role", revision=revision, role=role)
        assert grant.status_code == 200 and grant.json()["role"] == role
        old = client.get(ROOT + "/session", headers=token(user, revision - 1))
        assert old.status_code == 401 and "no-store" in old.headers["cache-control"]
        headers = token(user, revision)
        for path, allowed in (
            ("/website", {"editor", "admin"}),
            ("/blog", {"editor", "admin"}),
            ("/models/model-channels", {"admin"}),
            ("/model-provider-templates", {"admin"}),
            ("/operations/trends", {"finance", "admin"}),
            ("/operations/pulse", {"support", "finance", "admin"}),
            (f"/users/{ids['user']}/finance?view=ledger", {"finance"}),
            ("/billing/reservations", set()),
            ("/projects", set()),
            ("/audit", {"admin"}),
        ):
            r = client.get(ROOT + path, headers=headers)
            assert r.status_code == (200 if role in allowed else 403), (role, path, r.text[:100])
            assert r.headers.get("cache-control") == "private, no-store"
    assert read(client, f"/audit?target_id={user}")["total"] == 5
    assert read(client, "/users?account_role=admin")["items"][0]["id"] == str(basic)


def test_reservation_lookup_paginates_at_equal_timestamps_and_shares_one_ledger(studio):
    client, sessions, ids, admin, _ = setup(studio)
    now = datetime.now(UTC)
    with sessions.begin() as db:
        fund(db, ids, 10000)
        jobs = [generation(ids, status="failed" if i % 2 else "canceled") for i in range(65)]
        db.add_all(jobs)
        db.flush()
        keys = {str(job.id) for job in jobs}
        for job in jobs:
            wallet.reserve_generation(db, ids["user"], job.id, 100)
            db.get(CreditReservation, job.id).updated_at = now
        first = jobs[0].id
        receiver = generation(
            ids,
            status="running",
            input_snapshot={
                "billing": {"reservation_job_id": str(first), "user_id": str(ids["user"])},
                "prompt": "PRIVATE",
            },
        )
        db.add(receiver)
        receiver_id = receiver.id
        engine = db.get_bind()
    sql = []

    def capture(*args):
        sql.append(args[2])

    path = "/billing/reservations"
    event.listen(engine, "before_cursor_execute", capture)
    try:
        head = read(client, path)
        assert len(head) == 50 and len(sql) <= 3
    finally:
        event.remove(engine, "before_cursor_execute", capture)
    tail = read(client, path + "?offset=50")
    assert len(tail) == 15
    assert [row["job_id"] for row in head + tail] == sorted(keys)
    assert read(client, "/operations/pulse")["pending_holds"] == len(keys)
    assert "pending_holds" not in read(client, "/operations/pulse", headers=token(admin))
    held = read(client, path + "?job_id=" + str(first))[0]
    assert held["user_name"] and held["receiver_id"] == str(receiver_id)
    assert read(client, path + "?job_id=" + str(receiver_id)) == []
    receiver_view = read(client, f"/tasks/generation/{receiver_id}")
    assert receiver_view["credits"]["job_id"] == str(first)
    assert "PRIVATE" not in str(receiver_view)
    body = {"action": "release", "reason": "verified no charge"}
    resolve = ROOT + f"{path}/{first}/resolve"
    assert client.post(resolve, json=body).status_code == 409
    with sessions.begin() as db:
        db.get(GenerationJob, receiver_id).status = "failed"
    for _ in range(2):
        assert client.post(resolve, json=body).status_code == 200
    assert client.post(resolve, json={**body, "action": "settle", "units": 20}).status_code == 409
    assert read(client, path + "?job_id=" + str(first)) == []
    assert read(client, f"/tasks/generation/{receiver_id}")["credits"]["released"] == 100
    audit = read(client, f"/audit?target_id={first}")
    assert audit["total"] == 1 and audit["items"][0]["hold"]["resolution"] == "release"
    assert audit["items"][0]["reason"] == body["reason"]
    admin_audit = read(client, f"/audit?target_id={first}", headers=token(admin))
    assert body["reason"] not in str(admin_audit) and "hold" not in admin_audit["items"][0]
    with sessions() as db:
        assert db.scalar(select(func.count()).where(CreditEntry.kind == "generation_release")) == 1


def test_mixed_settlement_overage_does_not_cancel_release_and_bad_data_never_shows_zero(studio):
    client, sessions, ids, _, _ = setup(studio)
    with sessions.begin() as db:
        fund(db, ids, 1000)
        run = ProductionRun(
            project_id=ids["project"],
            created_by=ids["user"],
            goal="PRIVATE",
            request_key=uuid.uuid4(),
            status="running",
            orchestrator="temporal",
            temporal_target=settings.temporal_target,
            updated_at=datetime.now(UTC) - timedelta(days=1),
        )
        db.add(run)
        db.flush()
        rid = run.id

        def make(root=None, **kw):
            item = generation(ids, **kw)
            item.input_snapshot = {
                "harness_origin": {"run_id": str(rid)},
                "billing": {"reservation_job_id": str(root or item.id)},
            }
            db.add(item)
            db.flush()
            if not root:
                wallet.reserve_generation(db, ids["user"], item.id, 100)
            return item.id

        a, b, c = make(), make(), make()
        wallet.settle_generation(db, a, 130)
        wallet.settle_generation(db, b, 40)
        make(c, routing_state={"phase": "submission_unknown"})
        make("malformed")
    trace = f"/runs/{rid}/trace?view=jobs"
    data = read(client, trace)
    totals = data["totals"]["credits"]
    assert totals == {
        "count": 3,
        "settled": 170,
        "reserved": 100,
        "released": 60,
        "extra": 30,
        "incomplete": 0,
    }
    assert "wake" not in data["operations"]
    assert data["totals"]["jobs"]["uncertain"] == 1
    assert len(read(client, trace + "&status=uncertain")["items"]) == 1
    job = read(client, f"/tasks/generation/{a}")["credits"]
    assert job["released"] == 0 and job["extra"] == 30 and job["settled"] == 130
    with sessions.begin() as db:
        db.get(CreditReservation, a).settled_units = None
    job = read(client, f"/tasks/generation/{a}")["credits"]
    assert job["incomplete"] and job["settled"] is None and job["released"] is None
    totals = read(client, trace)["totals"]["credits"]
    assert totals["incomplete"] == 1 and totals["settled"] is None and totals["released"] is None


def test_paid_order_membership_and_complete_day_retention(studio):
    client, sessions, ids, admin, normal = setup(studio)
    now = datetime.now(ZONE)
    joined = now.replace(hour=23, minute=59, second=0, microsecond=0) - timedelta(days=9)
    with sessions.begin() as db:
        customer = db.get(User, ids["user"])
        customer.created_at = joined
        db.get(User, normal).created_at = now - timedelta(days=1)
        db.get(User, admin).created_at = now - timedelta(days=50)
        active = term(db, ids, 800, start=-3, end=3)
        order = db.get(BillingOrder, active.order_id)
        order.paid_at, order.refunded_minor = now - timedelta(days=2), 25
        db.add_all(
            [
                generation(ids, created_at=joined + timedelta(minutes=2), status="succeeded"),
                generation(ids, created_at=joined + timedelta(hours=2), status="succeeded"),
                generation(ids, created_at=joined + timedelta(days=7), status="succeeded"),
            ]
        )
    group = f"/users/{ids['user']}/finance"
    order = read(client, group + "?view=orders")["items"][0]
    assert order["refunded_minor"] == 25 and "public_origin" not in order
    plan = read(client, group + "?view=memberships")["items"][0]
    assert plan["status"] == "active" and plan["available"] == 800
    assert not read(client, group + "?view=ledger")["items"]
    report = read(client, "/operations/trends?days=14")
    assert report["payments"] == [
        {"currency": "cny", "orders": 1, "payers": 1, "gross": 100, "refunds": 25, "net": 75}
    ]
    cohort = report["cohort"]
    assert cohort["eligible_1"] == cohort["eligible_7"] == 1
    assert cohort["retained_1"] == cohort["retained_7"] == 1
    assert cohort["creators"] == cohort["paying_new"] == 1
    assert len(report["daily"]) == 14
    assert sum(d["jobs"] for d in report["daily"]) == 3
    assert [d["jobs"] for d in report["daily"] if d["jobs"]] == [2, 1]
