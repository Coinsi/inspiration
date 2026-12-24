"""Regression coverage with actual PostgreSQL locks and a payment processor double."""

# ruff: noqa: F811  (imported pytest fixtures)
import re
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Event

import pytest
from sqlalchemy import event, inspect, select, text

from alembic import command
from app.core.errors import ProviderError
from app.models.billing import (
    BillingOrder,
    BillingPack,
    BillingProvider,
    BillingRecovery,
    BillingRefund,
    CreditAccount,
)
from app.models.identity import User
from app.modules.billing import finance, orders, statements, worker
from app.modules.billing.providers import ReviewNotice
from tests.test_billing_orders import (  # noqa: F401
    API,
    add_easypay,
    checkout,
    commerce,
    endpoint,
    membership_checkout,
    notify,
    plan_payload,
    read_wallet,
    setup_sales,
    studio,
)
from tests.test_library_migrations import library_migration_schema  # noqa: F401

FIN = "/admin/billing/finance"


def test_constant_query_count_and_no_secrets(commerce):
    client, sessions, _, _, _ = commerce
    pack, provider = setup_sales(client)
    sample = checkout(client, pack, provider)
    with sessions() as db:
        order = db.get(BillingOrder, uuid.UUID(sample["id"]))
        vals = {
            key: getattr(order, key)
            for key in (
                "user_id",
                "pack_id",
                "pack_name",
                "provider_id",
                "provider_name",
                "currency",
                "amount_minor",
                "credits",
                "public_origin",
                "expires_at",
                "next_check_at",
            )
        }
        db.add_all([BillingOrder(**vals, idempotency_key=uuid.uuid4()) for _ in range(49)])
        db.commit()
    stats = []

    def count(conn, cursor, statement, parameters, context, executemany):
        if statement.lstrip().upper().startswith("SELECT"):
            stats.append(statement)

    event.listen(sessions.kw["bind"], "before_cursor_execute", count)
    try:
        for uri, budget in [("/billing/orders", 4), ("/admin/billing/orders", 5)]:
            for n in (1, 10, 50):
                stats.clear()
                rows = endpoint(client, "GET", uri + "?limit=" + str(n))
                assert len(rows) == n
                assert all(not row["checkout_url"] and not row["qr_image_url"] for row in rows)
                assert all("config_enc" not in stmt and "qr_payload" not in stmt for stmt in stats)
                assert len(stats) <= budget, stats
    finally:
        event.remove(sessions.kw["bind"], "before_cursor_execute", count)


@pytest.mark.parametrize("outage", [False, True])
def test_overdue_orders_have_a_final_scan_and_accept_verified_late_payment(
    commerce, monkeypatch, outage
):
    client, sessions, _, fake, _ = commerce
    pack, _ = setup_sales(client)
    provider = add_easypay(client)
    sample = checkout(client, pack, provider)
    moment = orders.now()
    with sessions() as db:
        order = db.get(BillingOrder, uuid.UUID(sample["id"]))
        order.expires_at = moment - timedelta(days=31)
        order.provider_order_id = None
        order.next_check_at = moment - timedelta(hours=1)
        db.commit()
    assert endpoint(client, "GET", "/billing/orders")[0]["status"] == "expired"
    assert not endpoint(client, "GET", "/admin/billing/orders?status=pending")
    if outage:

        def down(request, reference):
            fake.queried.append((request.order_id, reference))
            raise ProviderError("outage")

        monkeypatch.setattr(fake, "query_order", down)
    for hours in (0, 1, 24, 720):
        value = moment + timedelta(hours=hours)
        monkeypatch.setattr(orders, "now", lambda value=value: value)
        worker.reconcile_once()
    assert len(fake.queried) == len(fake.created) == 1
    admin = endpoint(client, "GET", "/admin/billing/orders")[0]
    assert admin["status"] == "expired" and not admin["checkout_url"]
    assert admin["check_issue"] == ("final_check_unconfirmed" if outage else None)
    with sessions() as db:
        assert db.get(BillingOrder, uuid.UUID(sample["id"])).closing_check_until is None
        assert not worker._due(db, orders.now() + timedelta(days=365))
    for _ in range(2):
        assert notify(client, provider, sample).status_code == 200
    assert read_wallet(client)["available"] == pack["credits"]
    assert endpoint(client, "GET", "/admin/billing/orders")[0]["check_issue"] is None


