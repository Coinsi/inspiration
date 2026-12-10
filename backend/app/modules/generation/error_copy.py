"""Keep system failure text translatable after a generation worker exits."""

from app.core.localization import render_labels
from app.modules.harness.error_copy import error_metadata, error_reference


def set_job_error(job, message):
    job.error = str(message)[:2000]
    state = dict(job.routing_state or {})
    metadata = error_metadata(message)
    if metadata:
        state["system_error"] = {"message": job.error, **metadata}
    else:
        state.pop("system_error", None)
    job.routing_state = state


def job_error_reference(job):
    record = (job.routing_state or {}).get("system_error")
    if isinstance(record, dict) and record.get("message") == job.error:
        return error_reference(record) or job.error
    return job.error


def job_error_text(job):
    return render_labels(job_error_reference(job))
