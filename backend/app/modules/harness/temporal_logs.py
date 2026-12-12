"""Keep the Temporal SDK's diagnostic context out of application logs."""

import logging
import os
import re
from functools import lru_cache

from temporalio.runtime import LogForwardingConfig, LoggingConfig, Runtime, TelemetryConfig

_LOG = logging.getLogger(__name__ + ".core")
_TARGET = re.compile(r"[a-zA-Z_0-9:.-]{1,140}")
_CODE = re.compile(r"\bTMPRL\d{4,6}\b")


class CoreMessage(logging.Filter):
    def filter(self, record):
        # Some Core errors include a complete history in current_events. Even
        # if the text formatter skips it, JSON handlers could serialize extra.
        entry = vars(record).pop("temporal_log", None)
        if entry is None:
            return True
        target = entry.target if _TARGET.fullmatch(entry.target) else "core"
        text = record.msg[:512]
        code = _CODE.search(text)
        # Retain the diagnostic class without task input, URLs, or event lists.
        if "fetch more events" in text:
            detail = "incomplete history page"
        elif "Workflow task duration exceeded" in text:
            detail = "slow workflow task"
        elif "heartbeat" in text.lower():
            detail = "heartbeat warning"
        elif "poll" in text.lower():
            detail = "polling error"
        elif "shut" in text.lower():
            detail = "shutdown warning"
        else:
            detail = "check task history and worker health"
        record.msg = f"Temporal {target} {code[0] + ' ' if code else ''}{detail}"
        record.args = ()
        return True


_LOG.addFilter(CoreMessage())


@lru_cache(maxsize=1)
def _runtime(pid: int) -> Runtime:
    # A native runtime owns threads. Reuse across reconnects, never across a fork.
    logging_config = LoggingConfig(
        filter=LoggingConfig.default.filter,
        forwarding=LogForwardingConfig(
            logger=_LOG,
            append_target_to_name=False,
            prepend_target_on_message=False,
            append_log_fields_to_message=False,
        ),
    )
    return Runtime(telemetry=TelemetryConfig(logging=logging_config))


def sdk_runtime() -> Runtime:
    return _runtime(os.getpid())