def test_single_dispatch_and_stale_quote(commerce, monkeypatch):
    client, sessions, ids, fake, _ = commerce
    pack, provider = setup_sales(client)
    key = uuid.uuid4()
    payload = dict(pack_id=pack["id"], provider_id=provider["id"], idempotency_key=str(key))
    for changed in [
        dict(expected_amount_minor=104),
        dict(expected_currency="usd"),
        dict(expected_credits=9000),
    ]:
        res = client.post(API + "/billing/orders", json={**payload, **changed})
        assert res.status_code == 409 and "PAYMENT_QUOTE_CHANGED" in res.text
    assert not fake.created
    enter, release = Event(), Event()
    create = fake.create_checkout

    def slow(request):
        enter.set()
        assert release.wait(10)
        return create(request)

    monkeypatch.setattr(fake, "create_checkout", slow)

    def run():
        with sessions() as db:
            row = orders.create_order(
                db, ids["user"], uuid.UUID(pack["id"]), uuid.UUID(provider["id"]), key
            )
            ident = row.id
            db.commit()
            return ident

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(run)
        assert enter.wait(10)
        try:
            second = pool.submit(run).result(5)
        finally:
            release.set()
        assert first.result(5) == second
    assert len(fake.created) == 1
    changed = client.post(API + "/billing/orders", json={**payload, "expected_amount_minor": 105})
    assert changed.status_code == 409 and len(fake.created) == 1


def test_conflicting_verified_payment_is_audited_not_granted(commerce, monkeypatch):
    client, _, _, _, _ = commerce
    pack, provider = setup_sales(client)
    first, second = [checkout(client, pack, provider) for _ in range(2)]
    moment = orders.now()
    assert notify(client, provider, first, payment_id="shared").status_code == 204
    for i in (0, 1):
        monkeypatch.setattr(orders, "now", lambda i=i: moment + timedelta(days=i))
        assert notify(client, provider, second, payment_id="shared").status_code == 409
    report = endpoint(client, "GET", FIN + "/findings")
    assert [(r["order_id"], r["code"]) for r in report] == [(second["id"], "payment_mismatch")]
    assert read_wallet(client)["available"] == pack["credits"]
    assert notify(client, provider, second).status_code == 204
    assert read_wallet(client)["available"] == 2 * pack["credits"]
    assert client.post(API + "/billing/webhook/" + provider["id"], json={}).status_code != 204
    assert len(endpoint(client, "GET", FIN + "/findings")) == 1


def test_personal_wallet_uses_same_membership_summary_as_store(commerce):
    client, sessions, _, fake, other = commerce
    pack, provider = setup_sales(client)
    plan = endpoint(client, "POST", "/admin/billing/plans", plan_payload())
    purchase = checkout(client, pack, provider)
    first, renewal = [membership_checkout(client, plan, provider) for _ in range(2)]
    for order in (purchase, first, renewal):
        assert notify(client, provider, order).status_code == 204
    path = "/billing/wallet?include_membership=true&include_entries=false"
    wallet = endpoint(client, "GET", path)
    view = endpoint(client, "GET", "/billing/catalog?include_account=true")["account"]
    assert wallet["purchase_enabled"]
    assert wallet["entries"] == [] and wallet["available"] == pack["credits"] == view["balance"]
    assert wallet["member_balance"] == plan["credits"] == view["member_balance"]
    assert view["next_expiry"] < view["renew_after"][plan["id"]]
    assert endpoint(client, "GET", path, headers=other)["member_balance"] == 0
    result = endpoint(
        client,
        "POST",
        f"/admin/billing/orders/{first['id']}/refunds",
        {
            "amount_minor": first["amount_minor"],
            "reason": "checked",
            "idempotency_key": str(uuid.uuid4()),
        },
    )
    assert result["refunds"][0]["status"] == "pending"
    wallet = endpoint(client, "GET", path)
    assert wallet["member_balance"] == 0 and wallet["member_reserved"] == plan["credits"]
    totals = endpoint(client, "GET", FIN)["credits"]
    assert totals["permanent"] == pack["credits"] and totals["held"] == plan["credits"]
    with sessions() as db:
        assert finance.check_ledger(db, orders.now().date()) == 0


