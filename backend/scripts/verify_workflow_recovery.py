"""Opt-in crash drill using isolated Docker containers, test extras and FFmpeg.
From backend run python scripts/verify_workflow_recovery.py --users 4 --shots 9.
Add --temporal for a real, isolated Temporal server. --soak-seconds staggers
mock upstream receipts over wall time, through worker restarts and rollovers.
--postgres-history uses Temporal Server with a PostgreSQL volume, replacing both on restart.
--restart-rounds N restarts the full stack N more times while jobs are pending.
--extended-outage simulates ten successive read failures for one accepted video.
--shared-project makes all owners work in one project with separate wallets.
--schedulers 2 runs competing workflow and delivery pumps after the crash.
"""

import argparse
import hashlib
import multiprocessing
import os
import socket
import subprocess
import sys
import time
import urllib.request
import uuid
from collections import Counter
from contextlib import ExitStack, chdir
from pathlib import Path
from tempfile import TemporaryDirectory

from sqlalchemy import func, select

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))
START = time.monotonic()
FUNDING = 100_000
PRICE = 125


def log(*args):
    print(f"[{time.monotonic() - START:6.1f}s]", *args, flush=True)


def docker(*args):
    # Keep disposable credentials out of Windows process arguments, timeout
    # exceptions and failed command traces. Only the child CLI receives them.
    command = list(args)
    env = os.environ.copy()
    if command[0] == "run":
        for i, option in enumerate(command[:-1]):
            if option in {"-e", "--env"} and "=" in command[i + 1]:
                key, _, value = command[i + 1].partition("=")
                command[i + 1] = key
                env[key] = value
    return subprocess.check_output(
        ["docker", *command],
        text=True,
        env=env,
        # Container startup and teardown can both stall on a busy Docker Desktop VM.
        timeout=240 if args[0] in {"run", "rm"} else 60,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ).strip()


def local_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def _container_id(value):
    return len(value) == 64 and all(c in "0123456789abcdef" for c in value)


def _cancel_launch(token):
    # Docker Desktop can create a container without returning its ID to the CLI.
    # Never remove a container on a guessed name, port, image or shared label.
    try:
        found = docker(
            "ps", "--all", "--no-trunc", "--quiet",
            "--filter", "label=inspiration.test=workflow-recovery",
            "--filter", f"label=inspiration.launch={token}",
        )
        if _container_id(found):
            docker("rm", "-fv", found)
        elif found:
            log("Ambiguous test container launch. Inspect label inspiration.launch=" + token)
    except (OSError, subprocess.SubprocessError):
        log("Could not check test container launch. Inspect label inspiration.launch=" + token)


def container(stack, port, *args):
    # Fixed local binding so clients can reconnect across docker kill/start.
    host_port = local_port()
    token = uuid.uuid4().hex
    try:
        cid = docker(
            "run",
            "--pull=never",
            "-d",
            "-p",
            f"127.0.0.1:{host_port}:{port}",
            "--label",
            "inspiration.test=workflow-recovery",
            "--label",
            f"inspiration.launch={token}",
            *args,
        )
        if not _container_id(cid):
            raise RuntimeError("Unexpected docker run output")
    except (OSError, subprocess.SubprocessError, RuntimeError):
        _cancel_launch(token)
        raise
    stack.callback(docker, "rm", "-fv", cid)
    return cid, host_port


def wait_for(description, ready, timeout=150, processes=(), *, interval=0.3):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for child in processes:
            if not child.is_alive():
                raise RuntimeError(f"{child.name} exited with {child.exitcode}")
        if ready():
            return
        time.sleep(interval)
    raise TimeoutError(description)


def temporal_server(stack, *, postgres=False):
    if postgres:
        from scripts.verify_agent_containers import docker as engine
        from scripts.verify_agent_containers import postgres_history

        # A fully internal Docker network cannot publish to localhost. Disable
        # IP masquerading on this dedicated bridge. The DB remains internal.
        network = "inspiration-history-" + uuid.uuid4().hex[:12]
        engine(
            "network", "create", "--driver", "bridge",
            "--opt", "com.docker.network.bridge.enable_ip_masquerade=false", network,
        )
        stack.callback(engine, "network", "rm", network)
        port = local_port()
        restart = postgres_history(stack, network, host_port=port)
    else:
        port, restart = temporal_dev(stack)
    os.environ.update(
        PRODUCTION_ORCHESTRATOR="temporal",
        TEMPORAL_ADDRESS=f"127.0.0.1:{port}",
        TEMPORAL_NAMESPACE="inspiration-local" if postgres else "default",
        TEMPORAL_TLS="false",
        TEMPORAL_API_KEY="",
        TEMPORAL_TASK_QUEUE="inspiration-drill",
    )
    return restart


