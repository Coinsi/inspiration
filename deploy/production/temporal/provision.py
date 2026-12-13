"""Bootstrap a private Temporal database and server, without changing the application."""

import argparse
import json
import os
import re
import secrets
import subprocess
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
ENV = ROOT / ".env"
NAMESPACE = "inspiration"


def output(*args):
    return subprocess.check_output(args, cwd=ROOT, text=True).strip()


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def initialize(project, network):
    require(not ENV.exists(), "Secrets already exist. Use check to verify this installation.")
    require(
        f"{project}_histories" not in output("docker", "volume", "ls", "-q").splitlines(),
        "Existing history volume. Restore its original .env.",
    )
    image = "pgvector/pgvector:pg16"
    digests = json.loads(
        output("docker", "image", "inspect", image, "--format", "{{json .RepoDigests}}")
    )
    digest = next(
        (d for d in digests if re.fullmatch("pgvector/pgvector@sha256:[a-f0-9]{64}", d)), ""
    )
    require(digest, "PostgreSQL 16 needs an immutable image digest.")
    fd = os.open(ENV, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="ascii", newline="\n") as stream:
        stream.write(f"TEMPORAL_CLIENT_NETWORK={network}\nHISTORY_IMAGE={digest}\n")
        for name in ("HISTORY_ADMIN_PASSWORD", "HISTORY_PASSWORD"):
            stream.write(f"{name}={secrets.token_hex(32)}\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("init", "up", "check"))
    parser.add_argument("--project", default="inspiration-temporal")
    parser.add_argument("--network", default="inspiration-production_default")
    args = parser.parse_args()
    require(re.fullmatch(r"[a-z0-9][a-z0-9_-]*", args.project), "Invalid project")
    require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", args.network), "Invalid network")
    network = output("docker", "network", "inspect", args.network, "--format", "{{.Driver}}")
    require(network == "bridge", "A private application bridge is required")
    for key in (
        "HISTORY_IMAGE",
        "HISTORY_PASSWORD",
        "HISTORY_ADMIN_PASSWORD",
        "TEMPORAL_CLIENT_NETWORK",
    ):
        require(key not in os.environ, f"Unset {key} to use only the protected .env")
    if args.action == "init":
        initialize(args.project, args.network)
    require(ENV.is_file(), "No history credentials. Restore .env or use init once on a fresh host.")
    if os.name == "posix":
        require(ENV.stat().st_mode & 0o077 == 0, "Restrict .env to its owner")
    require(
        f"TEMPORAL_CLIENT_NETWORK={args.network}" in ENV.read_text().splitlines(),
        "Client network mismatch",
    )
    compose = [
        "docker",
        "compose",
        "-p",
        args.project,
        "--env-file",
        str(ENV),
        "-f",
        str(ROOT / "compose.yml"),
    ]

    def run(*cmd, **kwargs):
        return subprocess.run(
            [*compose, *cmd], cwd=ROOT, check=True, stdin=subprocess.DEVNULL, **kwargs
        )

    def once(service, *cmd, **kwargs):
        return run("run", "--no-deps", "--rm", "-T", service, *cmd, **kwargs)

    def needs_setup(database):
        value = output(
            *compose,
            "exec",
            "-T",
            "history",
            "psql",
            "-X",
            "-At",
            "-v",
            "ON_ERROR_STOP=1",
            "-U",
            "postgres",
            "-d",
            database,
            "-c",
            "SELECT (to_regclass('public.schema_version') IS NULL)::int",
        )
        require(value in ("0", "1"), "Cannot determine history schema state")
        return value

    run("--profile", "bootstrap", "config", "--quiet")
    if args.action != "check":
        if args.action == "up":
            # Never silently replace a lost history volume with an empty cluster.
            output(
                "docker", "volume", "inspect", f"{args.project}_histories", "--format", "{{.Name}}"
            )
        run("up", "-d", "--wait", "--wait-timeout", "120", "history")
        if args.action == "init":
            once("databases")
        initial = [needs_setup(name) for name in ("temporal", "temporal_visibility")]
        if args.action != "init":
            require(
                initial == ["0", "0"],
                "Missing schemas. Inspect or restore history before starting.",
            )
        run(
            "run",
            "--no-deps",
            "--rm",
            "-T",
            "-e",
            f"INIT_MAIN={initial[0]}",
            "-e",
            f"INIT_VIS={initial[1]}",
            "schema",
        )
        run("up", "-d", "--wait", "--wait-timeout", "180", "agent-temporal")
    for _ in range(10):
        try:
            once("operator", "operator", "cluster", "health")
        except subprocess.CalledProcessError:
            time.sleep(2)
        else:
            break
    else:
        raise SystemExit("Temporal did not become ready")
    if args.action == "init":
        once(
            "operator",
            "operator",
            "namespace",
            "create",
            "--namespace",
            NAMESPACE,
            "--retention",
            "168h",
        )
    once("operator", "operator", "namespace", "describe", "--namespace", NAMESPACE)
    for service in ("history", "agent-temporal"):
        cid = output(*compose, "ps", "-q", service)
        require(
            cid
            and output("docker", "inspect", cid, "--format", "{{.State.Health.Status}}")
            == "healthy",
            f"{service} unhealthy",
        )
        require(not output("docker", "port", cid), f"{service} has a published port")
    print("Temporal is healthy on the private bridge. Application routing unchanged.", flush=True)


if __name__ == "__main__":
    main()
