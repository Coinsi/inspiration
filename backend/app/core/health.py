"""Readiness checks. Never return connection strings, credentials or exception text."""

import tempfile
import urllib.request
from datetime import UTC, datetime
from pathlib import Path

from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, text
from sqlalchemy.pool import NullPool

from app.core.config import settings
from app.core.temporal_probe import TEMPORAL_HEARTBEAT_TTL

# Populated by the application lifespan with checks bound to actual worker threads.
background_workers = {}


def background_status():
    result = {}
    for name, flag in (
        ("media_processing", "library_processing_enabled"),
        ("library", "library_worker_enabled"),
        ("media_renditions", "library_worker_enabled"),
        ("transcription", "transcription_worker_enabled"),
        ("agent", "agent_worker_enabled"),
        ("production", "agent_worker_enabled"),
        ("canvas", "canvas_worker_enabled"),
    ):
        if not getattr(settings, flag):
            result[name] = "disabled"
            continue
        check = background_workers.get(name)
        result[name] = "ok" if check and check() else "unavailable"
    for name in ("engineering_delivery", "engineering_archives", "shot_batches"):
        check = background_workers.get(name)
        result[name] = (
            "disabled" if settings.celery_eager else "ok" if check and check() else "unavailable"
        )
    if settings.billing_worker_embedded and not settings.celery_eager:
        check = background_workers.get("billing")
        result["billing"] = "ok" if check and check() else "unavailable"
    else:
        # Standalone recovery has a separate process probe and dashboard heartbeat.
        result["billing"] = "disabled"
    return result


def database_ready():
    engine = create_engine(
        settings.database_url, poolclass=NullPool, connect_args={"connect_timeout": 3}
    )
    try:
        with engine.connect() as db:
            db.execute(text("SET statement_timeout = '3000ms'"))
            versions = set(db.scalars(text("SELECT version_num FROM alembic_version")))
        config = Config()
        config.set_main_option(
            "script_location", str(Path(__file__).resolve().parents[2] / "alembic")
        )
        return versions == set(ScriptDirectory.from_config(config).get_heads())
    finally:
        engine.dispose()


def storage_ready():
    if settings.storage_backend == "fs":
        root = Path(settings.fs_storage_dir)
        root.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryFile(dir=root) as stream:
            stream.write(b"ready")
        return True
    from app.storage.cas import _minio

    return _minio().bucket_exists(settings.minio_bucket)


def queue_ready():
    from redis import Redis

    with Redis.from_url(settings.redis_url, socket_connect_timeout=2, socket_timeout=2) as client:
        return client.ping()


def worker_ready():
    from app.tasks.celery_app import celery_app

    return bool(celery_app.control.ping(timeout=2))


def service_ready(url, token=None):
    request = urllib.request.Request(
        url.rstrip("/") + "/health", headers={"Authorization": f"Bearer {token}"} if token else {}
    )
    with urllib.request.urlopen(request, timeout=2) as response:
        return response.status == 200


def temporal_heartbeat():
    from app.core.database import SessionLocal
    from app.models.harness import ProductionWorker

    with SessionLocal() as db:
        worker = db.get(ProductionWorker, settings.temporal_target)
        if worker and worker.seen_at > datetime.now(UTC) - TEMPORAL_HEARTBEAT_TTL:
            return worker.seen_at
    return None


def temporal_ready():
    return temporal_heartbeat() is not None


def readiness():
    checks = {"database": database_ready, "storage": storage_ready}
    if settings.production_orchestrator == "temporal":
        checks["temporal_worker"] = temporal_ready
    if settings.generation_executor == "celery" and not settings.celery_eager:
        checks["queue"] = queue_ready
        checks["generation_worker"] = worker_ready
    results = {}
    for name, check in checks.items():
        # Don't attempt broker inspection when Redis is already unavailable.
        if name == "generation_worker" and results.get("queue") != "ok":
            results[name] = "unavailable"
            continue
        try:
            results[name] = "ok" if check() else "unavailable"
        except Exception:
            results[name] = "unavailable"
    optional = {}
    for name, url, token in (
        ("transcriber", settings.transcriber_url, settings.transcriber_token),
        ("indexer", settings.library_indexer_url, settings.library_indexer_token),
    ):
        if not url:
            optional[name] = "not_configured"
            continue
        try:
            optional[name] = "ok" if service_ready(url, token) else "unavailable"
        except Exception:
            optional[name] = "unavailable"
    ok = all(v == "ok" for v in results.values())
    return {"status": "ok" if ok else "unavailable", "checks": results,
            "optional": optional, "background_workers": background_status()}