def temporal_dev(stack):
    cid, port = container(
        stack,
        7233,
        "temporalio/temporal:1.10.2",
        "server",
        "start-dev",
        "--headless",
        "--ip",
        "0.0.0.0",
        "--db-filename",
        "/tmp/temporal.db",
    )

    def restart():
        docker("restart", "-t", "2", cid)
        log("Restarted Temporal on persisted history")

    return port, restart


def infrastructure(stack, *, services=None):
    import psycopg
    from redis import Redis, RedisError

    password = uuid.uuid4().hex
    pg, db_port = container(
        stack, 5432, "-e", f"POSTGRES_PASSWORD={password}", "pgvector/pgvector:pg16"
    )
    broker, redis_port = container(
        stack,
        6379,
        "redis:7.4.2-alpine",
        "redis-server",
        "--save",
        "",
        "--appendonly",
        "no",
    )
    if services is not None:
        services.update(postgres=pg, redis=broker)
    dsn = f"postgresql://postgres:{password}@127.0.0.1:{db_port}/postgres"
    # Celery gives its own environment variables precedence over the app's
    # broker/backend settings. Do not inherit another deployment's clients.
    for name in (
        "CELERY_BROKER_URL", "CELERY_BROKER_READ_URL", "CELERY_BROKER_WRITE_URL",
        "CELERY_RESULT_BACKEND", "CELERY_CONFIG_MODULE",
    ):
        os.environ.pop(name, None)
    os.environ.update(
        APP_ENV="dev", NO_PROXY="127.0.0.1,localhost",
        LLM_API_KEY="", E2B_ENABLED="false", E2B_API_KEY="",
        DATABASE_URL=dsn.replace("postgresql:", "postgresql+psycopg:"),
        REDIS_URL=f"redis://127.0.0.1:{redis_port}/0",
        GENERATION_EXECUTOR="celery",
        CELERY_EAGER="false",
        ENABLE_PGVECTOR="false",
        STORAGE_BACKEND="fs",
        FS_STORAGE_DIR=str(Path.cwd() / "storage"),
        SECRET_KEY=uuid.uuid4().hex,
        LITELLM_LOCAL_MODEL_COST_MAP="True",
    )
    redis = Redis(host="127.0.0.1", port=redis_port, socket_connect_timeout=1, socket_timeout=2)
    stack.callback(redis.close)

    def ready():
        try:
            with psycopg.connect(dsn, connect_timeout=2) as db:
                return db.execute("SELECT 1").fetchone() == (1,) and redis.ping()
        except (psycopg.Error, RedisError):
            return False

    wait_for("isolated services", ready)

    def crash(*, require_queued=True):
        queued = redis.llen("celery")
        if require_queued:
            assert queued > 0, "No queued messages to lose"
        docker("kill", pg, broker)
        for cid in (pg, broker):
            assert docker("inspect", "-f", "{{.State.Running}}", cid) == "false"
        docker("start", pg, broker)
        wait_for("service restart", ready)
        assert redis.dbsize() == 0
        log(f"Restarted PostgreSQL and Redis. Lost {queued} queued Celery messages.")

    def broker_outage(batch):
        from app.core.database import SessionLocal
        from app.models.engineering import EngineeringDelivery
        from app.modules.engineering import delivery

        docker("kill", broker)
        began = time.monotonic()
        assert delivery.pump(limit=batch) == batch
        elapsed = time.monotonic() - began
        with SessionLocal() as db:
            rows = db.scalars(select(EngineeringDelivery)).all()
            assert len(rows) == batch
            assert all(r.state == "pending" and r.last_error and r.attempts == 1 for r in rows)
        log(f"Broker offline. {batch} deliveries deferred in {elapsed:.2f}s.")
        assert elapsed < 10, "Publisher blocked on broker or result backend reconnects"
        docker("start", broker)
        wait_for("broker restart", ready)

        # Respect the database backoff instead of advancing the clock.
        def due():
            with SessionLocal() as db:
                return db.scalar(
                    select(func.max(EngineeringDelivery.next_attempt_at) <= func.now())
                )

        wait_for("redelivery", due)
        # No consumers or other writers are active on this fresh broker.
        opened = redis.info("stats")["total_connections_received"]
        assert delivery.pump(limit=batch) == batch
        delta = redis.info("stats")["total_connections_received"] - opened
        assert redis.llen("celery") == batch
        assert 0 < delta <= 4, "Publisher should reuse its broker connection across the batch"
        log("Batch published", batch, "messages over", delta, "new Redis connections")

    return broker_outage, crash


