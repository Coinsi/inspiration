"""Opt-in compiled UI + real HTTP + isolated PostgreSQL. Only the gateway is fake.

Build frontend/dist and set TEST_BILLING_BROWSER=1, TEST_DATABASE_URL and
optionally PLAYWRIGHT_MODULE. No provider account or payment keys required.
"""

import json
import os
import socket
import subprocess
import threading
import time
import uuid

import pytest
import uvicorn
from sqlalchemy import select

from app.core.security import create_access_token
from app.models.billing import BillingOrder, BillingRefund, CreditAccount, MembershipTerm
from app.models.identity import User
from app.modules.billing import worker
from tests.test_billing_orders import commerce, endpoint, plan_payload, studio  # noqa: F401
from tests.test_writing_browser import FRONTEND, preview

pytestmark = pytest.mark.skipif(
    os.getenv("TEST_BILLING_BROWSER") != "1",
    reason="Set TEST_BILLING_BROWSER=1 after building frontend",
)


def store(client):
    base = "/admin/billing/"
    channel = endpoint(
        client,
        "POST",
        base + "providers",
        {
            "name": "Stripe",
            "kind": "stripe",
            "currency": "cny",
            "config": {"secret_key": "sk_test_fixture", "webhook_secret": "whsec_fixture"},
        },
    )
    for idx, (name, description, amount, credits, feature) in enumerate(
        [
            ("入门", "尝试一个创意", 1900, 20000, "角色设计与试稿"),
            ("创作", "持续打磨个人作品", 4900, 65000, "角色、场景与分镜探索"),
            ("专业", "高频制作系列短片", 12900, 200000, "多镜头与视频制作"),
            ("工作室", "为长篇项目储备额度", 32900, 600000, "多项目并行创作"),
        ]
    ):
        data = plan_payload(
            name=name,
            description=description,
            amount_minor=amount,
            original_amount_minor=None,
            credits=credits,
            sort_order=idx,
            features=[feature, "可另购永久积分包"],
        )
        monthly = endpoint(client, "POST", base + "plans", data)
        endpoint(
            client,
            "POST",
            base + "plans",
            {
                **data,
                "duration": 12,
                "amount_minor": amount * 10,
                "credits": credits * 12,
                "monthly_plan_id": monthly["id"],
            },
        )
    for name, price, credits in [
        ("灵感补给", 1200, 10000),
        ("短片创作", 5000, 50000),
        ("长篇制作", 16800, 200000),
    ]:
        endpoint(
            client,
            "POST",
            base + "packs",
            {
                "name": name,
                "currency": "cny",
                "amount_minor": price,
                "credits": credits,
            },
        )
    endpoint(
        client,
        "PATCH",
        base + "settings",
        {
            "enabled": True,
            "payment_required": False,
            "public_origin": "https://example.test",
            "checkout_minutes": 60,
        },
    )
    return channel["id"]


def test_checkout_and_operations(commerce, tmp_path):  # noqa: F811
    client, sessions, _, fake, _ = commerce
    provider = store(client)
    fake.refund_status = "succeeded"
    with sessions() as db:
        buyer = User(username="creator", email="creator@example.com", display_name="创作者")
        db.add(buyer)
        db.flush()
        buyer_id = buyer.id
        db.commit()
    worker.reconcile_once(daily=True)
    sock = socket.socket()
    for port in range(42200, 42300):
        try:
            sock.bind(("127.0.0.1", port))
            break
        except OSError:
            continue
    else:
        sock.close()
        pytest.fail("No free local billing preview port")
    server = uvicorn.Server(
        uvicorn.Config(
            preview(),
            lifespan="off",
            ws="none",
            log_level="error",
            access_log=False,
        )
    )
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    session = tmp_path / "billing.json"
    try:
        for _ in range(100):
            if server.started:
                break
            time.sleep(0.05)
        assert server.started, "Local preview did not start"
        session.write_text(
            json.dumps(
                dict(
                    base=f"http://127.0.0.1:{port}",
                    admin=client.headers["Authorization"].split()[-1],
                    buyer=create_access_token(str(buyer_id)),
                    provider=provider,
                )
            ),
            encoding="utf8",
        )
        subprocess.run(
            ["node", "tests/billing-live.mjs"],
            timeout=180,
            check=True,
            cwd=FRONTEND,
            env={**os.environ, "BILLING_TEST_SESSION": str(session)},
        )
    finally:
        session.unlink(missing_ok=True)
        server.should_exit = True
        thread.join(timeout=8)
        sock.close()
    assert len(fake.created) == 1 and len(fake.refunded) == 1
    with sessions() as db:
        order = db.get(BillingOrder, uuid.UUID(str(fake.created[0])))
        assert order.user_id == buyer_id and order.refunded_minor == order.amount_minor == 4900
        assert db.scalar(select(BillingRefund)).status == "succeeded"
        assert db.scalar(select(MembershipTerm)).status == "refunded"
        account = db.get(CreditAccount, buyer_id)
        assert not account or account.available == account.reserved == 0
