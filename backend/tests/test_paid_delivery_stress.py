"""Concurrent paid video generation through the real router, outbox and credit ledger."""

# ruff: noqa: F811
import hashlib
import io
import os
import struct
import urllib.request
import uuid
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from threading import Barrier, Lock
from time import perf_counter

from sqlalchemy import select

from app.adapters.generation.provider_media import MuseVideo
from app.core.errors import ProviderError
from app.core.security import create_access_token
from app.models.billing import BillingSettings, CreditAccount, CreditEntry, CreditReservation
from app.models.engineering import EngineeringDelivery
from app.models.generation import Generation, GenerationJob
from app.models.identity import Membership, User
from app.modules.billing import wallet
from app.modules.engineering import delivery
from app.modules.generation import jobs
from app.modules.generation.model_routing import SubmissionRejected, retry_allowed
from tests.test_creative_models import group
from tests.test_generation_receipt_recovery import non_eager
from tests.test_media_workflow import changing_video, studio  # noqa: F401
from tests.test_model_channels import add
from tests.test_platform_models import ROOT, admin

USERS = int(os.environ.get("PAID_DELIVERY_STRESS_USERS", "6"))
# Exact final charges in 1/100 of a point. None means the POST outcome is unresolved.
CHARGES = {
    "download": 125,
    "fallback": 50,
    "timeout": 125,
    "lost": 125,
    "failed": 0,
    "cancel": 0,
    "unknown": None,
}
BALANCE, RESERVE = 2000, 125


class WorkerExit(BaseException):
    """Leave the poll lease behind, outside normal provider error handling."""


def setup_platform(client, sessions, ids):
    admin(sessions, ids)
    profiles = []
    for name, price in (("primary", "1.25"), ("secondary", "0.50")):
        response = client.post(
            ROOT + "/model-channels",
            json={
                "name": name,
                "endpoint": f"https://{name}.invalid/v1",
                "token": "offline-fixture",
                "provider_template_id": "muse",
            },
        )
        assert response.status_code == 200, response.text
        profiles.append(
            add(
                client,
                ROOT,
                response.json()["id"],
                model="muse-video",
                modality="video",
                protocol="muse_video",
                price={"mode": "per_request", "amount": price},
            )
        )
    model = group(client, ROOT, profiles, modality="video", name="paid stress")
    with sessions() as db:
        db.add(BillingSettings(id=1, payment_required=True))
        users = [
            User(
                username=f"video{i}",
                email=f"video{i}@example.com",
                password_hash="unused",
                display_name=f"Video {i}",
            )
            for i in range(USERS)
        ]
        db.add_all(users)
        db.flush()
        owners = [user.id for user in users]
        for uid in owners:
            db.add(Membership(project_id=ids["project"], user_id=uid, role="admin"))
            wallet.change(
                db, uid, "test_funding", uuid.uuid4(), available=BALANCE, grant_available=300
            )
        db.commit()
    return model["provider_name"], owners


class OfflineVideo:
    """Only replace upstream transport. Route choice, parsing and media checks still run."""

    def __init__(self, video):
        self.video = video
        self.posts, self.polls, self.downloads = Counter(), Counter(), Counter()
        self.lock = Lock()
        self.overlap = Barrier(4, timeout=60)

    def request(self, adapter, method, path, **kwargs):
        channel = "secondary" if "secondary.invalid" in adapter.endpoint else "primary"
        if method == "POST":
            handle = dict(kwargs["files"])["prompt"][1]
            with self.lock:
                self.posts[handle, channel] += 1
                first_wave = self.posts.total() <= self.overlap.parties
            if first_wave:
                self.overlap.wait()  # Verify overlapping submissions without timing assertions.
            if handle.endswith("-fallback") and channel == "primary":
                raise SubmissionRejected.for_status("definitely refused", 429)
            if handle.endswith("-unknown"):
                raise TimeoutError("POST sent but response was lost")
            return {"id": handle}
        assert method == "GET"
        handle = path.rsplit("/", 1)[-1]
        with self.lock:
            self.polls[handle, channel] += 1
            attempt = self.polls[handle, channel]
        if attempt == 1:
            if handle.endswith("-lost"):
                raise WorkerExit()
            if handle.endswith("-timeout"):
                raise ProviderError("temporary GET failure")
            if handle.endswith("-failed"):
                return {"status": "failed"}
            return {"status": "queued"}
        return {"status": "completed", "url": f"https://media.invalid/{handle}"}

    def payload(self, handle):
        # A harmless MP4 free box distinguishes each fixture, exposing cross-user mixups.
        tag = handle.encode()
        return self.video + struct.pack(">I4s", len(tag) + 8, b"free") + tag

    def download(self, url, timeout):
        assert url.startswith("https://media.invalid/")
        handle = url.rsplit("/", 1)[-1]
        with self.lock:
            self.downloads[handle] += 1
            if handle.endswith("-download") and self.downloads[handle] == 1:
                raise TimeoutError("GET interrupted during download")
        return io.BytesIO(self.payload(handle))