def seed(users, shots, *, temporal=False, extended=False, shared_project=False):
    from alembic.config import Config
    from fastapi.testclient import TestClient

    from alembic import command
    from app.core.database import SessionLocal
    from app.core.security import create_access_token
    from app.main import app
    from app.models.billing import BillingSettings
    from app.models.identity import Membership, Project, User
    from app.modules.billing import wallet
    from tests.test_creative_models import group
    from tests.test_harness_runtime import plan, seeded
    from tests.test_model_channels import add
    from tests.test_platform_models import ROOT

    config = Config()
    config.set_main_option("script_location", str(BACKEND / "alembic"))
    command.upgrade(config, "head")
    accounts = []
    with SessionLocal() as db:
        db.merge(BillingSettings(id=1, payment_required=True))
        for number in range(users):
            name = f"test{number}"
            user = User(
                username=name,
                email=name + "@example.com",
                password_hash="unused",
                display_name=name,
                is_platform_admin=number == 0,
            )
            db.add(user)
            db.flush()
            if not shared_project or number == 0:
                project = Project(code=name.upper(), name=name, owner_id=user.id)
                db.add(project)
                db.flush()
            role = "artist" if shared_project and number else "admin"
            db.add(Membership(project_id=project.id, user_id=user.id, role=role))
            wallet.change(db, user.id, "test_funding", uuid.uuid4(), available=FUNDING)
            accounts.append({"user": user.id, "project": str(project.id)})
        db.commit()

    # Avoid the ASGI lifespan, services are launched in separate processes.
    client = TestClient(app)
    client.headers["Authorization"] = "Bearer " + create_access_token(str(accounts[0]["user"]))
    channel = client.post(
        ROOT + "/model-channels",
        json={
            "name": "Offline",
            "endpoint": "https://models.invalid/v1",
            "token": "dummy",
            "provider_template_id": "muse",
        },
    )
    assert channel.status_code == 200, channel.text
    profile = add(
        client,
        ROOT,
        channel.json()["id"],
        model="muse-video",
        modality="video",
        protocol="muse_video",
        price={"mode": "per_request", "amount": "1.25"},
    )
    model = group(client, ROOT, [profile], name="Offline video", modality="video")
    client.close()
    keys = [f"shot{i:02d}" for i in range(shots)]
    for i, ids in enumerate(accounts):
        specs = [
            (
                key,
                {
                    "kind": "tool",
                    "tool": "media.generate",
                    "expected_output": "artifact",
                    "arguments": {
                        "prompt": f"Scene {i} {key}",
                        "request_type": "video",
                        "provider": model["provider_name"],
                    },
                },
            )
            for key in keys
        ]
        specs.append(("join", {"dependencies": keys}))
        _, _, run_id = seeded(
            (None, SessionLocal, ids),
            plan(*specs),
            max_parallel=3,
            budget_points=1000,
            effects=["read", "generate"],
        )
        if temporal or extended:
            from app.core.config import settings
            from app.models.harness import ProductionRun
            from app.modules.harness import wake

            with SessionLocal() as db:
                run = db.get(ProductionRun, run_id)
                if extended:
                    run.context = {**run.context, "profile": "extended"}
                if temporal:
                    run.orchestrator = "temporal"
                    run.temporal_target = settings.temporal_target
                    wake.enqueue(db, run)
                db.commit()


