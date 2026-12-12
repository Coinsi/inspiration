"""Transport failures that may be retried only on an accepted provider receipt."""

import ssl

import httpx

from app.core.errors import ProviderError


class TemporaryReadError(ProviderError):
    """An interrupted read, never evidence that a submission was rejected."""


def retryable_http_status(status):
    return status in {408, 429} or 500 <= status < 600


def http_error(method, status, message):
    if method == "GET" and retryable_http_status(status):
        return TemporaryReadError(message)
    return ProviderError(message)


def connection_error(method, cause, message):
    if method == "GET" and isinstance(cause, (
        TimeoutError, ConnectionError, httpx.TimeoutException,
        httpx.NetworkError, httpx.RemoteProtocolError,
    )):
        # A certificate error requires operator attention. Do not extend its
        # retry window or store any transport exception text or request object.
        current = cause
        seen = set()
        while current and id(current) not in seen:
            if isinstance(current, ssl.SSLCertVerificationError):
                return ProviderError(message)
            seen.add(id(current))
            current = current.__cause__ or current.__context__
        return TemporaryReadError(message)
    return ProviderError(message)