def test_credit_activity_joins_sources_once_and_seeks_with_ties(commerce):
    from urllib.parse import urlencode

    from app.modules.billing import wallet
    from tests.test_billing_wallet import job, term

    client, sessions, ids, fake, other = commerce
    pack, provider = setup_sales(client)
    purchase = checkout(client, pack, provider)
    assert notify(client, provider, purchase).status_code == 204
    with sessions() as db:
        member = term(db, ids, 300)
        wallet.change(
            db, ids["user"], "admin_grant", uuid.uuid4(), available=100, grant_available=100
        )
        settled, held, released = [job(db, ids) for _ in range(3)]
        wallet.reserve_generation(db, ids["user"], settled, 600)
        wallet.settle_generation(db, settled, 450)
        wallet.reserve_generation(db, ids["user"], held, 100)
        wallet.reserve_generation(db, ids["user"], released, 200)
        wallet.release_generation(db, released)
        db.commit()
        assert finance.check_ledger(db, orders.now().date()) == 0
        member_order = member.order_id
    path = "/billing/activity"
    sql = []

    def count(conn, cursor, statement, parameters, context, executemany):
        if statement.lstrip().upper().startswith("SELECT"):
            sql.append(statement)

    event.listen(sessions.kw["bind"], "before_cursor_execute", count)
    try:
        rows = endpoint(client, "GET", path)["items"]
        assert len(sql) <= 5, sql
        assert all("config_enc" not in stmt and "qr_payload" not in stmt for stmt in sql)
    finally:
        event.remove(sessions.kw["bind"], "before_cursor_execute", count)

    assert len(rows) == 6
    assert endpoint(client, "GET", path, headers=other) == {"items": [], "next": None}
    assert client.get(API + path + "?before=invalid").status_code in (400, 422)
    amounts = {row["id"]: row for row in rows}
    paid = amounts[f"job:{settled}"]
    assert paid["reserved"] == 600 and paid["charged"] == 450
    assert (paid["member"], paid["gift"], paid["permanent"]) == (300, 100, 50)
    assert amounts[f"job:{released}"]["charged"] == 0
    assert amounts[f"job:{held}"]["status"] == "reserved"
    assert amounts[f"term:{member_order}"]["order_id"] == str(member_order)
    assert next(row for row in rows if row["kind"] == "purchase")["order_id"] == purchase["id"]
    seen, query = [], {"limit": 2}
    for _ in range(4):
        page = endpoint(client, "GET", path + "?" + urlencode(query))
        seen.extend(page["items"])
        if not page["next"]:
            break
        query["before"] = page["next"]
    assert seen == rows and page["next"] is None


def test_membership_only_usage_and_ledger_drift_are_visible(commerce):
    from app.modules.billing import wallet
    from tests.test_billing_wallet import job, term

    client, sessions, ids, _, _ = commerce
    with sessions() as db:
        member = term(db, ids, 1000)
        reference = job(db, ids)
        wallet.reserve_generation(db, ids["user"], reference, 600)
        wallet.settle_generation(db, reference, 600)
        db.commit()
        assert finance.check_ledger(db, orders.now().date(), full=True) == 0
        member.available -= 1
        db.commit()
        assert finance.check_ledger(db, orders.now().date()) == 1
        db.commit()
    data = endpoint(client, "GET", "/billing/activity")["items"]
    assert len(data) == 2
    usage = next(row for row in data if row["kind"] == "generation")
    assert usage["charged"] == usage["member"] == 600
    assert usage["gift"] == usage["permanent"] == 0
    assert endpoint(client, "GET", FIN + "/findings")[0]["code"] == "member_balance_mismatch"


