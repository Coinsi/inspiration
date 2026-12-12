"""Retry bounds for safe reads of an already accepted job, across worker restarts."""

import math
from http.client import IncompleteRead

from app.adapters.generation.read_errors import TemporaryReadError

STANDARD_RETRIES = 8
EXTENDED_WINDOW = 48 * 3600
EXTENDED_RETRIES = 256


def is_temporary(exc):
    return isinstance(exc, (TemporaryReadError, ConnectionError, TimeoutError, IncompleteRead))


def next_read(job_id, receipt, *, download, temporary, extended, now):
    """Return a durable cursor and delay. None means hand off for explicit recovery."""
    counter = "download_errors" if download else "consecutive_errors"
    since = "download_error_since" if download else "poll_error_since"
    attempt = receipt.get(counter, 0) + 1
    result = {**receipt, counter: attempt}
    delay = min(300, 5 * 2 ** min(attempt, 6))
    if not (temporary and extended):
        return (result, delay) if attempt <= STANDARD_RETRIES else None
    start = result.setdefault(since, now)
    remaining = EXTENDED_WINDOW - max(0, now - start)
    if remaining <= 0 or attempt > EXTENDED_RETRIES:
        return None
    if attempt > STANDARD_RETRIES:
        # Do not make a recovering provider serve every user's backlog in the
        # same second. No active worker, lease or database session during backoff.
        delay = 15 * 60 + job_id.int % 90
    return result, min(delay, math.ceil(remaining))


def resumed(receipt):
    result = {**receipt, "consecutive_errors": 0, "download_errors": 0}
    for field in ("poll_error_since", "download_error_since"):
        result.pop(field, None)
    return result
