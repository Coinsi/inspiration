"""Boot the release image on a private Docker network and exercise Temporal failover.

Uses only pre-existing local images. No published ports, .env, host mounts, cloud
keys or public network. Invoke from the repository root with --image <local-tag>.
"""

import argparse
import base64
import json
import os
import secrets
import subprocess
import time
import uuid
from contextlib import ExitStack
from pathlib import Path

START = time.monotonic()


def log(*items):
    print(f"[{time.monotonic() - START:6.1f}s]", *items, flush=True)


def docker(*args, env=None, source=None, optional=False):
    result = subprocess.run(
        ["docker", *args],
        input=source,
        timeout=240,
        env=env,
        capture_output=True,
        encoding="utf8",
        errors="replace",
    )
    if result.returncode and not optional:
        # No environment dumps. Database and queue URLs can contain credentials.
        lines = result.stderr.strip().splitlines()
        raise RuntimeError(f"Docker {args[0]} failed: {lines[-1][:200] if lines else 'no output'}")
    return result.stdout.strip() if not result.returncode else None


def wait_for(description, fn, *, timeout=120):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        if value := fn():
            log(description)
            return value
        time.sleep(2)
    raise TimeoutError(description)


HEALTH = """
import json, urllib.error, urllib.request
try:
    r = urllib.request.urlopen("http://127.0.0.1:8000/health/ready",timeout=15)
except urllib.error.HTTPError as e:
    r = e
print(json.dumps([r.status,json.load(r)["checks"]]))
"""

# These snippets execute in our private API container. The token never crosses
# the container boundary. The real application receives authenticated HTTP calls.
CLIENT = """
import httpx, uuid, os, time
from sqlalchemy import select, func
from app.main import app
from app.core.database import SessionLocal
from app.core.security import create_access_token
from app.models.identity import Membership, Project, User
from app.models.harness import ProductionRun, ProductionAttempt, ProductionWake
from app.models.generation import GenerationJob
from app.models.billing import CreditEntry, CreditReservation
assert __debug__ and os.environ["E2B_ENABLED"] == "false"
assert os.environ["PRODUCTION_ORCHESTRATOR"] == "temporal"
with SessionLocal() as db:
    owner = db.scalar(select(User).where(User.username=="drill"))
    if not owner:
        owner=User(username="drill", email="drill@example.org", display_name="drill",
                   password_hash="unused")
        db.add(owner)
        db.flush()
        project=Project(name="drill", code="DRILL", owner_id=owner.id)
        db.add(project)
        db.flush()
        db.add(Membership(project_id=project.id, user_id=owner.id, role="admin"))
        db.commit()
    project=db.scalar(select(Project).where(Project.owner_id==owner.id))
    auth={"Authorization":"Bearer "+create_access_token(str(owner.id))}
    api=httpx.Client(base_url=f"http://127.0.0.1:8000/api/v1/projects/{project.id}/production/",
                     headers=auth,timeout=20,trust_env=False)

def post(path, body):
    response = api.post(path,json=body)
    assert response.status_code==200, (path,response.status_code)
    return response.json()
"""

CREATE = """
data={"request_key":str(uuid.uuid4()),"goal":"Read this project offline","engine":"mock"}
out=post("runs",data)
assert out["id"]==post("runs",data)["id"]
assert out["orchestrator"]=="temporal"
assert not api.get("runtime").json()["sandbox"]["available"]
with SessionLocal() as db:
    assert db.scalar(select(func.count()).select_from(ProductionRun))==1
    assert db.scalar(select(func.count()).select_from(ProductionWake))==1
    assert db.scalar(select(func.count()).select_from(ProductionAttempt))==0
print(out["id"])
"""