def worker(interrupt):
    from app.adapters.generation.provider_media import JsonMedia
    from app.tasks.celery_app import celery_app

    # Keep independent submission records outside the database and broker.
    def upstream(adapter, method, path, **kwargs):
        if method == "POST":
            prompt = dict(kwargs["files"])["prompt"][1]
            handle = hashlib.sha256(prompt.encode()).hexdigest()
            Path(f"post-{uuid.uuid4().hex}").write_text(handle)
            return {"id": handle}
        assert method == "GET"
        handle = path.split("/")[-1]
        if interrupt and len(list(Path.cwd().glob("done-*"))) >= 2:
            Path("interrupt").write_text(handle)
            time.sleep(120)  # parent kills this worker mid-poll
            raise TimeoutError
        if not interrupt and not Path("done-" + handle).exists():
            try:
                Path("timeout-" + handle).touch(exist_ok=False)
            except FileExistsError:
                pass
            else:
                raise TimeoutError
        if Path("unavailable-" + handle).exists():
            # File-backed provider ledger survives all process and database restarts.
            for seq in range(2, 11):
                try:
                    Path(f"outage-{seq}").touch(exist_ok=False)
                except FileExistsError:
                    continue
                raise TimeoutError("Scripted provider read outage")
        finish = Path("release-" + handle)
        if finish.exists() and time.time() < float(finish.read_text()):
            return {"status": "running"}
        Path("done-" + handle).touch()
        return {"status": "completed", "url": "https://media.invalid/sample.mp4"}

    def download(url, timeout):
        assert url == "https://media.invalid/sample.mp4"
        return Path("sample.mp4").open("rb")

    JsonMedia._request = upstream
    urllib.request.urlopen = download
    celery_app.worker_main(
        [
            "worker",
            "--pool=solo",
            "--concurrency=1",
            "--loglevel=WARNING",
            "--without-mingle",
            "--without-gossip",
            "--without-heartbeat",
            f"--hostname=drill-{os.getpid()}@%h",
        ]
    )


def scheduler(shots, deliver, temporal=False):
    import app.main  # noqa: F401  registers production tools
    from app.modules.engineering import delivery
    from app.modules.harness import kernel, runtime

    def join(config, packet, media):
        assert packet["task"]["key"] == "join"
        assert len(packet["dependencies"]) == shots
        assert all(d["result"]["data"]["technical_validated"] for d in packet["dependencies"])
        return {"kind": "finish", "message": "All shots verified."}

    kernel._KERNELS["fixture"] = join
    if not deliver:
        # Hold the original validator once its lease and input were committed.
        from app.modules.harness import validation_stage

        def stall(ticket, sessions, *, deadline):
            Path("validating-" + ticket["task_id"]).touch()
            time.sleep(120)
            raise TimeoutError

        validation_stage.execute_validation = stall
    if deliver:
        delivery.start()
    if temporal:
        import asyncio

        from app.modules.harness.temporal_worker import serve

        asyncio.run(serve())
        return
    runtime.start()
    while True:
        time.sleep(5)


def launch(stack, target, *args):
    child = multiprocessing.get_context("spawn").Process(target=target, args=args)
    child.start()

    def stop():
        if child.is_alive():
            child.kill()
        child.join(10)
        if child.is_alive():
            # A loaded Windows host can take longer to reap a hard-killed
            # process. Never restart the broker or boot another worker until
            # the original has actually exited.
            log("Waiting for process exit after hard kill", child.pid)
            child.join(120)
        if child.is_alive():
            raise RuntimeError(f"Child {child.pid} still alive after hard kill")
        child.close()

    stack.callback(stop)
    return child