def test_ambiguous_refund_query_is_never_a_second_refund(commerce, monkeypatch):
    client, sessions, _, fake, _ = commerce
    pack, provider = setup_sales(client)
    order = checkout(client, pack, provider)
    assert notify(client, provider, order).status_code == 204
    fake.refund_timeout_once = True
    req = dict(amount_minor=103, reason="timeout", idempotency_key=str(uuid.uuid4()))
    path = f"/admin/billing/orders/{order['id']}/refunds"
    item = endpoint(client, "POST", path, req)["refunds"][0]

    queries = []

    def timeout(*args):
        queries.append(args)
        raise ProviderError("inconclusive")

    monkeypatch.setattr(fake, "query_refund", timeout)
    for _ in range(2):
        with sessions() as db:
            db.get(BillingRefund, uuid.UUID(item["id"])).next_check_at = orders.now()
            db.commit()
        worker.reconcile_once()
    result = endpoint(client, "POST", path, req)["refunds"][0]
    assert result["status"] == "pending" and result["check_issue"] == "query_unconfirmed"
    assert len(fake.refunded) == 1 and read_wallet(client)["reserved"] == pack["credits"]
    with sessions() as db:
        db.get(BillingRefund, uuid.UUID(item["id"])).submitted_at = orders.now() - timedelta(
            hours=2
        )
        db.commit()
    now = orders.now()
    monkeypatch.setattr(orders, "now", lambda: now + timedelta(minutes=1))
    worker.reconcile_once()
    assert len(queries) == 3
    # Operator checks can bypass the automatic 15-minute backoff, but not the click throttle.
    review = "/admin/billing/refunds/" + item["id"] + "/check"
    endpoint(client, "POST", review)
    assert len(queries) == 3
    monkeypatch.setattr(orders, "now", lambda: now + timedelta(minutes=2))
    endpoint(client, "POST", review)
    assert len(queries) == 4 and len(fake.refunded) == 1
    assert endpoint(client, "GET", FIN)["attention"]["overdue"] == 1
    assert (
        endpoint(client, "GET", "/admin/billing/orders?attention=overdue")[0]["id"] == order["id"]
    )


def test_ledger_health_discrepancy_and_new_leader(commerce, monkeypatch):
    client, sessions, ids, fake, _ = commerce
    pack, provider = setup_sales(client)
    order = checkout(client, pack, provider)
    assert notify(client, provider, order).status_code == 204
    today = orders.now().date()
    with sessions() as db:
        assert finance.check_ledger(db, today) == 0
        db.get(CreditAccount, ids["user"]).available += 1
        db.commit()
    moment = orders.now()
    assert worker._claim(moment)
    assert not worker._claim(moment)
    future = moment + timedelta(days=1)
    monkeypatch.setattr(orders, "now", lambda: future)
    worker.reconcile_once(daily=True)
    worker.reconcile_once(daily=True)
    with sessions() as db:
        assert db.get(BillingRecovery, 1).audited_through == today
    report = endpoint(client, "GET", FIN)
    assert report["recovery"]["healthy"] and report["attention"]["findings"] == 1
    assert endpoint(client, "GET", FIN + "/findings")[0]["code"] == "wallet_mismatch"
    assert read_wallet(client)["available"] == pack["credits"] + 1