VERIFY = """
import sys
run_id=sys.argv[1]
for _ in range(90):
    response = api.get("runs/"+run_id)
    response.raise_for_status()
    data=response.json()
    if data["status"] not in ("running","queued"):
        break
    time.sleep(1)
assert data["status"]=="succeeded", data["status"]
assert data["tasks"][0]["attempts"]==3
with SessionLocal() as db:
    assert db.scalar(select(func.count()).select_from(ProductionRun))==1
    assert db.scalar(select(func.count()).select_from(ProductionAttempt))==3
    for model in GenerationJob, CreditReservation, CreditEntry:
        assert db.scalar(select(func.count()).select_from(model))==0, model.__tablename__
"""


CONTROL = """
import sys
row_id,action=sys.argv[1:3]
path="runs/"+row_id
initial=api.get(path).json()
cmd={"request_key":str(uuid.uuid4()),"action":action,"expected_revision":initial["revision"]}
now=post(path+"/control",cmd)
repeat=post(path+"/control",cmd)
assert now["revision"]==repeat["revision"]==initial["revision"]+1
assert (now["status"]=="paused")==(action=="pause")
with SessionLocal() as db:
    assert db.scalar(select(func.count()).select_from(ProductionAttempt))==0
"""

HISTORY = """
import asyncio,hashlib,json,os,sys
from temporalio.api.enums.v1 import EventType
from temporalio.client import Client

async def probe():
    client=await Client.connect(os.environ["TEMPORAL_ADDRESS"],
                                namespace=os.environ["TEMPORAL_NAMESPACE"])
    handle=client.get_workflow_handle("inspiration-production-"+sys.argv[1])
    row=await handle.describe()
    events=(await handle.fetch_history()).events
    if row.status.name=="RUNNING":
        assert any(e.event_type==EventType.EVENT_TYPE_TIMER_STARTED for e in events)
    n=int(sys.argv[2]) or len(events)
    assert len(events)>=n
    digest=hashlib.sha256()
    for event in events[:n]:
        digest.update(event.SerializeToString(deterministic=True))
    print(json.dumps([row.run_id,row.status.name,len(events),digest.hexdigest()]))

asyncio.run(asyncio.wait_for(probe(),timeout=30))
"""


def postgres_history(stack, network, *, host_port=None):
    """Start a fresh, internal-only cluster for this drill and return a replacement probe."""
    config = Path(__file__).resolve().parents[2] / "deploy/temporal/compose.yml"
    env = {
        **{k: v for k, v in os.environ.items() if not k.upper().startswith("COMPOSE_")},
        "TEMPORAL_CLIENT_NETWORK": network,
        "TEMPORAL_HISTORY_PASSWORD": secrets.token_hex(24), "COMPOSE_DISABLE_ENV_FILE": "1",
    }

    files = ["-f", str(config)]
    if host_port is not None:
        assert isinstance(host_port, int) and 0 < host_port <= 65535
        env["TEMPORAL_DRILL_PORT"] = str(host_port)
        files.extend(["-f", str(config.with_name("compose.loopback.yml"))])

    def compose(*args):
        return docker("compose", "-p", network, *files, *args, env=env)

    def namespace_ready():
        states = compose("ps", "--all", "--format", "{{.Service}} {{.State}} {{.ExitCode}}")
        for row in states.splitlines():
            if " exited " in row and not row.endswith(" 0"):
                raise RuntimeError("Local Temporal service failed: " + row[:96])
        return "temporal-namespace exited 0" in states

    def server_ids():
        return tuple(compose("ps", "-q", key) for key in ("temporal", "temporal-postgres"))

    def check_binding():
        if host_port is not None:
            address = compose("port", "temporal", "7233")
            if address != f"127.0.0.1:{host_port}":
                raise RuntimeError("Unexpected Temporal listener")

    def recreate():
        before = server_ids()
        assert all(before)
        # No process memory, existing container or local SQLite file survives.
        # Only PostgreSQL's named volume can supply the old workflow history.
        for ident in before:
            docker("kill", ident)
        compose("up", "-d", "--pull", "never", "--force-recreate")
        wait_for("History database, server and namespace restored", namespace_ready)
        check_binding()
        after = server_ids()
        assert all(after) and not set(before).intersection(after)

    compose("config", "--quiet")
    stack.callback(compose, "down", "-v", "--timeout", "3")
    compose("up", "-d", "--pull", "never")
    wait_for("PostgreSQL-backed Temporal namespace ready", namespace_ready)
    check_binding()
    return recreate


