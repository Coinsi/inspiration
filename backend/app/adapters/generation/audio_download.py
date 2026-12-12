"""Fetch expiring provider output URLs without transferring model credentials."""

import ipaddress
import socket
from urllib.parse import urljoin

import httpx

from app.adapters.generation.read_errors import TemporaryReadError, retryable_http_status
from app.core.errors import ProviderError
from app.core.localization import msg


class TemporaryDownloadError(TemporaryReadError):
    """The same accepted output can be fetched again without a new generation."""


def fetch_audio(url, limit):
    try:
        with httpx.Client(trust_env=False, timeout=120) as client:
            for _ in range(4):
                target = httpx.URL(url)
                if (
                    target.scheme != "https"
                    or not target.host
                    or target.userinfo
                    or target.port not in (None, 443)
                    or "%" in target.host
                ):
                    raise ValueError
                records = socket.getaddrinfo(target.host, 443, type=socket.SOCK_STREAM)
                addresses = [ipaddress.ip_address(record[4][0]) for record in records]
                if not addresses or any(
                    not ip.is_global or ip.is_multicast or ip.is_reserved for ip in addresses
                ):
                    raise ValueError
                # Pin the checked address. Preserve the original TLS identity and HTTP Host.
                with client.stream(
                    "GET",
                    target.copy_with(host=str(addresses[0])),
                    headers={
                        "Host": target.host,
                        "Accept-Encoding": "identity",
                        "Connection": "close",
                    },
                    extensions={"sni_hostname": target.host},
                ) as response:
                    if response.is_redirect and response.headers.get("location"):
                        url = urljoin(str(target), response.headers["location"])
                        continue
                    response.raise_for_status()
                    content = bytearray()
                    for chunk in response.iter_bytes(65536):
                        if len(content) + len(chunk) > limit:
                            raise ProviderError(msg("generation.audioFileLimit"))
                        content.extend(chunk)
                    return bytes(content)
    except httpx.HTTPStatusError as exc:
        if retryable_http_status(exc.response.status_code):
            raise TemporaryDownloadError(msg("generation.audioDownloadFailed")) from None
    except (
        TimeoutError,
        ConnectionError,
        httpx.TimeoutException,
        httpx.ReadError,
        httpx.WriteError,
        httpx.RemoteProtocolError,
    ):
        raise TemporaryDownloadError(msg("generation.audioDownloadFailed")) from None
    except socket.gaierror as exc:
        if exc.errno == socket.EAI_AGAIN:
            raise TemporaryDownloadError(msg("generation.audioDownloadFailed")) from None
    except (OSError, ValueError, httpx.HTTPError, httpx.InvalidURL):
        pass
    raise ProviderError(msg("generation.audioDownloadFailed"))
