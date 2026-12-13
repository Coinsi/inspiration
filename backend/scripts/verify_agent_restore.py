"""Offline disaster drill for a quiesced, reconciled backup of synthetic media jobs.

Run from backend with python scripts/verify_agent_restore.py [--postgres-history].
Both source and destination are disposable. No user-provided dump, URL, credential,
storage path or Temporal namespace is accepted. Only the fake provider ledger and
the backup survive the source process. An older snapshot without a matching
provider ledger must not be used to resume paid work.
"""

import argparse
import asyncio
import hashlib
import json
import multiprocessing
import os
import re
import subprocess
import sys
import time
import uuid
from collections import Counter
from contextlib import ExitStack, chdir
from pathlib import Path
from tempfile import TemporaryDirectory

from cryptography.fernet import Fernet
from sqlalchemy import select

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts import verify_workflow_recovery as drill  # noqa: E402

USERS = 3
SHOTS = 5


def inventory():
    """Only stable control fields and identifiers, never credentials or prompts."""
    from app.core.database import SessionLocal
    from app.models.billing import CreditAccount as Account
    from app.models.billing import CreditEntry as Entry
    from app.models.billing import CreditReservation as Hold
    from app.models.generation import Generation as Output
    from app.models.generation import GenerationJob as Job
    from app.models.harness import ProductionRun as Run
    from app.models.harness import ProductionTask as Task
    from app.models.storage import Blob

    with SessionLocal() as db:
        def rows(*columns):
            return [tuple(r) for r in db.execute(select(*columns).order_by(columns[0]))]

        return {
            "runs": rows(Run.id, Run.status, Run.temporal_target, Run.event_sequence, Run.revision),
            "tasks": rows(Task.id, Task.status, Task.attempts, Task.lease_token),
            "handles": rows(Job.id, Job.external_job_id, Job.created_by),
            "jobs": rows(Job.id, Job.status, Job.estimated_cost, Job.actual_cost),
            "outputs": rows(Output.id, Output.job_id),
            "accounts": rows(Account.user_id, Account.available, Account.reserved),
            "entries": rows(Entry.id, Entry.kind, Entry.reference_id, Entry.user_id),
            "reservations": rows(Hold.job_id, Hold.user_id, Hold.status, Hold.settled_units),
            "blobs": rows(Blob.hash, Blob.size_bytes),
        }


def fingerprint(state):
    return hashlib.sha256(json.dumps(state, default=str, sort_keys=True).encode()).hexdigest()


def reconcile(state, posts):
    """The simulator has a complete ledger independent of PostgreSQL and Redis."""
    handles = Counter(h for _, h, _ in state["handles"])
    if not handles or handles != posts or not all(handles) or set(handles.values()) != {1}:
        raise RuntimeError("Provider ledger and backup disagree. Do not start workers.")


def posts():
    return Counter(p.read_text() for p in Path.cwd().glob("post-*"))


def check_container(cid):
    label = drill.docker("inspect", "-f", '{{index .Config.Labels "inspiration.test"}}', cid)
    if label != "workflow-recovery":
        raise ValueError("Expected a new workflow drill container")


def capture(root, sql_history, sender):
    with TemporaryDirectory(dir=root) as storage, ExitStack() as stack:
        drill.temporal_server(stack, postgres=sql_history)
        services = {}
        outage, _ = drill.infrastructure(stack, services=services)
        pg = services["postgres"]
        check_container(pg)
        os.environ["FS_STORAGE_DIR"] = storage
        from app import maintenance

        stack.callback(maintenance.engine.dispose)
        drill.interrupt(
            USERS, SHOTS, outage, temporal=True, extended_outage=False, shared_project=True,
            schedulers=2,
        )
        # interrupt joins every writer. Keep the same exported MVCC snapshot
        # and backup format as the operator CLI, using the source container's
        # own matching pg_dump binary instead of a host installation.

        def export(_program, options, destination):
            with destination.open("xb") as out:
                subprocess.run(
                    ["docker", "exec", pg, "pg_dump", "-U", "postgres", "-d", "postgres", *options],
                    stdout=out, check=True, timeout=180,
                )

        state = inventory()
        reconcile(state, posts())
        assert len(state["handles"]) == USERS * SHOTS
        assert len(state["outputs"]) == 2 and state["blobs"]
        assert Counter(r[2] for r in state["reservations"]) == {
            "settled": 2, "reserved": USERS * SHOTS - 2,
        }
        archive = root / "backup"
        report = maintenance.backup(archive, dump_database=export)
        assert report["status"] == "verified" and report["files"] == len(state["blobs"]) + 1
        assert inventory() == state
        manifest = maintenance.digest(archive / "manifest.json")
        drill.log("Backup verified", report["files"], "files.", len(posts()), "accepted jobs.")
    # Report only after source services, history, queue and object storage are gone.
    sender.send((pg, manifest, fingerprint(state)))
    sender.close()


def source(root, sql_history):
    context = multiprocessing.get_context("spawn")
    receiver, sender = context.Pipe(duplex=False)
    child = context.Process(target=capture, args=(root, sql_history, sender))
    child.start()
    sender.close()
    try:
        child.join()
        if child.exitcode:
            raise RuntimeError(f"Source snapshot failed ({child.exitcode})")
        return receiver.recv()
    finally:
        receiver.close()
        if not child.is_alive():
            child.close()