def drill(image, *, postgres=False):
    nonce = "agent-drill-" + uuid.uuid4().hex[:12]
    pg = "pgvector/pgvector:pg16"
    broker = "redis:7.4.2-alpine"
    temporal = "temporalio/temporal:1.10.2"
    images = [image, pg, broker] if postgres else [image, pg, broker, temporal]
    for name in images:
        docker("image", "inspect", "--format", "{{.Id}}", name)
    db_key = secrets.token_hex(20)
    config = dict(
        POSTGRES_PASSWORD=db_key,
        APP_ENV="production",
        SECRET_KEY=secrets.token_hex(32),
        CREDENTIALS_FERNET_KEY=base64.urlsafe_b64encode(secrets.token_bytes(32)).decode(),
        DATABASE_URL=f"postgresql+psycopg://postgres:{db_key}@postgres:5432/postgres",
        REDIS_URL="redis://redis:6379/0",
        STORAGE_BACKEND="fs",
        FS_STORAGE_DIR="/data/blob",
        ENABLE_PGVECTOR="false",
        GENERATION_EXECUTOR="celery",
        CELERY_EAGER="false",
        PRODUCTION_ORCHESTRATOR="temporal",
        TEMPORAL_ADDRESS="temporal:7233",
        TEMPORAL_NAMESPACE="inspiration-local" if postgres else "default",
        TEMPORAL_TASK_QUEUE=nonce,
        TEMPORAL_WORKER_CONCURRENCY="4",
        LITELLM_LOCAL_MODEL_COST_MAP="True",
        E2B_ENABLED="false",
    )
    with ExitStack() as stack:
        docker("network", "create", "--internal", nonce)
        stack.callback(docker, "network", "rm", nonce)
        docker("volume", "create", nonce)
        stack.callback(docker, "volume", "rm", nonce)

        def launch(alias, name, *cmd, daemon=True, memory=None):
            args = ["run", "--pull=never", "--network", nonce, "--network-alias", alias, "--init"]
            if daemon:
                args.extend(["-d", "--name", nonce + "-" + alias])
            else:
                args.append("--rm")
            if memory:
                args.extend(["--memory", memory])
            if alias == "actions":
                args.extend([
                    "--tmpfs", "/run/inspiration-worker:rw,noexec,nosuid,nodev,size=64k",
                    "--health-cmd", "python -m app.core.temporal_probe",
                    "--health-interval", "5s", "--health-timeout", "5s",
                    "--health-start-period", "60s",
                ])
            if name == image:
                args.extend(["-v", nonce + ":/data"])
                for key in config:
                    if key != "POSTGRES_PASSWORD":
                        args.extend(["-e", key])
            if name == pg:
                args.extend(["-e", "POSTGRES_PASSWORD"])
            ident = docker(*args, name, *cmd, env={**os.environ, **config})
            if daemon:
                stack.callback(docker, "rm", "-fv", ident, optional=True)
            return ident

        pg_id = launch("postgres", pg)
        launch("redis", broker)
        if postgres:
            replace_history = postgres_history(stack, nonce)
        else:
            temporal_id = launch(
                "temporal",
                temporal,
                "server",
                "start-dev",
                "--headless",
                "--ip",
                "0.0.0.0",
                "--db-filename",
                "/home/temporal/drill.db",
            )
            wait_for(
                "Temporal ready",
                lambda: docker(
                    "exec", temporal_id, "temporal", "operator", "cluster", "health", optional=True
                ),
            )
        wait_for(
            "PostgreSQL ready",
            lambda: docker(
                "exec", pg_id, "pg_isready", "-U", "postgres", "-h", "127.0.0.1", optional=True
            ),
        )
        launch("migrate", image, "alembic", "upgrade", "head", daemon=False)
        log("Release migrations complete")
        launch(
            "celery",
            image,
            "celery",
            "-A",
            "app.tasks.celery_app.celery_app",
            "worker",
            "-l",
            "warning",
            "--concurrency=2",
            "--prefetch-multiplier=1",
            memory="768m",
        )
        api_id = launch(
            "api", image, "uvicorn", "app.main:app", "--host", "0.0.0.0", memory="1280m"
        )

        def python(source, *args, optional=False):
            return docker(
                "exec",
                "-i",
                api_id,
                "python",
                "-X",
                "utf8",
                "-",
                *args,
                source=source,
                optional=optional,
            )

        def ready(expect):
            raw = python(HEALTH, optional=True)
            if not raw:
                return False
            status, checks = json.loads(raw.splitlines()[-1])
            return (
                status == (200 if expect else 503)
                and checks["temporal_worker"] == ("ok" if expect else "unavailable")
                and all(v == "ok" for k, v in checks.items() if k != "temporal_worker")
            )

        wait_for("Missing Temporal worker correctly fails readiness", lambda: ready(False))
        rid = str(uuid.UUID(python(CLIENT + CREATE).splitlines()[-1]))
        log("Duplicate HTTP submission coalesced with all Temporal workers offline")
        if postgres:
            python(CLIENT + CONTROL, rid, "pause")
        worker = launch(
            "actions", image, "python", "-m", "app.modules.harness.temporal_worker",
            "--container-probe", memory="768m",
        )

        def worker_ready():
            status = docker("inspect", "-f", "{{.State.Health.Status}}", worker)
            return status == "healthy" and ready(True)

        wait_for("API and both worker types ready", worker_ready)
        # Same app image, queue and database, but the API process must not pass
        # the worker-only check. No local heartbeat is shared via the data mount.
        assert python(
            "from app.core.temporal_probe import ContainerHeartbeat; "
            "print(ContainerHeartbeat().healthy())"
        ).splitlines()[-1] == "False"
        log("Healthy peer cannot satisfy a different container's probe")

        def history(expected, prefix=0):
            raw = python(HISTORY, rid, str(prefix), optional=True)
            if raw:
                values = json.loads(raw.splitlines()[-1])
                if values[1] == expected:
                    return values
            return None

        if postgres:
            old = wait_for("Pause reached a durable timer", lambda: history("RUNNING"))
            docker("kill", worker)
            replace_history()
            same = wait_for(
                "Recovered pause without a worker", lambda: history("RUNNING", old[2])
            )
            assert old[0] == same[0] and old[3] == same[3]
            log("Same execution and identical prefix", old[2], "events")
            python(CLIENT + CONTROL, rid, "resume")
            docker("start", worker)
            wait_for("Worker resumes the old workflow", worker_ready)
        python(CLIENT + VERIFY, rid)
        closed = wait_for("Workflow closed", lambda: history("COMPLETED"))
        if postgres:
            assert closed[0] == old[0] and closed[2] > old[2]
            log("Original workflow completed with", closed[2], "events")
        docker("kill", worker)
        wait_for("Stale heartbeat makes readiness fail", lambda: ready(False))
        docker("start", worker)
        wait_for("Readiness restored after worker restart", worker_ready)
        python(CLIENT + VERIFY, rid)
        confirmed = wait_for("History readable after worker restart", lambda: history("COMPLETED"))
        assert confirmed == closed
        log("PASS one run, three offline actions, no generation, reservations or ledger entries")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", required=True, help="Existing local backend image tag")
    parser.add_argument(
        "--postgres-history", action="store_true",
        help="Use Temporal Server with separate PostgreSQL storage. Replace both during a pause.",
    )
    args = parser.parse_args()
    if not __debug__ or args.image.startswith("-"):
        parser.error("Provide a local image tag and enable Python assertions")
    drill(args.image, postgres=args.postgres_history)