def test_statement_preview_confirmation_replay_correction_export_and_role_boundaries(
    commerce, monkeypatch
):
    client, sessions, ids, fake, basic = commerce
    pack, provider = setup_sales(client)
    order = checkout(client, pack, provider)
    assert notify(client, provider, order).status_code == 204
    now = orders.now()
    day = str(now.date())
    monkeypatch.setattr(orders, "now", lambda: now + timedelta(days=1))
    path = FIN + "/export?provider_id=" + provider["id"] + "&day=" + day
    for url in (FIN, path, FIN + "/findings", FIN + "/attention"):
        assert client.get(API + url, headers=basic).status_code == 403
    csv = client.get(API + path)
    assert csv.status_code == 200 and "no-store" in csv.headers["cache-control"]
    assert order["id"] in csv.text and "example.com" not in csv.text
    body = dict(day=day, provider_id=provider["id"], content=csv.text)
    post = FIN + "/statements"
    assert client.post(API + post, headers=basic, json=body).status_code == 403
    valid = endpoint(client, "POST", post, body)
    assert valid["issue_count"] == 0 and valid["fee_minor"] is None
    bad = csv.text.replace(",103,", ",102,2") + "payment,third-party,,,cny,90,1\n"
    payload = {**body, "content": bad}
    diff = endpoint(client, "POST", post, payload)
    assert {item["code"] for item in diff["issues"]} == {"amount_mismatch", "unknown_payment"}
    assert not endpoint(client, "GET", FIN + "/findings")
    assert client.post(API + post, json={**payload, "confirm": valid["preview"]}).status_code == 409
    confirmed = {**payload, "confirm": diff["preview"]}
    endpoint(client, "POST", post, confirmed)
    assert endpoint(client, "POST", post, confirmed)["unchanged"]
    overview = endpoint(client, "GET", FIN + "?day=" + day)
    channel = overview["channels"][0]
    assert channel["paid_minor"] == 103 and channel["statement"]["fee_minor"] == 3
    assert overview["attention"]["findings"] == 2
    issue = endpoint(client, "GET", FIN + "/findings")[0]
    resolve = FIN + "/findings/" + issue["id"] + "/resolve"
    assert client.post(API + resolve, json={"reason": "   "}).status_code == 422
    endpoint(client, "POST", resolve, {"reason": "checked"})
    assert client.post(API + resolve, json={"reason": "changed"}).status_code == 409
    correction = endpoint(client, "POST", post, body)
    assert correction["replacement"]
    endpoint(client, "POST", post, {**body, "confirm": correction["preview"]})
    assert not endpoint(client, "GET", FIN + "/findings")
    assert len(endpoint(client, "GET", FIN + "/findings?resolved=true")) == 2
    repeat = endpoint(client, "POST", post, payload)
    endpoint(client, "POST", post, {**payload, "confirm": repeat["preview"]})
    assert len(endpoint(client, "GET", FIN + "/findings")) == 2
    assert len(endpoint(client, "GET", FIN + "/findings?resolved=true")) == 2
    assert read_wallet(client)["available"] == pack["credits"] and not fake.refunded
    for invalid in (
        "payment,x,,,cny,1,1\npayment,x,,,cny,1,1",
        "payment,=1,,,cny,100,1",
        "payment,x,,,usd,1,",
        "payment,x,,,cny,0.1,",
    ):
        malformed = {**body, "content": ",".join(statements.COLUMNS) + "\n" + invalid}
        assert client.post(API + post, json=malformed).status_code in (409, 422)


def test_full_statement_checks_last_row_and_rejects_truncation(commerce):
    client, sessions, _, _, _ = commerce
    pack, provider = setup_sales(client)
    base = checkout(client, pack, provider)
    paid = orders.now() - timedelta(days=1)
    size = statements.MAX_ROWS
    schema = sessions.kw["bind"].get_execution_options()["schema_translate_map"][None]
    assert re.fullmatch(r"test_media_[0-9a-f]{32}", schema)
    with sessions.begin() as db:
        db.execute(text(f'SET LOCAL search_path TO "{schema}"'))
        seeded = db.execute(
            text("""
            INSERT INTO billing_order (
                id, user_id, pack_id, provider_id, idempotency_key, pack_name, provider_name,
                public_origin, currency, amount_minor, credits, status, payment_id,
                expires_at, next_check_at, paid_at, completed_at, refunded_minor, refunded_credits
            )
            SELECT gen_random_uuid(), user_id, pack_id, provider_id, gen_random_uuid(), pack_name,
                provider_name, public_origin, currency, amount_minor, credits, 'completed',
                concat('pi_test_', i), expires_at, next_check_at, :paid, :paid, 0, 0
            FROM billing_order CROSS JOIN generate_series(1, :size) AS i
            WHERE id=:sample
        """),
            dict(sample=uuid.UUID(base["id"]), size=size, paid=paid),
        )
        assert seeded.rowcount == size
    header = ",".join(statements.COLUMNS) + "\n"
    lines = "".join(f"payment,pi_test_{i},,,cny,103,1\n" for i in range(1, size))
    content = header + lines + f"payment,pi_test_{size},,,cny,99,1\n"
    payload = dict(day=paid.date().isoformat(), provider_id=provider["id"], content=content)
    post = FIN + "/statements"
    stats = []

    def count(conn, cursor, statement, parameters, context, executemany):
        if statement.lstrip().upper().startswith("SELECT"):
            stats.append(statement[:80])

    event.listen(sessions.kw["bind"], "before_cursor_execute", count)
    try:
        report = endpoint(client, "POST", post, payload)
        assert len(stats) <= 7, stats
    finally:
        event.remove(sessions.kw["bind"], "before_cursor_execute", count)
    assert report["row_count"] == size and report["fee_minor"] == size
    assert report["issue_count"] == 1, report["issues"][:1]
    assert report["issues"][0]["reference"] == f"pi_test_{size}"
    over = {**payload, "content": content + "payment,overflow,,,cny,100,1\n"}
    assert client.post(API + post, json=over).status_code == 422
    assert not endpoint(client, "GET", FIN + "/findings")
    endpoint(client, "POST", post, {**payload, "confirm": report["preview"]})
    assert len(endpoint(client, "GET", FIN + "/findings")) == 1


