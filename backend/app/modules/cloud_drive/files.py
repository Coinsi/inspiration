"""Read-only file catalogues. No raw handles, download URLs or OAuth values leave the server."""

from __future__ import annotations

import hashlib
import json
import re
import time
from datetime import UTC, datetime
from pathlib import PurePosixPath
from urllib.parse import quote, urljoin, urlsplit

import httpx

from app.core.errors import CapabilityUnsupported, Conflict
from app.core.localization import msg
from app.modules.cloud_drive import grants, providers
from app.modules.library.media_types import EXTENSIONS, MAX_IMAGE_BYTES

PAGE_SIZE = 24
HANDLE_TTL = 30 * 60
FEISHU = "https://open.feishu.cn/open-apis"
GOOGLE = "https://www.googleapis.com/drive/v3/files"
BAIDU = "https://pan.baidu.com/rest/2.0/xpan"
TEXT = {".txt", ".md", ".vtt", ".srt"}
BAIDU_AGENT = "pan.baidu.com"
SAFE_ID = re.compile(r"^[a-zA-Z0-9_-]{1,256}$")
DOWNLOAD_HOSTS = {
    "google": ("googleapis.com", "googleusercontent.com", "drive.usercontent.google.com"),
    "feishu": ("feishu.cn", "feishucdn.com", "larksuitecdn.com", "byteimg.com"),
    "baidu": ("pan.baidu.com", "baidupcs.com", "baidubce.com"),
}


def _headers(access):
    return {"Authorization": "Bearer " + access}


def _modified(value):
    if not value:
        return None
    try:
        if str(value).isdigit():
            raw = int(value)
            return datetime.fromtimestamp(raw / 1000 if raw >= 10**12 else raw, UTC).isoformat()
        instant = datetime.fromisoformat(str(value))
        if instant.tzinfo:
            return instant.astimezone(UTC).isoformat()
    except (ValueError, TypeError, OverflowError, OSError):
        pass
    return None


def _entry(file_id, name, *, size=None, mode="file", version="", folder=None, modified=None):
    name = " ".join(str(name or "").replace("\\", "/").rsplit("/", 1)[-1].split())[:255]
    if not name or not file_id or not SAFE_ID.fullmatch(str(file_id)):
        return None
    ext = PurePosixPath(name).suffix.lower()
    kind = "unsupported"
    if mode == "folder":
        kind = "folder"
    elif mode in {"docx", "google_doc", "mcp_doc"} or (mode == "file" and ext in TEXT):
        kind = "text"
    elif mode == "file":
        kind = next((key for key, formats in EXTENSIONS.items() if ext in formats), kind)
    size = int(size) if str(size).isdigit() and len(str(size)) <= 16 else None
    limit = {"text": providers.MAX_DOCUMENT, "image": MAX_IMAGE_BYTES}.get(
        kind, providers.MAX_MEDIA
    )
    if size and size > limit and kind not in {"folder", "unsupported"}:
        kind = "oversize"
    return {
        "remote": str(file_id),
        "name": name,
        "kind": kind,
        "mode": mode,
        "size_bytes": size,
        "version": str(version or "")[:128],
        "folder": folder,
        "modified_at": _modified(modified),
    }


def _google(access, query, folder, cursor):
    def escape(s):
        return s.replace("\\", "\\\\").replace("'", "\\'")

    clauses = ["trashed = false"]
    if query:
        clauses.append("name contains '" + escape(query) + "'")
    if folder or not query:
        clauses.append("'" + (folder or "root") + "' in parents")
    raw = providers.api(
        "GET",
        GOOGLE,
        headers=_headers(access),
        params={
            "q": " and ".join(clauses),
            "pageSize": PAGE_SIZE,
            "fields": (
                "nextPageToken,files(id,name,mimeType,size,version,modifiedTime,"
                "capabilities/canDownload)"
            ),
            "orderBy": "folder,modifiedTime desc",
            "supportsAllDrives": "true",
            "includeItemsFromAllDrives": "true",
            **({"pageToken": cursor} if cursor else {}),
        },
    )
    items = []
    for row in raw["files"]:
        mime = row.get("mimeType", "")
        mode = {
            "application/vnd.google-apps.folder": "folder",
            "application/vnd.google-apps.document": "google_doc",
        }.get(mime, "unsupported" if mime.startswith("application/vnd.google-apps.") else "file")
        if mode != "folder" and row.get("capabilities", {}).get("canDownload") is False:
            mode = "unsupported"
        items.append(
            _entry(
                row.get("id"),
                row.get("name"),
                mode=mode,
                size=row.get("size"),
                version=row.get("version"),
                modified=row.get("modifiedTime"),
            )
        )
    return items, raw.get("nextPageToken")


