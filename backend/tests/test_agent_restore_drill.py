"""Disaster drill guardrails around the matching backup, archive and upstream ledger."""

from collections import Counter

import pytest

from app import maintenance
from scripts import verify_agent_restore as restore


def test_db_archive_preserves_tables_comments_similar_names_and_data():
    before = b"; header\n1; 0 1 SCHEMA - public_app postgres\n"
    public = b"2; 2615 2200 SCHEMA - public pg_database_owner\n"
    after = (
        b"3; 0 0 COMMENT - SCHEMA public postgres\n"
        b"4; 1259 16400 TABLE public production_run postgres\n"
        b"5; 0 16400 TABLE DATA public production_run postgres\n"
    )
    assert restore.restore_list(before + public + after) == before + after
    for invalid in (before + after, before + public + public + after):
        with pytest.raises(RuntimeError, match="public schema"):
            restore.restore_list(invalid)


def test_disaster_rehearsal_rejects_unmatched_missing_and_duplicate_upstream_records():
    state = {"handles": [(1, "a", 11), (2, "b", 12)]}
    restore.reconcile(state, Counter("ab"))
    for external in ("a", "aab", "abc", "cb"):
        with pytest.raises(RuntimeError, match="ledger"):
            restore.reconcile(state, Counter(external))
    for receipt in (None, "a"):
        state["handles"][1] = (2, receipt, 12)
        with pytest.raises(RuntimeError, match="ledger"):
            restore.reconcile(state, Counter(["a", receipt]))


def test_local_backup_keeps_options_and_redacts_pg_dump_failure(monkeypatch, tmp_path):
    calls = []

    def run(args, *, env, capture_output):
        calls.append(args)
        assert env == {"PGPASSWORD": "do-not-log"} and capture_output
        return type("Command", (), {"returncode": 1, "stderr": "do-not-log"})

    monkeypatch.setattr(
        maintenance, "database_args", lambda program: ([program], {"PGPASSWORD": "do-not-log"})
    )
    monkeypatch.setattr(maintenance.subprocess, "run", run)
    dump = tmp_path / "database.dump"
    options = ["-Fc", "-n", "public", "--snapshot", "test"]
    with pytest.raises(RuntimeError, match="pg_dump") as failure:
        maintenance._dump_database("pg_dump", options, dump)
    assert "do-not-log" not in str(failure.value)
    assert calls == [["pg_dump", *options, "-f", str(dump)]]