async def verify_empty():
    from temporalio.service import RPCError

    from app.modules.harness.temporal_worker import connect

    async with asyncio.timeout(90):
        while True:
            try:
                client = await connect()
                histories = [w.id async for w in client.list_workflows()]
                break
            except (RuntimeError, RPCError, OSError):
                await asyncio.sleep(1)
    assert not histories, "Unexpected retained history on a fresh server"


def restore_list(listing):
    schema = re.compile(rb"^\d+;\s+\d+\s+\d+\s+SCHEMA\s+-\s+public\s")
    items = listing.splitlines(keepends=True)
    if sum(bool(schema.match(row)) for row in items) != 1:
        raise RuntimeError("Expected one public schema entry in the drill database archive")
    return b"".join(row for row in items if not schema.match(row))


def restore(archive, source_id, pg, manifest, digest):
    from redis import Redis

    import app.main  # noqa: F401  register mappings
    from app import maintenance
    from app.core.config import settings
    from app.core.database import SessionLocal
    from app.models.harness import ProductionWake
    from app.modules.harness import operations

    check_container(pg)
    assert pg != source_id
    with Redis.from_url(settings.redis_url) as broker:
        assert broker.dbsize() == 0
    assert maintenance.digest(archive / "manifest.json") == manifest
    report = maintenance.verify(archive)
    assert report["status"] == "verified" and report["media_included"]
    assert drill.docker(
        "exec", pg, "psql", "-U", "postgres", "-Atc",
        "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'",
    ) == "0"
    # Selecting a schema in pg_dump includes CREATE SCHEMA public even
    # though initdb already supplied it. Keep every other archive entry.
    drill.docker("exec", pg, "psql", "-U", "postgres", "-c", "CREATE EXTENSION pgcrypto")
    with (archive / "database.dump").open("rb") as dump:
        listing = subprocess.check_output(
            ["docker", "exec", "-i", pg, "pg_restore", "--list"], stdin=dump, timeout=60,
        )
        toc = restore_list(listing)
        subprocess.run(
            ["docker", "exec", "-i", pg, "tee", "/tmp/drill.toc"],
            input=toc, stdout=subprocess.DEVNULL, check=True, timeout=60,
        )
        dump.seek(0)
        subprocess.run(
            ["docker", "exec", "-i", pg, "pg_restore", "-U", "postgres", "-d", "postgres",
             "--use-list", "/tmp/drill.toc", "--single-transaction", "--no-owner", "--no-acl"],
            stdin=dump, check=True, timeout=180,
        )
    before = inventory()
    assert fingerprint(before) == digest
    assert maintenance.restore_objects(archive)["objects"] == len(before["blobs"])
    assert maintenance.audit_storage()["problems"] == []
    reconcile(before, posts())
    assert len(before["runs"]) == USERS
    assert all(row[2] == settings.temporal_target for row in before["runs"])
    asyncio.run(verify_empty())
    drill.log("Restored business data, verified CAS. New Redis and Temporal are empty.")
    run_ids = [row[0] for row in before["runs"]]
    with SessionLocal() as db:
        dry = operations.redrive_many(db, run_ids)
        assert all(item["signal"] == "dry_run" for item in dry)
    for _ in range(2):
        with SessionLocal.begin() as db:
            results = operations.redrive_many(db, run_ids, apply=True)
            assert all(item["signal"] == "queued" for item in results)
    with SessionLocal() as db:
        assert set(db.scalars(select(ProductionWake.run_id))) == set(run_ids)
    assert inventory() == before
    drill.log("Two operator redrives coalesced into", USERS, "signals. Business state intact.")
    return before


def run(root, sql_history):
    old_pg, manifest, digest = source(root, sql_history)
    started = time.monotonic()
    drill.log("Source offline, including all old history and storage.")
    with ExitStack() as stack:
        restart = drill.temporal_server(stack, postgres=sql_history)
        services = {}
        _, crash = drill.infrastructure(stack, services=services)
        from app import maintenance

        stack.callback(maintenance.engine.dispose)
        before = restore(root / "backup", old_pg, services["postgres"], manifest, digest)
        drill.recover(
            USERS, SHOTS, crash, outage=started, restart=restart, shared_project=True, schedulers=2,
        )
        after = inventory()
        reconcile(after, posts())
        assert before["handles"] == after["handles"]
        for key in ("outputs", "entries", "blobs"):
            assert set(before[key]) <= set(after[key])
        assert maintenance.audit_storage()["problems"] == []
    drill.log("PASS original handles, output IDs, balances, ledger entries and media verified")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--postgres-history", action="store_true")
    args = parser.parse_args()
    if not __debug__:
        parser.error("Run with assertions enabled")
    os.environ.update(
        APP_ENV="dev",
        TEMPORAL_CLUSTER_ID="restore-drill-" + uuid.uuid4().hex,
        CREDENTIALS_FERNET_KEY=Fernet.generate_key().decode(),
        E2B_ENABLED="false",
        E2B_API_KEY="",
        LLM_API_KEY="",
        LITELLM_LOCAL_MODEL_COST_MAP="True",
    )
    with TemporaryDirectory() as directory:
        root = Path(directory).resolve()
        provider = root / "provider"
        provider.mkdir()
        with chdir(provider):
            run(root, args.postgres_history)
