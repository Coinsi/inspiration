"""Feishu's hosted document tools. OAuth registration is an explicit admin action."""

import json
import re
import time
from urllib.parse import urlsplit

from app.core.errors import CapabilityUnsupported
from app.core.localization import msg
from app.modules.cloud_drive import files, mcp_client, providers

DCR = "https://open.feishu.cn/open-apis/app/v1/dcr"
METADATA = "https://accounts.feishu.cn/.well-known/oauth-authorization-server/mcp"
RESOURCE = "https://mcp.feishu.cn/.well-known/oauth-protected-resource/mcp"


def check_service():
    # Discovery confirms the deployment's fixed trust anchors. Never follow a URL
    # provided in discovery metadata or accept an alternate issuer.
    protected = providers.api("GET", RESOURCE)
    server = providers.api("GET", METADATA)
    if not (
        protected.get("resource") == providers.FEISHU_MCP
        and "https://accounts.feishu.cn/mcp" in protected.get("authorization_servers", [])
        and set(providers.FEISHU_DOCS.scope.split()) <= set(protected.get("scopes_supported", []))
        and server.get("issuer") == "https://accounts.feishu.cn/mcp"
        and server.get("registration_endpoint") == DCR
        and server.get("authorization_endpoint") == providers.FEISHU_DOCS.authorize
        and server.get("token_endpoint") == providers.FEISHU_DOCS.token
        and "S256" in server.get("code_challenge_methods_supported", [])
        and "none" in server.get("token_endpoint_auth_methods_supported", [])
    ):
        raise CapabilityUnsupported(msg("drive.setup"))


def register(callback):
    check_service()
    with providers.request(
        "POST",
        DCR,
        json={
            "client_name": "Inspiration",
            "redirect_uris": [callback],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
            "scope": providers.FEISHU_DOCS.scope,
        },
    ) as response:
        body = b"".join(
            providers.chunks(response, 65536, time.monotonic() + 12, accepted=(200, 201))
        )
        data = json.loads(body)
        if not isinstance(data, dict) or not isinstance(data.get("client_id"), str):
            raise ValueError
        if (
            not 1 <= len(data["client_id"]) <= 512
            or data.get("token_endpoint_auth_method", "none") != "none"
            or data.get("redirect_uris", [callback]) != [callback]
        ):
            raise ValueError
        return data["client_id"]


def _content(result):
    if isinstance(result, dict) and isinstance(result.get("data"), (dict, list)):
        return result["data"]
    return result


def _id(value):
    raw = str(value or "")
    if files.SAFE_ID.fullmatch(raw):
        return raw
    parsed = urlsplit(raw)
    if parsed.scheme == "https" and (parsed.hostname or "").endswith(".feishu.cn"):
        match = re.fullmatch(r"/(?:docx?|wiki)/([A-Za-z0-9_-]+)/?", parsed.path)
        return match[1] if match else None


def _field(props, *names):
    for name in names:
        if name in props:
            return name
    raise ValueError("Unsupported input contract")


def search(access, query, folder, cursor):
    if folder or not query:
        # This provider is searchable, not a general-purpose remote filesystem.
        return [], None

    def arguments(schema):
        props = schema["properties"]
        args = {_field(props, "query", "search_key", "keyword"): query}
        if cursor:
            args[_field(props, "page_token", "pageToken", "cursor", "offset")] = cursor
        for name in ("page_size", "pageSize", "limit"):
            if name in props:
                args[name] = min(20, props[name].get("maximum", 20))
                break
        return args

    data = _content(mcp_client.call(mcp_client.FEISHU, access, "search-doc", arguments))
    if isinstance(data, str):
        rows = [
            {"title": title, "url": url}
            for title, url in re.findall(
                r"\[([^\]\n]{1,255})\]\((https://[^\s)]+)\)",
                data,
            )
        ]
        if not rows:
            raise CapabilityUnsupported(msg("drive.unavailable"))
        data = rows
    if isinstance(data, list):
        data = {"items": data}
    rows = next(
        (
            data[k]
            for k in ("items", "results", "docs", "documents", "docs_entities")
            if isinstance(data.get(k), list)
        ),
        None,
    )
    if rows is None:
        raise CapabilityUnsupported(msg("drive.unavailable"))
    items = []
    for row in rows[: files.PAGE_SIZE]:
        if not isinstance(row, dict):
            continue
        locator = next(
            (
                i
                for k in (
                    "url",
                    "doc_url",
                    "doc_id",
                    "docID",
                    "docs_token",
                    "token",
                    "document_id",
                    "id",
                )
                if (i := _id(row.get(k)))
            ),
            None,
        )
        modified = row.get("update_time") or row.get("edit_time") or row.get("modified_time")
        if entry := files._entry(
            locator,
            row.get("title") or row.get("name"),
            mode="mcp_doc",
            modified=modified,
            version=modified,
        ):
            items.append(entry)
    if rows and not items:
        raise CapabilityUnsupported(msg("drive.unavailable"))
    page = data.get("next_page_token") or data.get("nextPageToken") or data.get("next_cursor")
    if data.get("has_more") and not page:
        page = data.get("page_token") or data.get("next_offset")
    if page and (not isinstance(page, (str, int)) or len(str(page)) > 2048):
        raise CapabilityUnsupported(msg("drive.unavailable"))
    return items, page


def fetch(access, remote):
    if not files.SAFE_ID.fullmatch(remote):
        raise CapabilityUnsupported(msg("drive.unsupported"))
    pieces = []
    size = 0
    deadline = time.monotonic() + 75
    for _ in range(24):
        if time.monotonic() > deadline:
            raise CapabilityUnsupported(msg("drive.timeout"))
        offset = sum(len(s) for s in pieces)

        def arguments(schema, start=offset):
            props = schema["properties"]
            args = {_field(props, "doc_id", "docID", "document_id", "docId"): remote}
            if start:
                args[_field(props, "offset")] = start
            if "limit" in props:
                args["limit"] = min(50000, props["limit"].get("maximum", 50000))
            return args

        data = _content(mcp_client.call(mcp_client.FEISHU, access, "fetch-doc", arguments))
        if isinstance(data, str):
            data = {"markdown": data}
        if not isinstance(data, dict):
            raise CapabilityUnsupported(msg("drive.unsupported"))
        body = data.get("markdown") or data.get("content") or data.get("text")
        if not isinstance(body, str) or not body.strip():
            raise CapabilityUnsupported(msg("drive.unsupported"))
        size += len(body.encode())
        if size > providers.MAX_DOCUMENT:
            raise CapabilityUnsupported(msg("drive.tooLarge"))
        pieces.append(body)
        if not (
            data.get("has_more")
            or data.get("hasMore")
            or data.get("next_offset")
            or int(data.get("total_length") or 0) > offset + len(body)
        ):
            return "".join(pieces).encode()
        if data.get("next_offset", offset + len(body)) != offset + len(body):
            raise CapabilityUnsupported(msg("drive.changed"))
    raise CapabilityUnsupported(msg("drive.tooLarge"))
