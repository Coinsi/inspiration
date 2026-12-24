"""Exercise the production module entry point against only a disposable local schema."""

import os
import re
import subprocess
import sys
import time
import uuid
from datetime import timedelta
from pathlib import Path

import pytest
from sqlalchemy import create_engine, select, text

from app.models.billing import BillingOrder, BillingRecovery, CreditEntry
from app.modules.billing import orders
from app.modules.billing.providers import PaymentEvidence
from tests.test_billing_orders import (  # noqa: F401
    checkout,
    commerce,
    notify,
    read_wallet,
    setup_sales,
    studio,
)

ROOT = Path(__file__).resolve().parents[1]


def test_embedded_recovery_health_distinguishes_missing_disabled_and_live(monkeypatch):
    from app.core import health

    monkeypatch.setattr(health.settings, "billing_worker_embedded", True)
    monkeypatch.setattr(health.settings, "celery_eager", False)
    monkeypatch.setattr(health, "background_workers", {})
    assert health.background_status()["billing"] == "unavailable"
    health.background_workers["billing"] = lambda: True
    assert health.background_status()["billing"] == "ok"
    health.background_workers["billing"] = lambda: False
    assert health.background_status()["billing"] == "unavailable"
    monkeypatch.setattr(health.settings, "billing_worker_embedded", False)
    assert health.background_status()["billing"] == "disabled"


def test_worker_recovers_after_a_dead_process(commerce):  # noqa: F811
    client, sessions, _, fake, _ = commerce
    bind = sessions.kw["bind"]
    schema = bind.get_execution_options()["schema_translate_map"][None]
    assert re.fullmatch(r"test_media_[0-9a-f]{32}", schema)
    if bind.url.host not in {"localhost", "127.0.0.1", "::1"}:
        pytest.skip("Only run a worker process with a loopback test database")
    url = bind.url.update_query_dict({"options": f"-csearch_path={schema}"})
    probe = create_engine(url)
    try:
        with probe.connect() as conn:
            assert conn.scalar(text("select current_schema()")) == schema
    finally:
        probe.dispose()
    env = {
        **os.environ,
        "DATABASE_URL": url.render_as_string(hide_password=False),
        "APP_ENV": "test",
        "BILLING_WORKER_EMBEDDED": "false",
        "CREDENTIALS_FERNET_KEY": "",
    }
    args = [sys.executable, "-m", "app.modules.billing.worker"]
    pack, channel = setup_sales(client)
    order = checkout(client, pack, channel)
    oid = uuid.UUID(order["id"])
    with sessions() as db:
        orders.confirm_payment(
            db,
            uuid.UUID(channel["id"]),
            PaymentEvidence(
                order_id=order["id"],
                provider_order_id="session-" + order["id"],
                payment_id="intent-" + order["id"],
                state="paid",
                currency=order["currency"],
                amount_minor=order["amount_minor"],
            ),
        )
        yesterday = orders.now() - timedelta(days=1)
        db.add(
            BillingRecovery(
                id=1,
                token=uuid.uuid4(),
                lease_until=yesterday,
                heartbeat_at=yesterday,
            )
        )
        db.commit()
    assert not read_wallet(client)["available"]
    assert subprocess.run(args + ["--health"], cwd=ROOT, env=env, timeout=40).returncode == 1
    process = subprocess.Popen(args, cwd=ROOT, env=env)
    try:
        deadline = time.monotonic() + 50
        while time.monotonic() < deadline:
            assert process.poll() is None
            with sessions() as db:
                state = db.get(BillingRecovery, 1)
                if (
                    state.finished_at
                    and state.audited_through == yesterday.date()
                    and db.get(BillingOrder, oid).status == "completed"
                ):
                    break
            time.sleep(0.25)
        else:
            pytest.fail("Independent worker did not complete recovery and daily audit")
        subprocess.run(args + ["--health"], cwd=ROOT, env=env, check=True, timeout=40)
    finally:
        if process.poll() is None:
            process.terminate()
        try:
            process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
    assert notify(client, channel, order).status_code == 204
    assert read_wallet(client)["available"] == pack["credits"]
    assert not fake.queried
    with sessions() as db:
        assert (
            len(list(db.scalars(select(CreditEntry).where(CreditEntry.reference_id == oid)))) == 1
        )
