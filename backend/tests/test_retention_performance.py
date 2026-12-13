"""Bound GC round trips while retaining a complete, conservative inventory."""

# ruff: noqa: F811
import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import OperationalError

from app.models.generation import GenerationJob
from app.models.identity import Project
from app.models.storage import Blob
from app.storage import garbage_collection as gc
from app.storage import gc_guards, retention
from tests.test_engineering_gc import guarded, source  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_screenplay_performance import measured


def test_audit_and_claim_do_not_round_trip_per_field_or_table(guarded):
    sessions, _ = guarded
    digest, _, operation = source(sessions)
    with sessions() as db:
        with measured(db) as audit:
            result = retention.inspect_blob(db, digest)
        assert result["registered"] and result["size_bytes"] == len(b"disposable GC source")
        assert not result["retained"] and not result["physical_delete_allowed"]
        with measured(db) as claim:
            assert gc.claim(db, operation).status == "deleting"
        print("Retention SQL", len(retention.sources()), audit, claim)
        assert audit == {"SELECT": 1}
        assert claim["LOCK"] == 1
        assert claim["SELECT"] <= 10
        assert sum(claim.values()) <= 12


def test_inspect_all_reasons_even_if_the_same_blob_has_multiple_owners(guarded):
    sessions, ids = guarded
    digest, _, operation = source(sessions)
    with sessions.begin() as db:
        db.get(Project, ids["project"]).cover_blob_hash = digest
        db.add(GenerationJob(
            project_id=ids["project"], target_type="shot", target_id=ids["shot"],
            provider="local", status="running", input_snapshot={"extension": {digest: []}},
            params={"asset": [digest]},
        ))
    with sessions() as db:
        with measured(db) as audit:
            result = retention.inspect_blob(db, digest)
        assert result["retained"] and not result["physical_delete_allowed"]
        assert {
            (reason["table"], reason["field"], reason["kind"]) for reason in result["reasons"]
        } >= {
            ("project", "cover_blob_hash", "foreign_key"),
            ("generation_job", "input_snapshot", "document_or_task"),
            ("generation_job", "params", "document_or_task"),
        }
        with measured(db) as claim:
            assert gc.claim(db, operation).status == "canceled"
        print("Retained SQL", audit, claim)
        assert audit == {"SELECT": 1} and claim["LOCK"] == 1 and claim["SELECT"] <= 10


def test_every_declared_guard_is_locked_and_nowait_still_refuses_an_active_writer(guarded):
    sessions, _ = guarded
    with sessions() as db:
        gc_guards.verify_and_lock(db)
        schema = db.connection().get_execution_options()["schema_translate_map"][None]
        names = set(db.scalars(text("""
            SELECT c.relname FROM pg_locks l
              JOIN pg_class c ON l.relation = c.oid
              JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE l.pid = pg_backend_pid() AND l.granted AND n.nspname = :schema
            AND l.mode = 'ShareRowExclusiveLock'
        """), {"schema": schema}))
        assert {t.name for t, _, _ in retention.sources()} <= names
        assert {"generation_job", "production_task", "production_run"} <= names
        db.rollback()
        with sessions() as writer:
            writer.execute(text(f'LOCK TABLE "{schema}".production_task IN ROW EXCLUSIVE MODE'))
            with pytest.raises(OperationalError) as error:
                gc_guards.verify_and_lock(db)
            assert error.value.orig.sqlstate == "55P03"


def test_missing_blob_and_invalid_key_do_not_authorize_physical_delete(studio):
    _, sessions, _ = studio
    with sessions() as db:
        digest = "f" * 64
        assert not db.scalar(select(Blob.hash).where(Blob.hash == digest))
        with measured(db) as malformed:
            with pytest.raises(ValueError):
                retention.inspect_blob(db, "not-a-hash")
        assert not malformed
        report = retention.inspect_blob(db, digest)
        assert not report["registered"] and report["size_bytes"] is None
        assert not report["physical_delete_allowed"]
