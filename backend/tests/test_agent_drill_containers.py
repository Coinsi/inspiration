import os
import subprocess
import uuid
from contextlib import ExitStack

import pytest

from scripts import verify_workflow_recovery as drill


@pytest.mark.parametrize("lagged", [True, False])
def test_startup_timeout_only_retires_this_exact_test_container(monkeypatch, lagged):
    calls = []
    ephemeral = uuid.uuid4().hex
    cid = "f" * 64
    old = os.environ.get("POSTGRES_PASSWORD")

    def command(args, *, env, timeout, **kwargs):
        calls.append(args)
        assert ephemeral not in str(args)
        if args[1] == "run":
            assert env["POSTGRES_PASSWORD"] == ephemeral
            assert args[-2:] == ["POSTGRES_PASSWORD", "pgvector/pgvector:pg16"]
            if lagged:
                raise subprocess.TimeoutExpired(args, timeout)
            return cid
        if args[1] == "ps":
            assert "label=inspiration.test=workflow-recovery" in args
            assert args[-1] == "label=" + next(
                item for item in calls[0] if item.startswith("inspiration.launch=")
            )
            return cid
        assert args[1:] == ["rm", "-fv", cid]
        return cid

    monkeypatch.setattr(subprocess, "check_output", command)
    with ExitStack() as stack:
        config = ("-e", f"POSTGRES_PASSWORD={ephemeral}", "pgvector/pgvector:pg16")
        if lagged:
            with pytest.raises(subprocess.TimeoutExpired) as failure:
                drill.container(stack, 5432, *config)
            assert ephemeral not in str(failure.value)
        else:
            assert drill.container(stack, 5432, *config)[0] == cid
            assert len(calls) == 1
    assert [a[1] for a in calls] == (["run", "ps", "rm"] if lagged else ["run", "rm"])
    assert os.environ.get("POSTGRES_PASSWORD") == old


@pytest.mark.parametrize("found", ["", "f" * 12, "g" * 64, "a" * 64 + "\n" + "b" * 64])
def test_ambiguous_launch_cannot_clean_up_another_drill(monkeypatch, found):
    calls = []

    def command(*args):
        calls.append(args[0])
        if args[0] == "run":
            raise subprocess.CalledProcessError(1, ["docker", "run"])
        return found

    monkeypatch.setattr(drill, "docker", command)
    with ExitStack() as stack, pytest.raises(subprocess.CalledProcessError):
        drill.container(stack, 6379, "redis:7.4.2-alpine")
    assert calls == ["run", "ps"]