def _baidu(access, query, folder, cursor):
    params = {"access_token": access, "dir": folder or "/"}
    start = int(cursor or 0)
    if query:
        params.update(method="search", key=query, recursion=1, page=start + 1, num=PAGE_SIZE)
    else:
        params.update(method="list", order="time", desc=1, start=start, limit=PAGE_SIZE)
    raw = providers.api("GET", BAIDU + "/file", params=params, headers={"User-Agent": BAIDU_AGENT})
    items = []
    for row in raw.get("list") or []:
        directory = str(row.get("isdir")) == "1"
        items.append(
            _entry(
                row.get("fs_id"),
                row.get("server_filename") or row.get("path"),
                mode="folder" if directory else "file",
                size=row.get("size"),
                version=row.get("md5") or row.get("server_mtime"),
                folder=row.get("path") if directory else None,
                modified=row.get("server_mtime"),
            )
        )
    more = str(raw.get("has_more", int(len(items) >= PAGE_SIZE))).lower() in {"true", "1"}
    return items, (start + (1 if query else len(items)) if more and items else None)


def _feishu(access, query, folder, cursor):
    if query:
        # The official document search endpoint is account-wide. Do not pretend
        # a root search is constrained to a subfolder.
        if folder:
            raise Conflict(msg("drive.rootSearch"))
        offset = int(cursor or 0)
        data = providers.api(
            "POST",
            FEISHU + "/suite/docs-api/search/object",
            headers=_headers(access),
            json={
                "search_key": query,
                "offset": offset,
                "count": min(PAGE_SIZE, 20),
                "docs_types": ["doc", "file"],
            },
        )["data"]
        rows = data.get("docs_entities") or []
        items = []
        for row in rows:
            mode = row.get("docs_type")
            # Some document searches group docx files under "doc". Only use
            # that hint for format detection, never as a download URL.
            if mode == "doc" and "/docx/" in str(row.get("url", "")):
                mode = "docx"
            items.append(_entry(
                row.get("docs_token"), row.get("title"), mode=mode,
                modified=row.get("edit_time") or row.get("modified_time"),
            ))
        return items, offset + len(rows) if data.get("has_more") and rows else None
    data = providers.api(
        "GET",
        FEISHU + "/drive/v1/files",
        headers=_headers(access),
        params={
            "page_size": PAGE_SIZE,
            **({"folder_token": folder} if folder else {}),
            **({"page_token": cursor} if cursor else {}),
        },
    )["data"]
    items = [
        _entry(
            row.get("token"),
            row.get("name"),
            mode=row.get("type"),
            version=row.get("modified_time"),
            modified=row.get("modified_time"),
        )
        for row in data.get("files") or []
    ]
    return items, data.get("next_page_token") if data.get("has_more") else None


def _versions(access, entries):
    """One batch for a Feishu search page. Missing metadata never implies 'latest'."""
    docs = {e["remote"]: e for e in entries if e and e["mode"] in ("docx", "file")
            and not e["modified_at"]}
    if not docs:
        return
    try:
        data = providers.api(
            "POST", FEISHU + "/drive/v1/metas/batch_query", headers=_headers(access),
            json={"request_docs": [
                {"doc_token": key, "doc_type": item["mode"]} for key, item in docs.items()
            ]},
        )
    except CapabilityUnsupported:
        return
    for meta in data.get("data", {}).get("metas", []):
        if entry := docs.get(meta.get("doc_token")):
            entry["modified_at"] = _modified(meta.get("latest_modify_time"))
            entry["version"] = entry["modified_at"] or ""


_ADAPTERS = {"google": _google, "baidu": _baidu, "feishu": _feishu}


def _issue(user_id, provider, epoch, entry):
    return grants.seal("drive-file", user_id, [provider, str(epoch), entry]).decode("ascii")


def resolve(user_id, provider, ticket, *, folder=False):
    actual, epoch, entry = grants.unseal("drive-file", user_id, ticket.encode(), HANDLE_TTL)
    if provider != actual or (entry["kind"] == "folder") != folder:
        raise Conflict(msg("drive.expired"))
    if entry["kind"] in {"unsupported", "oversize"}:
        raise CapabilityUnsupported(msg("drive.unsupported"))
    return epoch, entry


def fingerprint(provider, epoch, entry):
    return hashlib.sha256(
        json.dumps([provider, str(epoch), entry], sort_keys=True).encode()
    ).hexdigest()