def verify_results(db, assigned, provider):
    by_id = {job.id: job for job in db.scalars(select(GenerationJob))}
    holds = {row.job_id: row for row in db.scalars(select(CreditReservation))}
    deliveries = {row.job_id: row for row in db.scalars(select(EngineeringDelivery))}
    outputs = list(db.scalars(select(Generation)))
    by_job = {item.job_id: item for item in outputs}
    assert len(outputs) == len(by_job) == USERS * 4
    assert set(assigned.values()) == by_id.keys() == holds.keys() == deliveries.keys()
    entries = list(db.scalars(select(CreditEntry)))
    ledger = {(item.reference_id, item.kind): item for item in entries}
    # Per user: one funding, seven holds, and six final entries.
    assert len(ledger) == len(entries) == USERS * 14
    expected_posts, expected_polls, expected_downloads = Counter(), Counter(), Counter()
    for (uid, case), jid in assigned.items():
        job, hold, row = by_id[jid], holds[jid], deliveries[jid]
        handle, charge = f"{uid.hex}-{case}", CHARGES[case]
        assert job.created_by == hold.user_id == uid
        assert hold.units == RESERVE
        assert row.state == "acknowledged" and not row.lease_token
        reserved = ledger[jid, "generation_reserve"]
        assert (reserved.user_id, reserved.available_delta, reserved.reserved_delta) == (
            uid,
            -RESERVE,
            RESERVE,
        )
        assert reserved.grant_reserved_delta == hold.grant_units
        assert reserved.grant_available_delta == -hold.grant_units
        if case != "cancel":
            expected_posts[handle, "primary"] += 1
        if case == "fallback":
            expected_posts[handle, "secondary"] += 1
        if case not in {"unknown", "cancel"}:
            assert job.external_job_id == handle
            channel = "secondary" if case == "fallback" else "primary"
            expected_polls[handle, channel] = {"download": 3, "failed": 1}.get(case, 2)
        if charge:
            assert job.status == "succeeded", (case, job.status, job.error)
            assert job.actual_cost * 100 == charge
            assert hold.status == "settled" and hold.settled_units == charge
            assert by_job[jid].target_id == job.target_id
            digest = hashlib.sha256(provider.payload(handle)).hexdigest()
            assert by_job[jid].output_blob_hash == digest
            expected_downloads[handle] = 2 if case == "download" else 1
        else:
            assert jid not in by_job
            assert job.status == ("canceled" if case == "cancel" else "failed")
        if charge is None:
            assert job.routing_state["phase"] == "submission_unknown"
            assert not job.external_job_id and not retry_allowed(job)
            assert hold.status == "reserved" and hold.settled_units is None
            assert (jid, "generation_release") not in ledger
            assert (jid, "generation_settle") not in ledger
            continue
        if not charge:
            assert hold.status == "released"
        final = ledger[jid, "generation_settle" if charge else "generation_release"]
        assert (final.user_id, final.available_delta, final.reserved_delta) == (
            uid,
            RESERVE - charge,
            -RESERVE,
        )
        assert final.grant_reserved_delta == -hold.grant_units
        assert final.grant_available_delta == max(0, hold.grant_units - charge)
    assert provider.posts == expected_posts
    assert provider.polls == expected_polls
    assert provider.downloads == expected_downloads
    balances = defaultdict(Counter)
    fields = ("available", "reserved", "grant_available", "grant_reserved")
    for entry in entries:
        for field in fields:
            balances[entry.user_id][field] += getattr(entry, field + "_delta")
    accounts = db.scalars(select(CreditAccount).where(CreditAccount.user_id.in_(balances))).all()
    assert len(accounts) == USERS
    for account in accounts:
        assert (account.available, account.reserved) == (
            BALANCE - sum(amount or 0 for amount in CHARGES.values()) - RESERVE,
            RESERVE,
        )
        for field in fields:
            assert getattr(account, field) == balances[account.user_id][field]


