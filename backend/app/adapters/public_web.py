"""Credential-free public documents and narrowly scoped search providers."""

from __future__ import annotations

import html
import ipaddress
import json
import re
import socket
import time
from html.parser import HTMLParser
from urllib.parse import quote, unquote, urljoin, urlsplit, urlunsplit

import httpx

from app.core.config import settings
from app.core.errors import CapabilityUnsupported
from app.core.localization import msg

USER_AGENT = "InspirationResearch/1.0 (+https://coinisi.com/)"
MAX_BODY = 1_500_000
MAX_TEXT = 50_000
_SEARCH_ERRORS = (
    httpx.HTTPError,
    httpx.InvalidURL,
    OSError,
    ValueError,
    KeyError,
    TypeError,
    AttributeError,
)
_SECRET = re.compile(
    r"(?i)(?:\b(?:api[_-]?key|auth(?:orization)?|password|token|signature|session|secret|"
    r"(?:access|auth|id|refresh|session)[_-]?token|access[_-]?key|x-amz-[\w-]+|x-goog-[\w-]+|"
    r"sig|cookie|key|secret[_-]?key)[\\'\x22]*\s*[:=]|\bbearer\s+\S+|"
    r"\b(?:sk|ghp|gho|github_pat|AIza)[_-][\w-]{12,}|[\w.+-]+@[\w.-]+\.\w{2,}|"
    r"\b[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\b)"
)
_SPECIAL = tuple(
    ipaddress.ip_network(s)
    for s in (
        "64:ff9b::/96",
        "64:ff9b:1::/48",
        "2001::/32",
        "2002::/16",
        "::ffff:0:0/96",
    )
)


def public_url(raw: str) -> str:
    """Normalize once; never accept an authority containing credentials or an IP literal."""
    if not raw or len(raw) > 2048 or any(ord(c) < 33 or c == "\\" for c in raw):
        raise ValueError
    url = urlsplit(raw)
    if (
        url.scheme != "https"
        or not url.hostname
        or url.port not in (None, 443)
        or "@" in url.netloc
    ):
        raise ValueError
    host = url.hostname.rstrip(".").encode("idna").decode().lower()
    if (
        "." not in host
        or len(host) > 253
        or not re.fullmatch(r"[\w.-]+\.[a-z][a-z0-9-]+", host)
        or host.split(".")[-1] in {"internal", "local", "lan", "test", "localhost", "onion"}
        or _SECRET.search(unquote(unquote(raw)))
    ):
        raise ValueError
    return urlunsplit(("https", host, url.path or "/", url.query, ""))


def _address(host):
    records = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    addresses = [ipaddress.ip_address(r[4][0]) for r in records]
    if not addresses or any(
        not ip.is_global
        or ip.is_reserved
        or ip.is_multicast
        or ip.is_private
        or (ip.version == 6 and (ip.is_site_local or any(ip in n for n in _SPECIAL)))
        for ip in addresses
    ):
        raise ValueError
    return str(min(addresses, key=lambda ip: ip.version))


def _body(response, deadline):
    response.raise_for_status()
    if response.headers.get("content-encoding", "identity").lower() != "identity":
        raise ValueError
    if int(response.headers.get("content-length", 0)) > MAX_BODY:
        raise ValueError
    data = bytearray()
    for part in response.iter_raw(32768):
        if time.monotonic() > deadline or len(data) + len(part) > MAX_BODY:
            raise ValueError
        data.extend(part)
    return bytes(data)


class Article(HTMLParser):
    SKIP = {"script", "style", "nav", "noscript", "template", "iframe", "svg", "footer", "form"}
    BLOCKS = {"article", "main", "p", "div", "li", "tr", "br", "h1", "h2", "h3", "h4", "section"}

    def __init__(self):
        super().__init__()
        self.hidden = []
        self.in_title = False
        self.title = ""
        self.chunks = []

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.hidden.append(tag)
        if not self.hidden:
            if tag == "title":
                self.in_title = True
            if tag in self.BLOCKS:
                self.chunks.append("\n")

    def handle_endtag(self, tag):
        if self.hidden and self.hidden[-1] == tag:
            self.hidden.pop()
        if tag == "title":
            self.in_title = False
        if not self.hidden and tag in self.BLOCKS:
            self.chunks.append("\n")

    def handle_data(self, data):
        if not self.hidden:
            if self.in_title:
                self.title += data
            else:
                self.chunks.append(data)


def parse_document(content, mime, url, charset=None):
    if mime not in {"text/plain", "text/html", "application/xhtml+xml", "text/markdown"}:
        raise ValueError
    charset = (charset or "utf-8").lower()
    text = content.decode(
        charset
        if charset in {"utf-8", "gb2312", "gbk", "gb18030", "big5", "iso-8859-1", "windows-1252"}
        else "utf-8",
        "replace",
    )
    title = ""
    if mime in {"text/html", "application/xhtml+xml"}:
        parser = Article()
        parser.feed(text)
        parser.close()
        text, title = "".join(parser.chunks), parser.title
    text = "\n".join(" ".join(line.split()) for line in text.splitlines() if line.strip())
    if not text or "\x00" in text:
        raise ValueError
    return {
        "title": " ".join(title.split())[:180] or urlsplit(url).hostname,
        "url": url,
        "text": text[:MAX_TEXT],
        "truncated": len(text) > MAX_TEXT,
    }