def listing(db, user_id, provider, args, *, assistant=None):
    folder = expected = cursor = None
    if args.folder:
        expected, selected = resolve(user_id, provider, args.folder, folder=True)
        folder = selected["folder"] if provider == "baidu" else selected["remote"]
        if not folder:
            raise Conflict(msg("drive.expired"))
    if args.cursor:
        previous, epoch, from_folder, query, cursor = grants.unseal(
            "drive-page",
            user_id,
            args.cursor.encode(),
            HANDLE_TTL,
        )
        if (previous, from_folder, query) != (provider, folder, args.query) or (
            expected and expected != epoch
        ):
            raise Conflict(msg("drive.expired"))
        expected = epoch
    client = providers.client_for(provider, db)
    access, epoch = grants.access(
        db, user_id, provider, expected=expected, assistant=assistant, client=client,
    )
    try:
        if client.transport == "mcp":
            from app.modules.cloud_drive import feishu_mcp

            entries, next_page = feishu_mcp.search(access, args.query, folder, cursor)
        else:
            entries, next_page = _ADAPTERS[provider](access, args.query, folder, cursor)
            if provider == "feishu" and assistant and args.query:
                _versions(access, entries)
    except (KeyError, ValueError, TypeError, AttributeError):
        raise CapabilityUnsupported(msg("drive.unavailable")) from None
    grants.check(db, user_id, provider, epoch, assistant=assistant)
    return {
        "items": [
            {
                "name": entry["name"],
                "size_bytes": entry["size_bytes"],
                "kind": entry["kind"],
                "modified_at": entry.get("modified_at"),
                "ticket": _issue(user_id, provider, epoch, entry),
            }
            for entry in entries[:PAGE_SIZE]
            if entry
        ],
        "cursor": grants.seal(
            "drive-page",
            user_id,
            [
                provider,
                str(epoch),
                folder,
                args.query,
                next_page,
            ],
        ).decode("ascii")
        if next_page
        else None,
    }


def _safe_download(provider, url):
    try:
        parsed = urlsplit(url)
        host = parsed.hostname or ""
        if (
            parsed.scheme == "https"
            and parsed.port in {None, 443}
            and "@" not in parsed.netloc
            and "\\" not in url
            and len(url) < 8192
            and all(ord(c) > 32 for c in url)
            and any(
                host == domain or host.endswith("." + domain) for domain in DOWNLOAD_HOSTS[provider]
            )
        ):
            return url
    except (TypeError, ValueError, AttributeError):
        pass
    raise CapabilityUnsupported(msg("drive.unavailable"))


def _download(provider, access, item):
    file_id = quote(item["remote"], safe="")
    if provider == "baidu":
        raw = providers.api(
            "GET",
            BAIDU + "/multimedia",
            headers={"User-Agent": BAIDU_AGENT},
            params={
                "method": "filemetas",
                "access_token": access,
                "fsids": f"[{file_id}]",
                "dlink": 1,
            },
        )
        info = next((r for r in raw.get("list", []) if str(r.get("fs_id")) == file_id), {})
        if not info.get("dlink") or (
            info.get("md5")
            and item["version"]
            and info["md5"] != item["version"]
            and len(item["version"]) == 32
        ):
            raise Conflict(msg("drive.changed"))
        link = _safe_download(provider, info["dlink"])
        if urlsplit(link).hostname != "pan.baidu.com":
            raise CapabilityUnsupported(msg("drive.unavailable"))
        return str(httpx.URL(link).copy_set_param("access_token", access)), {
            "User-Agent": BAIDU_AGENT
        }
    if provider == "google":
        suffix = (
            "/export?mimeType=text%2Fplain"
            if item["mode"] == "google_doc"
            else "?alt=media&supportsAllDrives=true"
        )
        return f"{GOOGLE}/{file_id}{suffix}", _headers(access)
    return f"{FEISHU}/drive/v1/files/{file_id}/download", _headers(access)


def transfer(provider, access, item, destination):
    limit = {"text": providers.MAX_DOCUMENT, "image": MAX_IMAGE_BYTES}.get(
        item["kind"], providers.MAX_MEDIA
    )
    if provider == "feishu" and item["mode"] == "mcp_doc":
        from app.modules.cloud_drive import feishu_mcp

        destination.write(feishu_mcp.fetch(access, item["remote"]))
        return
    if provider == "feishu" and item["mode"] == "docx":
        data = providers.api(
            "GET",
            FEISHU + "/docx/v1/documents/" + item["remote"] + "/raw_content",
            headers=_headers(access),
        )
        text = (data.get("data") or {}).get("content")
        if not isinstance(text, str) or not text.strip() or len(text.encode()) > limit:
            raise CapabilityUnsupported(msg("drive.unsupported"))
        destination.write(text.encode())
        return
    deadline = time.monotonic() + 90
    url, headers = _download(provider, access, item)
    for _ in range(4):
        with providers.request("GET", _safe_download(provider, url), headers=headers) as response:
            if response.is_redirect:
                location = response.headers.get("location")
                if not location or location.startswith(("#", "?")):
                    raise CapabilityUnsupported(msg("drive.unavailable"))
                url = _safe_download(provider, urljoin(url, location))
                if access in url or httpx.URL(url).params.get("access_token"):
                    raise CapabilityUnsupported(msg("drive.unavailable"))
                # Never forward a bearer or a token-bearing query to a redirect destination.
                headers = {"User-Agent": BAIDU_AGENT} if provider == "baidu" else {}
                continue
            if "text/html" in response.headers.get("content-type", "").lower():
                raise CapabilityUnsupported(msg("drive.unsupported"))
            for block in providers.chunks(response, limit, deadline):
                destination.write(block)
            if not destination.tell() or (
                item["mode"] == "file"
                and item["size_bytes"]
                and destination.tell() != item["size_bytes"]
            ):
                raise Conflict(msg("drive.changed"))
            return
    raise CapabilityUnsupported(msg("drive.unavailable"))
