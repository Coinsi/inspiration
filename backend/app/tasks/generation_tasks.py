"""生成任务(异步)。eager 模式下由 service 直接同步调用 run_job;
真实部署经此 Celery 任务在 worker 中执行。"""
import uuid

from app.core.database import SessionLocal
from app.tasks.celery_app import celery_app


# PostgreSQL owns results. Subscribing to Redis results makes even a retry=False
# publish wait for backend reconnects during a broker outage.
@celery_app.task(name="generation.run_job", ignore_result=True)
def run_generation_job(job_id: str, *, receipt_only: bool = False) -> str:
    from app.modules.generation import service

    db = SessionLocal()
    try:
        service.run_job(db, uuid.UUID(job_id), receipt_only=receipt_only)
        db.commit()
        return "ok"
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()