def read(url):
    """No ambient proxies or cookies. Resolve and pin every hop, keeping SNI and Host."""
    deadline = time.monotonic() + 15
    try:
        for _ in range(4):
            url = public_url(url)
            target = httpx.URL(url)
            host = target.raw_host.decode("ascii")
            address = _address(host)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ValueError
            with httpx.Client(trust_env=False, timeout=min(remaining, 7)) as client:
                with client.stream(
                    "GET",
                    target.copy_with(host=address),
                    headers={
                        "Host": host,
                        "User-Agent": USER_AGENT,
                        "Accept-Encoding": "identity",
                        "Accept": "text/html, text/plain, text/markdown",
                    },
                    extensions={"sni_hostname": host},
                ) as response:
                    if response.is_redirect and response.headers.get("location"):
                        url = urljoin(url, response.headers["location"])
                        continue
                    mime = response.headers.get("content-type", "").split(";")[0].lower().strip()
                    return parse_document(
                        _body(response, deadline), mime, url, response.charset_encoding
                    )
    except (httpx.HTTPError, httpx.InvalidURL, ValueError, OSError, AssertionError):
        pass
    raise CapabilityUnsupported(msg("web.readFailed"))


def _json(endpoint, params, headers=None):
    # Only fixed endpoints and the administrator's search service are reachable here.
    with (
        httpx.Client(trust_env=False, timeout=9) as client,
        client.stream(
            "GET",
            endpoint,
            params=params,
            headers={
                "User-Agent": USER_AGENT,
                "Accept": "application/json",
                "Accept-Encoding": "identity",
                **(headers or {}),
            },
        ) as response,
    ):
        return json.loads(_body(response, time.monotonic() + 12))


def _clean(text, limit):
    return " ".join(html.unescape(re.sub(r"<[^>]{1,250}>", "", str(text or ""))).split())[:limit]


def _source_link(value):
    # Some image indexes still emit an HTTP landing page alongside an HTTPS
    # image. Only return a normalized TLS link. Never try a plaintext fallback.
    value = str(value)
    if value.startswith("http://"):
        value = "https://" + value[7:]
    return public_url(value)


def _results(items, limit, images):
    result, seen = [], set()
    for item in items:
        if not isinstance(item, dict):
            continue
        try:
            url = _source_link(item["url"])
            image = _source_link(item["img_src"]) if images else None
        except (KeyError, ValueError, TypeError):
            continue
        if url in seen:
            continue
        seen.add(url)
        result.append(
            {
                "url": url,
                "title": _clean(item.get("title"), 180) or urlsplit(url).hostname,
                "snippet": _clean(item.get("content") or item.get("description"), 340),
                "published": _clean(item.get("publishedDate") or item.get("age"), 40) or None,
                **({"image_url": image} if image else {}),
            }
        )
        if len(result) >= limit:
            break
    return result


def _wiki(query, images, limit):
    lang = "zh" if re.search(r"[\u3400-\u9fff]", query) else "en"
    base = "https://commons.wikimedia.org" if images else f"https://{lang}.wikipedia.org"
    params = {"action": "query", "format": "json", "formatversion": 2}
    if images:
        data = _json(
            base + "/w/api.php",
            {
                **params,
                "generator": "search",
                "gsrsearch": query,
                "gsrnamespace": 6,
                "gsrlimit": limit,
                "prop": "imageinfo",
                "iiprop": "url|mime",
            },
        )
        for page in data.get("query", {}).get("pages", []):
            for file in page.get("imageinfo", []):
                if file.get("mime", "").startswith("image/"):
                    yield {
                        "title": page["title"],
                        "url": file["descriptionurl"],
                        "img_src": file["url"],
                    }
    else:
        data = _json(
            base + "/w/api.php", {**params, "list": "search", "srsearch": query, "srlimit": limit}
        )
        for page in data["query"]["search"]:
            yield {
                "title": page["title"],
                "content": page.get("snippet"),
                "url": base + "/wiki/" + quote(page["title"].replace(" ", "_")),
            }


def search(query, images, limit):
    if (
        _SECRET.search(unquote(unquote(query)))
        or "://" in unquote(query)
        or any(c in query for c in "\r\n\x00")
    ):
        raise CapabilityUnsupported(msg("web.privateQuery"))
    try:
        if key := settings.web_brave_api_key:
            base = "https://api.search.brave.com/res/v1/"
            raw = _json(
                base + ("images" if images else "web") + "/search",
                {"q": query, "count": limit, "safesearch": "strict"},
                {"X-Subscription-Token": key},
            )
            data = (raw if images else raw.get("web", {})).get("results", [])
            if images:
                data = [{**item, "img_src": item.get("properties", {}).get("url")} for item in data]
            return "Brave", _results(data, limit, images)
        if endpoint := settings.web_search_endpoint:
            # Pin engines instead of inheriting a browser's (or an installation's)
            # disabled-engine preferences. Do not pass through SearXNG bang syntax.
            query = " ".join(word.lstrip("!?:<>") for word in query.split()).strip()
            if not query:
                raise ValueError
            language = "zh-CN" if re.search(r"[\u3400-\u9fff]", query) else "en"
            params = {
                "q": query,
                "format": "json",
                "language": language,
                "safesearch": 2,
                "engines": (
                    "bing images,google images,baidu images,brave.images,wikicommons.images,flickr"
                    if images
                    else "bing,google,yahoo,brave,duckduckgo,wikipedia"
                ),
            }
            try:
                raw = _json(endpoint, params, {"X-Real-IP": "127.0.0.1"})
                results = _results(raw["results"], limit, images)
                if not results and raw.get("unresponsive_engines"):
                    raise ValueError
                return "SearXNG", results
            except _SEARCH_ERRORS:
                # Only the bundled gateway already includes Wikimedia. A custom
                # provider must never fail over to an unintended third party.
                if endpoint != "http://search:8080/search":
                    raise
        return "Wikimedia", _results(_wiki(query, images, limit), limit, images)
    except _SEARCH_ERRORS:
        raise CapabilityUnsupported(msg("web.searchFailed")) from None