def test_same_statement_rechecks_changed_local_evidence(commerce, monkeypatch):
    client, _, _, _, _ = commerce
    pack, provider = setup_sales(client)
    receipt = checkout(client, pack, provider)
    now = orders.now()
    post = FIN + "/statements"
    payload = dict(
        provider_id=provider["id"],
        day=str(now.date()),
        content=",".join(statements.COLUMNS) + f"\npayment,tx,{receipt['id']},,cny,103,2\n",
    )
    monkeypatch.setattr(orders, "now", lambda: now + timedelta(days=1))
    first = endpoint(client, "POST", post, payload)
    assert first["issues"][0]["code"] == "unconfirmed_payment"
    commit = {**payload, "confirm": first["preview"]}
    endpoint(client, "POST", post, commit)
    # A delayed callback has since corrected the local entry.
    monkeypatch.setattr(orders, "now", lambda: now)
    assert notify(client, provider, receipt, payment_id="tx").status_code == 204
    monkeypatch.setattr(orders, "now", lambda: now + timedelta(days=1))
    assert client.post(API + post, json=commit).status_code == 409
    fresh = endpoint(client, "POST", post, payload)
    assert fresh["issue_count"] == 0
    endpoint(client, "POST", post, {**payload, "confirm": fresh["preview"]})
    assert not endpoint(client, "GET", FIN + "/findings")
    assert read_wallet(client)["available"] == pack["credits"]


def test_stripe_sync_opt_in_and_external_alerts(commerce, monkeypatch):
    client, sessions, ids, fake, _ = commerce
    pack, provider = setup_sales(client)
    order = checkout(client, pack, provider)
    assert notify(client, provider, order).status_code == 204
    moment = orders.now() + timedelta(days=1)
    monkeypatch.setattr(orders, "now", lambda: moment)
    calls = []

    def read(day, currency):
        calls.append(day)
        return [
            statements.Movement(
                "payment", "intent-" + order["id"], uuid.UUID(order["id"]), None, currency, 103, 2
            )
        ]

    monkeypatch.setattr(fake, "daily_movements", read, raising=False)
    worker.reconcile_once(daily=True)
    assert not calls
    endpoint(client, "PATCH", FIN + "/providers/" + provider["id"] + "/sync", {"enabled": True})
    worker.reconcile_once(daily=True)
    worker.reconcile_once(daily=True)
    assert len(calls) == 1
    channel = endpoint(client, "GET", FIN + "?day=" + str(calls[0]))["channels"][0]
    assert channel["statement"]["source"] == "stripe"
    for kind in ("created", "refund"):
        notice = ReviewNotice(kind, "reference-" + kind, "intent-" + order["id"], 103, "cny")
        monkeypatch.setattr(fake, "verify_webhook", lambda *_, notice=notice: notice)
        for _ in range(2):
            assert notify(client, provider, order).status_code == 204
    items = endpoint(client, "GET", FIN + "/findings")
    assert {item["code"] for item in items} == {"dispute_created", "external_refund"}
    assert all(item["order_id"] == order["id"] for item in items)
    assert read_wallet(client)["available"] == pack["credits"]