def audit(users, shots, shared_project=False):
    from app.core.database import SessionLocal
    from app.models.billing import CreditAccount, CreditEntry, CreditReservation
    from app.models.engineering import EngineeringDelivery
    from app.models.generation import Generation, GenerationJob
    from app.models.harness import ProductionEvent, ProductionRun, ProductionTask

    count = users * shots
    posts = Counter(path.read_text() for path in Path.cwd().glob("post-*"))
    timeouts = len(list(Path.cwd().glob("timeout-*")))
    assert timeouts == count - 2
    assert len(posts) == count and set(posts.values()) == {1}
    with SessionLocal() as db:
        recovered = set(
            db.scalars(
                select(ProductionEvent.payload["task_id"].astext).where(
                    ProductionEvent.kind == "task.safe_recovered"
                )
            )
        )
        stalled = {p.name.removeprefix("validating-") for p in Path.cwd().glob("validating-*")}
        assert stalled and stalled <= recovered, (stalled, recovered)
        jobs = db.scalars(select(GenerationJob)).all()
        owners = {j.id: j.created_by for j in jobs}
        assert len(jobs) == count and all(j.status == "succeeded" for j in jobs)
        assert Counter(j.external_job_id for j in jobs) == posts
        runs = {str(run.id): run for run in db.scalars(select(ProductionRun))}
        assert len({r.project_id for r in runs.values()}) == (1 if shared_project else users)
        assert len({r.created_by for r in runs.values()}) == users
        for job in jobs:
            origin = job.input_snapshot["harness_origin"]
            owner = runs[origin["run_id"]]
            assert owner.created_by == job.created_by and owner.project_id == job.project_id
        assert Counter(owners.values()) == Counter({r.created_by: shots for r in runs.values()})
        assert Counter(db.scalars(select(Generation.job_id))) == Counter(owners.keys())
        assert Counter(db.scalars(select(ProductionTask.status))) == {"succeeded": count + users}
        assert Counter(db.scalars(select(ProductionRun.status))) == {"succeeded": users}
        assert Counter(db.scalars(select(EngineeringDelivery.state))) == {"acknowledged": count}
        reservations = db.scalars(select(CreditReservation)).all()
        assert len(reservations) == count
        assert all(
            r.status == "settled" and r.settled_units == PRICE and r.user_id == owners[r.job_id]
            for r in reservations
        )
        charges = db.scalars(select(CreditEntry).where(CreditEntry.kind == "generation_settle"))
        assert Counter((e.reference_id, e.user_id) for e in charges) == Counter(owners.items())
        accounts = db.scalars(select(CreditAccount)).all()
        assert len(accounts) == users
        assert all((a.available, a.reserved) == (FUNDING - PRICE * shots, 0) for a in accounts)
    log(f"Recovered {len(stalled)} interrupted validations")
    log(f"PASS {users} runs, {count} unique POSTs/outputs/settlements, {timeouts} poll timeouts.")


def task_delays(events, *, threshold=2000):
    """Bounded delay diagnostics. Do not log payloads, errors or worker identities."""
    from temporalio.api.enums.v1 import EventType

    origin = int(1000 * (time.time() - time.monotonic() + START))
    started = None
    last = "START"
    for event in events:
        kind = EventType.Name(event.event_type).removeprefix("EVENT_TYPE_")
        stamp = event.event_time.ToMilliseconds()
        if kind == "WORKFLOW_TASK_STARTED":
            started = stamp
        elif kind in {
            "WORKFLOW_TASK_COMPLETED", "WORKFLOW_TASK_FAILED", "WORKFLOW_TASK_TIMED_OUT",
        }:
            elapsed = stamp - started if started is not None else 0
            if elapsed >= threshold or kind != "WORKFLOW_TASK_COMPLETED":
                yield {
                    "event": event.event_id, "outcome": kind,
                    "at_ms": (started or stamp) - origin, "duration_ms": elapsed, "after": last,
                }
            started = None
        elif kind != "WORKFLOW_TASK_SCHEDULED":
            last = kind


async def verify_histories(run_ids):
    import asyncio

    from temporalio.worker import Replayer

    from app.modules.harness.replay import CoordinatorStats
    from app.modules.harness.temporal_flow import ProductionFlow
    from app.modules.harness.temporal_logs import sdk_runtime
    from app.modules.harness.temporal_worker import connect, workflow_id

    client = await connect()
    expected = {workflow_id(run_id) for run_id in run_ids}
    for _ in range(60):
        items = [item async for item in client.list_workflows()]
        histories = [(item.id, item.status.name) for item in items]
        states = Counter(state for _, state in histories)
        completed = {key for key, state in histories if state == "COMPLETED"}
        if completed == expected and not states["RUNNING"]:
            assert not (states.keys() - {"COMPLETED", "CONTINUED_AS_NEW"}), states
            assert all(key in expected for key, _ in histories)
            log("Temporal histories", dict(states), "unique completed workflows", len(completed))
            replayer = Replayer(workflows=[ProductionFlow], runtime=sdk_runtime())
            stats = CoordinatorStats()
            total = 0
            logged = 0
            for item in items:
                handle = client.get_workflow_handle(item.id, run_id=item.run_id)
                history = await handle.fetch_history()
                stats.observe(history.events)
                if logged < 12:
                    for delay in task_delays(history.events):
                        log("Coordinator delay", delay)
                        logged += 1
                        if logged == 12:
                            break
                await replayer.replay_workflow(history)
                total += len(history.events)
            log("Workflow task timing", vars(stats))
            log(f"Replayed {total} events across {len(items)} closed histories.")
            return
        await asyncio.sleep(1)
    raise AssertionError(f"Unfinished Temporal workflows: {states}")


