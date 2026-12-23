"""Bounded remote MCP reads. Endpoints and tools are pinned by application code."""

import asyncio
import json
import logging
from dataclasses import dataclass

import httpx2
from mcp.client.session import ClientSession
from mcp.client.streamable_http import streamable_http_client

from app.core.errors import CapabilityUnsupported
from app.core.localization import msg
from app.modules.cloud_drive import providers

LIMIT = 4 * 1024**2

for _logger in (
    "httpx2",
    "httpcore2.http11",
    "httpcore2.http2",
    "httpcore2.connection",
    "mcp.client.streamable_http",
    "mcp.client.session",
    "mcp.shared.session",
):
    logging.getLogger(_logger).addFilter(lambda record: not providers._in_drive_request.get())


@dataclass(frozen=True)
class Remote:
    endpoint: str
    allowed: frozenset[str]


FEISHU = Remote(providers.FEISHU_MCP, frozenset({"search-doc", "fetch-doc"}))


class _Limited(httpx2.AsyncByteStream):
    def __init__(self, source):
        self.source = source

    async def __aiter__(self):
        remaining = LIMIT
        async for chunk in self.source:
            remaining -= len(chunk)
            if remaining < 0:
                raise ValueError("Oversize response")
            yield chunk

    async def aclose(self):
        await self.source.aclose()


async def _call(remote, access, tool, arguments, *, transport=None):
    denied = False

    async def check_request(request):
        if str(request.url) != remote.endpoint:
            raise ValueError("Cross-endpoint request")

    async def check_response(response):
        nonlocal denied
        denied |= response.status_code == 401
        if (
            response.is_redirect
            or response.headers.get("content-encoding", "identity") != "identity"
        ):
            raise ValueError("Unexpected response")
        response.stream = _Limited(response.stream)

    async def execute():
        async with (
            httpx2.AsyncClient(
                headers={"Authorization": "Bearer " + access, "Accept-Encoding": "identity"},
                trust_env=False,
                follow_redirects=False,
                timeout=12,
                transport=transport,
                event_hooks={"request": [check_request], "response": [check_response]},
            ) as client,
            streamable_http_client(remote.endpoint, http_client=client) as streams,
            ClientSession(streams[0], streams[1], read_timeout_seconds=12) as session,
        ):
            await session.initialize()
            catalog = await session.list_tools()
            # Never expose a remote description, dynamic rules, arbitrary tool names
            # or input requests to the model. Only the two static adapters can call.
            spec = next((s for s in catalog.tools if s.name == tool), None)
            if not spec:
                raise ValueError("Unavailable tool")
            params = arguments(spec.input_schema)
            result = await session.call_tool(tool, params)
            if result.is_error:
                raise ValueError("Remote read failed")
            if result.structured_content is not None:
                return result.structured_content
            blocks = [b.text for b in result.content if b.type == "text"]
            if not blocks:
                raise ValueError("No supported content")
            value = "\n".join(blocks)
            try:
                return json.loads(value)
            except ValueError:
                return value

    if remote not in (FEISHU,) or tool not in remote.allowed:
        raise CapabilityUnsupported(msg("drive.unsupported"))
    token = providers._in_drive_request.set(True)
    try:
        return await asyncio.wait_for(execute(), timeout=22)
    except TimeoutError:
        raise CapabilityUnsupported(msg("drive.timeout")) from None
    except Exception:
        if denied:
            raise providers.Reconnect() from None
        raise CapabilityUnsupported(msg("drive.unavailable")) from None
    finally:
        providers._in_drive_request.reset(token)


def call(remote, access, tool, arguments):
    return asyncio.run(_call(remote, access, tool, arguments))