def test_sync_failure_recovers_and_lost_lease_cannot_write(commerce, monkeypatch):
    client, sessions, _, fake, _ = commerce
    _, provider = setup_sales(client)
    gateway = FIN + "/providers/" + provider["id"] + "/sync"
    endpoint(client, "PATCH", gateway, {"enabled": True})
    moment = orders.now()

    def unavailable(*_):
        raise TimeoutError()

    monkeypatch.setattr(fake, "daily_movements", unavailable, raising=False)
    with pytest.raises(TimeoutError):
        finance._sync_next(sessions, moment)
    finance._sync_next(sessions, moment)
    rows = endpoint(client, "GET", FIN + "/findings")
    assert [row["code"] for row in rows] == ["statement_unavailable"]
    monkeypatch.setattr(fake, "daily_movements", lambda *_: [])
    finance._sync_next(sessions, moment + timedelta(minutes=31))
    assert not endpoint(client, "GET", FIN + "/findings")
    closed = endpoint(client, "GET", FIN + "/findings?resolved=true")
    assert closed[0]["resolution"] == "statement_available"

    started, release = Event(), Event()

    def delayed(*_):
        started.set()
        assert release.wait(10)
        raise TimeoutError()

    monkeypatch.setattr(fake, "daily_movements", delayed)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(finance._sync_next, sessions, moment + timedelta(days=1))
        try:
            assert started.wait(5)
            # A statement request in flight neither holds the provider row nor blocks payments.
            worker.reconcile_once()
            assert endpoint(client, "GET", FIN)["recovery"]["healthy"]
            endpoint(client, "PATCH", gateway, {"enabled": False})
        finally:
            release.set()
        pending.result(timeout=5)
    assert not endpoint(client, "GET", FIN + "/findings")
    assert not endpoint(client, "GET", FIN)["channels"][0]["statement_from"]


def test_recovery_migration(library_migration_schema):
    conn, config, schema = library_migration_schema
    command.upgrade(config, "0116_model_preferences")
    moment = orders.now()
    owner, pack, gateway = (uuid.uuid4() for _ in range(3))
    conn.execute(
        User.__table__.insert().values(
            id=owner, username="legacy", display_name="Legacy", email="legacy@example.test"
        )
    )
    conn.execute(
        BillingPack.__table__.insert().values(
            id=pack, name="Credits", amount_minor=100, currency="cny", credits=100
        )
    )
    conn.execute(
        BillingProvider.__table__.insert().values(
            id=gateway, kind="easypay", name="Legacy", currency="cny", config_enc=b"test"
        )
    )
    for state in ["cancelled", "pending", "succeeded", "requested"]:
        oid = uuid.uuid4()
        closed = state == "cancelled"
        conn.execute(
            BillingOrder.__table__.insert().values(
                id=oid,
                user_id=owner,
                pack_id=pack,
                provider_id=gateway,
                idempotency_key=uuid.uuid4(),
                pack_name="Credits",
                provider_name="Legacy",
                public_origin="https://example.test",
                amount_minor=100,
                currency="cny",
                credits=100,
                expires_at=moment,
                next_check_at=moment,
                status="cancelled" if closed else "completed",
            )
        )
        if not closed:
            conn.execute(
                BillingRefund.__table__.insert().values(
                    order_id=oid,
                    requested_by=owner,
                    idempotency_key=uuid.uuid4(),
                    status=state,
                    reason="legacy",
                    amount_minor=100,
                    credits=100,
                    next_check_at=moment,
                    submitted_at=None if state == "requested" else moment,
                )
            )
    command.upgrade(config, "0117_billing_recovery")
    assert {"billing_finding", "billing_recovery", "billing_statement"} <= set(
        inspect(conn).get_table_names(schema=schema)
    )
    assert "attempted_at" in {
        col["name"] for col in inspect(conn).get_columns("billing_refund", schema=schema)
    }

    def verify_legacy_rows():
        refunded = {
            row.status: row
            for row in conn.execute(
                select(BillingRefund.status, BillingRefund.attempted_at, BillingRefund.resolved_at)
            )
        }
        assert refunded["pending"].attempted_at == moment
        assert refunded["pending"].resolved_at is None
        assert refunded["succeeded"].attempted_at == moment
        assert refunded["succeeded"].resolved_at is not None
        assert refunded["requested"].attempted_at is None
        assert conn.scalar(
            select(BillingOrder.closing_check_until).where(BillingOrder.status == "cancelled")
        ) == moment + timedelta(minutes=30)
        assert not conn.scalar(
            select(BillingOrder.closing_check_until).where(BillingOrder.status == "completed")
        )

    verify_legacy_rows()
    command.downgrade(config, "0116_model_preferences")
    assert "billing_recovery" not in inspect(conn).get_table_names(schema=schema)
    command.upgrade(config, "0117_billing_recovery")
    verify_legacy_rows()