def test_paid_video_delivery_under_concurrent_faults(studio, changing_video, monkeypatch):
    assert USERS > 0
    client, sessions, ids = non_eager(studio, monkeypatch)
    provider = OfflineVideo(changing_video)
    monkeypatch.setattr(
        MuseVideo, "_request", lambda adapter, *a, **kw: provider.request(adapter, *a, **kw)
    )
    monkeypatch.setattr(urllib.request, "urlopen", provider.download)
    model, owners = setup_platform(client, sessions, ids)
    headers = {uid: {"Authorization": "Bearer " + create_access_token(str(uid))} for uid in owners}
    # Different users may choose the same client request key in a shared project.
    keys = {case: str(uuid.uuid4()) for case in CHARGES}
    root = f"/api/v1/projects/{ids['project']}"
    published = []

    class Clock(datetime):
        instant = datetime.now(UTC)

        @classmethod
        def now(cls, tz=None):
            return cls.instant

    monkeypatch.setattr(delivery, "datetime", Clock)
    monkeypatch.setattr(
        delivery,
        "publish",
        lambda job, receipt_only=False: published.append((job.id, receipt_only)),
    )

    def create(pair):
        uid, case = pair
        response = client.post(
            root + "/workbench/generate",
            headers=headers[uid],
            json={
                "provider": model,
                "request_type": "video",
                "request_key": keys[case],
                "prompt_override": f"{uid.hex}-{case}",
            },
        )
        assert response.status_code == 200, response.text
        return uuid.UUID(response.json()["id"])

    def execute(message):
        jid, receipt = message
        with sessions() as db:
            try:
                jobs.execute(db, jid, receipt_only=receipt)
            except WorkerExit:
                return jid

    def deliver(pool, cases, receipt):
        published.clear()
        delivery.pump(limit=len(assigned))
        expected = {(jid, receipt) for (_, case), jid in assigned.items() if case in cases}
        assert set(published) == expected and len(published) == len(expected)
        # No broker acknowledgement, so every message is replayed.
        duplicates = [message for message in published for _ in range(2)]
        return [jid for jid in pool.map(execute, duplicates) if jid]

    start = perf_counter()
    pairs = [(uid, case) for case in CHARGES for uid in owners]
    with ThreadPoolExecutor(max_workers=8) as pool:
        submissions = [pair for pair in pairs for _ in range(2)]
        submitted = list(pool.map(create, submissions))
        assert submitted[::2] == submitted[1::2]
        assigned = dict(zip(pairs, submitted[::2], strict=True))
        assert len(set(assigned.values())) == len(pairs)
        queued = perf_counter()
        with sessions() as db:
            balances = db.scalars(
                select(CreditAccount.reserved).where(CreditAccount.user_id.in_(owners))
            ).all()
            assert balances == [RESERVE * len(CHARGES)] * USERS
        for uid in owners:
            jid = assigned[uid, "cancel"]
            response = client.post(f"{root}/jobs/{jid}/cancel", headers=headers[uid])
            assert response.status_code == 200, response.text
        active = set(CHARGES) - {"cancel"}
        assert not deliver(pool, active, False)
        assert not provider.polls
        active.remove("unknown")
        crashed = deliver(pool, active, True)
        assert Counter(crashed) == Counter(assigned[uid, "lost"] for uid in owners)
        assert not delivery.pump(limit=len(pairs))
        Clock.instant += timedelta(minutes=6)
        assert sum(pool.map(delivery.recover_expired, [len(pairs)] * 2)) == USERS
        assert not deliver(pool, active - {"failed"}, True)
        Clock.instant += timedelta(minutes=6)
        assert not deliver(pool, {"download"}, True)
        for uid in owners:
            jid = assigned[uid, "unknown"]
            assert client.post(f"{root}/jobs/{jid}/retry", headers=headers[uid]).status_code == 409
        assert not delivery.pump(limit=len(pairs))
    with sessions() as db:
        verify_results(db, assigned, provider)
    print(
        f"users={USERS} workers=8 requests={len(submissions)} jobs={len(assigned)} "
        f"POST={provider.posts.total()} GET={provider.polls.total()} "
        f"downloads={provider.downloads.total()} queue_time={queued - start:.2f}s "
        f"elapsed={perf_counter() - start:.2f}s"
    )