def states(model):
    from app.core.database import SessionLocal
    from app.models.harness import ProductionTask

    with SessionLocal() as db:
        counts = dict(
            db.execute(select(model.status, func.count()).group_by(model.status)).all()
        )
        if counts.keys() & {"failed", "blocked"}:
            error = db.scalar(select(ProductionTask.error).where(ProductionTask.error != {}))
            raise RuntimeError(f"{model.__name__} {counts}: {error}")
        return counts


def interrupt(
    users, shots, broker_outage, *, temporal, extended_outage, shared_project, schedulers,
):
    """Stop all clients with accepted jobs and at least one validator in flight."""
    from app.core.database import SessionLocal
    from app.models.generation import GenerationJob
    from app.models.harness import ProductionTask
    from app.modules.engineering import delivery
    from app.modules.generation import media_engine

    media_engine.run(
        [
            "-f",
            "lavfi",
            "-i",
            "testsrc2=s=320x180:r=24:d=2",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "sample.mp4",
        ]
    )
    seed(
        users, shots, temporal=temporal, extended=extended_outage,
        shared_project=shared_project,
    )
    log(
        "Migrated and seeded", users, "runs of", shots, "shots.",
        1 if shared_project else users, "projects.", schedulers, "recovery schedulers.",
    )
    batch = users * min(8, shots)
    with ExitStack() as before:
        control = launch(before, scheduler, shots, False, temporal)
        wait_for(
            "initial dispatch",
            lambda: states(ProductionTask).get("waiting_job") == batch,
            processes=[control],
        )
        log("Before fault", states(ProductionTask))
        broker_outage(batch)
        with SessionLocal() as db:
            for job in db.scalars(select(GenerationJob).limit(4)):
                delivery.publish(job)
        executor = launch(before, worker, True)
        with SessionLocal() as db:

            def accepted():
                db.rollback()
                return db.scalar(select(func.count(GenerationJob.external_job_id))) == batch

            wait_for("provider acceptance", accepted, processes=[executor])
        assert delivery.pump(limit=batch) == batch
        wait_for("poll interruption", Path("interrupt").exists, processes=[executor])
        wait_for(
            "validation interruption",
            lambda: any(Path.cwd().glob("validating-*")),
            processes=[control, executor],
        )
        log("Killing scheduler and worker during validation and poll", states(GenerationJob))
        assert states(GenerationJob).get("succeeded") == 2


