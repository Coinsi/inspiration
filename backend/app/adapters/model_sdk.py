"""In-process model transport. Routing, billing and retries belong to our job layer."""

import math
import os
import time
from collections.abc import Mapping
from contextlib import contextmanager
from datetime import UTC
from email.utils import parsedate_to_datetime
from functools import lru_cache

from app.core.errors import ProviderError
from app.core.localization import msg


@contextmanager
def single_submission_client(endpoint, token):
    """Transport fence for the pinned SDK's OpenAI image retry override."""
    import httpx
    from openai import OpenAI

    attempted = False
    first_status = None

    def before_send(request):
        nonlocal attempted
        if request.method == "POST":
            if attempted:
                raise ProviderError(
                    msg("adapters.submissionResultPendingVerificationAutomaticReSubmissionHasBeen")
                )
            attempted = True

    def after_receive(response):
        nonlocal first_status
        if first_status is None:
            first_status = response.status_code

    with httpx.Client(
        event_hooks={"request": [before_send], "response": [after_receive]}
    ) as transport:
        with OpenAI(
            api_key=token, base_url=endpoint, max_retries=0, http_client=transport
        ) as client:
            try:
                yield client
            except Exception as exc:
                # Preserve the original rejection/timeout status if a blocked
                # automatic retry was wrapped by the SDK as a generic 500.
                if first_status is not None and first_status >= 400:
                    exc.status_code = first_status
                raise


@lru_cache(maxsize=1)
def sdk():
    # Do not fetch a remote price catalogue during API/worker startup.
    # Prices in this application come from the saved channel configuration.
    os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")
    import litellm

    return litellm


def connection(endpoint, token, provider="openai"):
    if not token:
        raise ProviderError(msg('adapters.pleaseConfigureTheModelServiceKeyFirst'))
    return {
        "api_key": token,
        "api_base": endpoint or None,
        "custom_llm_provider": provider,
        "num_retries": 0,
        "max_retries": 0,
        "drop_params": False,
        "timeout": 90,
    }


def failure(exc, operation="模型请求"):
    # SDK exception text may contain request bodies, bearer keys or signed URLs.
    status = getattr(exc, "status_code", None)
    suffix = f"（HTTP {status}）" if isinstance(status, int) else ""
    return ProviderError(
        msg(
            "adapters.operationFailedWithSuffixPleaseVerifyTheModelCapability",
            operation=operation,
            suffix=suffix,
        )
    )


def _retry_delay(value, now):
    """Read a single HTTP Retry-After field without storing raw response metadata."""
    if not isinstance(value, str) or len(value) > 128:
        return None
    value = value.strip()
    if value.isascii() and value.isdecimal():
        return min(int(value), 604801)  # Larger than the automatic seven-day horizon.
    try:
        date = parsedate_to_datetime(value)
        if date.tzinfo is None:  # Obsolete asctime dates in HTTP are UTC.
            date = date.replace(tzinfo=UTC)
        return min(604801, max(0, math.ceil(date.timestamp() - now)))
    except (IndexError, ValueError, TypeError, OSError, OverflowError):
        return None


def _service_error(message, cause=None):
    detail = {"retryable": True, "model_service": True}
    # A normalized SDK exception can drop headers. Check its transport cause
    # and context, without following an unbounded chain or copying any body.
    if cause is not None:
        for exc in (cause, cause.__cause__, cause.__context__):
            for owner in (exc, getattr(exc, "response", None)):
                headers = getattr(owner, "headers", None)
                if isinstance(headers, Mapping):
                    value = headers.get("retry-after") or headers.get("Retry-After")
                    if (delay := _retry_delay(value, time.time())) is not None:
                        detail["retry_after_seconds"] = delay
                        return ProviderError(message, detail)
    return ProviderError(message, detail)


def _chat_failure(exc, *, receiving):
    import httpx
    import openai
    from litellm.exceptions import MidStreamFallbackError

    # LiteLLM wraps transport failures during iteration. Classify using the
    # original exception type, never its message (which may contain the input).
    stream_failure = isinstance(exc, MidStreamFallbackError)
    cause = exc
    if stream_failure:
        cause = exc.original_exception or exc
        receiving = not exc.is_pre_first_chunk
    status = getattr(cause, "status_code", None)
    if status in {500, 502, 503}:
        return _service_error(failure(cause).message, cause)
    if status == 504:
        return _service_error(msg("adapters.modelGatewayResponseTimedOutHttp504PleaseTry"), cause)
    if status == 408:
        return _service_error(msg("adapters.modelRequestTimeoutHttp408PleaseTryAgainLater"), cause)
    if status == 429:
        return _service_error(
            msg("adapters.modelServiceIsTemporarilyOverloadedHttp429PleaseTry"), cause
        )
    if isinstance(status, int) and 400 <= status < 500:
        error = failure(cause)
        if status in {401, 403, 404, 410}:
            error.detail["model_configuration"] = True
        return error
    transport = (cause, cause.__cause__, cause.__context__)
    timeout_types = (TimeoutError, httpx.TimeoutException, openai.APITimeoutError)
    if any(isinstance(err, timeout_types) for err in transport):
        return _service_error(msg("adapters.waitingForTheModelServiceResponseTimedOutPleaseTry"))
    connection_types = (ConnectionError, httpx.TransportError, openai.APIConnectionError)
    if any(isinstance(err, connection_types) for err in transport):
        message = (
            msg("adapters.modelResponseTransmissionInterruptedCompleteResultNotReceived")
            if receiving else "无法连接模型服务"
        )
        return _service_error(message)
    if stream_failure and receiving:
        return _service_error(
            msg("adapters.modelResponseTransmissionInterruptedCompleteResultNotReceived")
        )
    return failure(cause)


def json_system(system: str) -> str:
    """JSON mode requires an explicit format instruction, even for short prompts."""
    # Do not rely on a particular template, conversation history or user input
    # to satisfy the provider's messages check.
    if "json" in system.casefold():
        return system
    return system + "\nReturn a single JSON object."


def chat(
    system,
    user,
    endpoint,
    token,
    model,
    *,
    provider="openai",
    max_output_tokens=None,
    temperature=None,
):
    from app.adapters.assist.streaming import (
        CompletionInterrupted,
        CompletionReadError,
        CompletionTruncated,
        read_sdk_completion,
    )

    params = connection(endpoint, token, provider)
    # Let each model use its supported default. Reasoning models can reject
    # sampling overrides even before the SDK sends the upstream request.
    if temperature is not None:
        params["temperature"] = temperature
    if max_output_tokens is not None:
        params["max_completion_tokens"] = max_output_tokens
    response = None
    try:
        response = sdk().completion(
            model=model,
            messages=[
                {"role": "system", "content": json_system(system)},
                {"role": "user", "content": user},
            ],
            response_format={"type": "json_object"},
            stream=True,
            stream_options={"include_usage": True},
            **params,
        )
        return read_sdk_completion(response)
    except ProviderError:
        raise
    except CompletionInterrupted as exc:
        raise _service_error(msg(exc.key)) from None
    except CompletionTruncated as exc:
        raise ProviderError(str(exc), {"output_truncated": True}) from None
    except CompletionReadError as exc:
        raise ProviderError(str(exc)) from None
    except Exception as exc:
        raise _chat_failure(exc, receiving=response is not None) from None