def recover(
    users, shots, crash, *, outage, restart=None, soak=0, restart_rounds=0, extended_outage=False,
    shared_project=False, schedulers=1,
):
    from app.core.database import SessionLocal, engine
    from app.models.generation import GenerationJob
    from app.models.harness import ProductionRun, ProductionTask

    if soak:
        handles = {p.read_text() for p in Path.cwd().glob("post-*")}
        pending = sorted(handle for handle in handles if not Path("done-" + handle).exists())
        for i, handle in enumerate(pending, 1):
            Path("release-" + handle).write_text(str(time.time() + soak * i / len(pending)))
        if extended_outage:
            Path("unavailable-" + pending[-1]).touch()
        log(f"Staggering {len(pending)} accepted video receipts over {soak}s")
    with ExitStack() as after:
        children = []
        begin = time.monotonic()
        interval = soak / (restart_rounds + 1)
        rounds, last, observed_failures = 0, None, 0

        def boot():
            children[:] = [launch(after, worker, False) for _ in range(2)]
            children.extend(
                launch(after, scheduler, shots, True, bool(restart)) for _ in range(schedulers)
            )

        def complete():
            nonlocal rounds, last, observed_failures
            if extended_outage:
                failures = len(list(Path.cwd().glob("outage-*"))) + int(
                    Path("timeout-" + pending[-1]).exists()
                )
                if failures != observed_failures:
                    log("Read outage", failures, "consecutive failures on one receipt")
                    observed_failures = failures
            snapshot = states(GenerationJob), states(ProductionTask), states(ProductionRun)
            if last != snapshot:
                log("Recovery", snapshot)
                last = snapshot
            if (
                rounds < restart_rounds
                and time.monotonic() - begin >= interval * (rounds + 1)
                and snapshot[1].get("waiting_job", 0)
            ):
                # Restart only the containers and processes owned by this drill.
                # Preserve the provider's accepted handles and the original release times.
                rounds += 1
                log(f"Mid-run restart {rounds}/{restart_rounds}", snapshot)
                after.close()
                crash(require_queued=False)
                if restart:
                    restart()
                boot()
                return False
            return snapshot[-1] == {"succeeded": users}

        boot()

        wait_for(
            "workflow recovery",
            complete,
            timeout=soak + 540,
            processes=children,
            interval=15 if soak > 3600 else 0.5,
        )
        assert rounds == restart_rounds, "Finished without the requested mid-run restarts"
        if restart:
            import asyncio

            from app.models.harness import ProductionWake

            with SessionLocal() as db:
                run_ids = list(db.scalars(select(ProductionRun.id)))
                assert len(run_ids) == users
            asyncio.run(verify_histories(run_ids))
            with SessionLocal() as db:
                assert db.scalar(select(func.count()).select_from(ProductionWake)) == 0
        if extended_outage:
            assert observed_failures == 10
            with SessionLocal() as db:
                origin = db.scalar(select(GenerationJob.input_snapshot).where(
                    GenerationJob.external_job_id == pending[-1]
                ))["harness_origin"]
                assert origin["extended_reads"] is True
            log("Recovered a 10-read outage without a fresh submission")
        audit(users, shots, shared_project=shared_project)
        log(f"Recovery and audit took {time.monotonic() - outage:.1f}s")
    engine.dispose()


def run(
    users, shots, broker_outage, crash, *, restart=None, soak=0,
    restart_rounds=0, extended_outage=False, shared_project=False, schedulers=1,
):
    interrupt(
        users, shots, broker_outage, temporal=bool(restart), extended_outage=extended_outage,
        shared_project=shared_project, schedulers=schedulers,
    )
    outage = time.monotonic()
    crash()
    if restart:
        restart()
    recover(
        users, shots, crash, outage=outage, restart=restart, soak=soak,
        restart_rounds=restart_rounds, extended_outage=extended_outage,
        shared_project=shared_project, schedulers=schedulers,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--users", type=int, default=4)
    parser.add_argument("--shots", type=int, default=9)
    parser.add_argument("--temporal", action="store_true")
    parser.add_argument(
        "--postgres-history", action="store_true",
        help="Implies --temporal and replaces both server and history DB on restarts.",
    )
    parser.add_argument("--soak-seconds", type=int, default=0)
    parser.add_argument("--restart-rounds", type=int, default=0)
    parser.add_argument("--extended-outage", action="store_true")
    parser.add_argument("--shared-project", action="store_true")
    parser.add_argument("--schedulers", type=int, choices=range(1, 5), default=1)
    args = parser.parse_args()
    if args.soak_seconds < 0:
        parser.error("Soak duration cannot be negative")
    if args.extended_outage and args.soak_seconds < 5400:
        parser.error("Allow at least 90 minutes to test prolonged read outages")
    if args.restart_rounds < 0 or (
        args.restart_rounds and args.soak_seconds < 120 * (args.restart_rounds + 1)
    ):
        parser.error("Allow at least 120s in each interval between restarts")
    if not 2 <= args.users <= 10 or not 4 <= args.shots <= 12:
        parser.error("Use 2-10 users and 4-12 shots per user")
    if not __debug__:
        parser.error("This drill requires Python assertions")
    with TemporaryDirectory() as directory, chdir(directory), ExitStack() as stack:
        restart = None
        if args.temporal or args.postgres_history:
            restart = temporal_server(stack, postgres=args.postgres_history)
        run(
            args.users, args.shots, *infrastructure(stack), restart=restart,
            soak=args.soak_seconds, restart_rounds=args.restart_rounds,
            extended_outage=args.extended_outage,
            shared_project=args.shared_project, schedulers=args.schedulers,
        )
