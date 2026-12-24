"""Credential-free public documents and narrowly scoped search providers."""

from __future__ import annotations

import hashlib
import html
import io
import ipaddress
import json
import re
import socket
import time
from html.parser import HTMLParser
from urllib.parse import parse_qsl, quote, unquote, urljoin, urlsplit, urlunsplit

import httpx
from PIL import Image, ImageOps, UnidentifiedImageError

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


def _body(response, deadline, limit=MAX_BODY):
    response.raise_for_status()
    if response.headers.get("content-encoding", "identity").lower() != "identity":
        raise ValueError
    if int(response.headers.get("content-length", 0)) > limit:
        raise ValueError
    data = bytearray()
    for part in response.iter_raw(32768):
        if time.monotonic() > deadline or len(data) + len(part) > limit:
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


def _request_public(url, accept, limit):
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
                        "Accept": accept,
                    },
                    extensions={"sni_hostname": host},
                ) as response:
                    if response.is_redirect and response.headers.get("location"):
                        url = urljoin(url, response.headers["location"])
                        continue
                    mime = response.headers.get("content-type", "").split(";")[0].lower().strip()
                    return _body(response, deadline, limit), mime, url, response.charset_encoding
    except (httpx.HTTPError, httpx.InvalidURL, ValueError, OSError, AssertionError):
        pass
    raise CapabilityUnsupported(msg("web.readFailed"))


def read(url):
    try:
        return parse_document(
            *_request_public(url, "text/html, text/plain, text/markdown", MAX_BODY)
        )
    except (ValueError, AssertionError):
        raise CapabilityUnsupported(msg("web.readFailed")) from None


def preview(url):
    """Return only bounded, flattened JPEG bytes. No SVG, tracking requests or EXIF."""
    try:
        raw, mime, _, _ = _request_public(
            url, "image/jpeg,image/png,image/webp,image/gif", 5_000_000
        )
        if mime not in {"image/jpeg", "image/png", "image/webp", "image/gif"}:
            raise ValueError
        with Image.open(io.BytesIO(raw), formats=["JPEG", "PNG", "WEBP", "GIF"]) as im:
            if im.width * im.height > 16_000_000 or min(im.size) < 32:
                raise ValueError
            im.thumbnail((1024, 1024))
            out = io.BytesIO()
            ImageOps.exif_transpose(im).convert("RGB").save(out, "JPEG", quality=84)
            return out.getvalue()
    except (ValueError, OSError, SyntaxError, Image.DecompressionBombError, UnidentifiedImageError):
        raise CapabilityUnsupported(msg("web.previewFailed")) from None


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
    if value.startswith("//"):
        value = "https:" + value
    elif value.startswith("http://"):
        value = "https://" + value[7:]
    return public_url(value)


def canonical(value):
    """Comparison key only. Preserve parameters needed to reach the original page."""
    url = urlsplit(value)
    host = url.hostname or ""
    if host in ("youtu.be", "www.youtube.com", "youtube.com", "m.youtube.com"):
        video = ""
        if host == "youtu.be":
            video = url.path.strip("/")
        elif url.path == "/watch":
            video = dict(parse_qsl(url.query)).get("v", "")
        elif match := re.fullmatch(r"/(?:shorts|live|embed)/([\w-]{11})/?", url.path, re.ASCII):
            video = match[1]
        if video not in ("videoseries", "live_stream") and re.fullmatch(
            r"[\w-]{11}", video, re.ASCII
        ):
            return f"youtube:{video}"
    if host in ("www.bilibili.com", "bilibili.com", "m.bilibili.com"):
        if m := re.fullmatch(r"/video/(BV[a-zA-Z0-9]{10}|av[0-9]{1,15})/?", url.path):
            return f"bilibili:{m[1]}:{dict(parse_qsl(url.query)).get('p', '1')}"
    params = sorted(
        (k, v) for k, v in parse_qsl(url.query)
        if not k.lower().startswith("utm_") and k.lower() not in {
            "gclid", "fbclid", "spm", "spm_id_from", "sourceid", "ref_src", "share_source",
        }
    )
    return repr((host.removeprefix("www."), url.path.rstrip("/"), params))


def source_id(url, kind="web", image=None):
    key = f"{kind}:{canonical(url)}"
    if image:
        key += ":" + canonical(image)
    return "w" + hashlib.sha256(key.encode()).hexdigest()[:10]


def _thumbnail(item):
    thumb = item.get("thumbnail") or item.get("thumbnail_src")
    if isinstance(thumb, dict):
        thumb = thumb.get("src") or thumb.get("original")
    if thumb:
        try:
            return _source_link(thumb)
        except (ValueError, TypeError):
            pass


def _video_info(item):
    details = item["video"] if isinstance(item.get("video"), dict) else {}
    raw = str(item.get("length") or details.get("duration") or item.get("duration") or "")
    if re.fullmatch(r"[0-9]{1,6}(?:[.]0+)?", raw):
        minutes, seconds = divmod(int(raw.split(".")[0]), 60)
        raw = f"{minutes}:{seconds:02d}"
    duration = raw if re.fullmatch(r"(?:\d{1,3}:)?\d{1,3}:[0-5]\d", raw) else None
    author = _clean(item.get("author") or details.get("creator") or details.get("publisher"), 80)
    return {k: v for k, v in (("duration", duration), ("author", author)) if v}


def _video_candidate(item, url, key):
    """Reject mixed-in landing pages without requiring an embeddable player."""
    if item.get("kind") in ("web", "image", "article", "channel", "playlist"):
        return False
    # The web-index fallback also returns real watch pages marked "general".
    if key.startswith(("youtube:", "bilibili:")):
        return True
    if item.get("category") in ("images", "news", "general"):
        return False
    parsed = urlsplit(url)
    host = (parsed.hostname or "").removeprefix("www.")
    if host in (
        "space.bilibili.com", "search.bilibili.com", "youtu.be", "youtube.com", "m.youtube.com",
    ):
        return False
    if host in ("bilibili.com", "m.bilibili.com"):
        return bool(re.fullmatch(r"/bangumi/play/ep[0-9]+/?", parsed.path))
    return bool(parsed.path.strip("/") or parsed.query)


def _results(items, limit, images, *, videos=False):
    result, seen = [], set()
    kind = "image" if images else "video" if videos else "web"
    for item in items:
        if not isinstance(item, dict):
            continue
        try:
            url = _source_link(item["url"])
            image = _source_link(item["img_src"]) if images else None
        except (KeyError, ValueError, TypeError):
            continue
        key = canonical(image or url)
        if videos and not _video_candidate(item, url, key):
            continue
        if key in seen:
            continue
        seen.add(key)
        thumb = _thumbnail(item) if videos or images else None
        if videos and not thumb and key.startswith("youtube:"):
            # Use only a validated public watch ID. Never pass through embed HTML.
            thumb = "https://i.ytimg.com/vi/" + key.split(":")[1] + "/hqdefault.jpg"
        result.append(
            {
                "id": source_id(url, kind, image),
                "kind": kind,
                "url": url,
                "title": _clean(item.get("title"), 180) or urlsplit(url).hostname,
                "snippet": _clean(item.get("content") or item.get("description"), 340),
                "published": _clean(item.get("publishedDate") or item.get("age"), 40) or None,
                **({"image_url": image} if image else {}),
                **({"thumbnail_url": thumb} if thumb else {}),
                **(_video_info(item) if videos else {}),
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


def check_query(query):
    if (
        query.startswith(("!", ":", "<", ">")) or "!!" in query
        or _SECRET.search(unquote(unquote(query)))
        or "://" in unquote(query)
        or any(c in query for c in "\r\n\x00")
    ):
        raise CapabilityUnsupported(msg("web.privateQuery"))


def _watch_pages(endpoint, params, limit):
    """Fallback within the bundled service. Ignore articles, channels and search pages."""
    site = "www.bilibili.com/video" if params["language"] == "zh-CN" else "www.youtube.com/watch"
    raw = _json(
        endpoint, {**params, "engines": "bing,google,yahoo,brave,duckduckgo",
                   "q": f"{params['q']} site:{site}"},
        {"X-Real-IP": "127.0.0.1"},
    )
    matches = _results(raw["results"], 40, False, videos=True)
    return [s for s in matches if canonical(s["url"]).startswith(("bilibili:", "youtube:"))][:limit]


def search(query, images, limit, *, videos=False):
    check_query(query)
    try:
        if key := settings.web_brave_api_key:
            base = "https://api.search.brave.com/res/v1/"
            raw = _json(
                base + ("videos" if videos else "images" if images else "web") + "/search",
                {"q": query, "count": limit, "safesearch": "strict"},
                {"X-Subscription-Token": key},
            )
            data = (raw if images or videos else raw.get("web", {})).get("results", [])
            if images:
                data = [{**item, "img_src": item.get("properties", {}).get("url")} for item in data]
            return "Brave", _results(data, limit, images, videos=videos)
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
                    "bilibili,youtube,bing videos" if videos else
                    "bing images,google images,baidu images,brave.images,wikicommons.images,flickr"
                    if images
                    else "bing,google,yahoo,brave,duckduckgo,wikipedia"
                ),
            }
            try:
                raw = _json(endpoint, params, {"X-Real-IP": "127.0.0.1"})
                results = _results(raw["results"], limit, images, videos=videos)
                if not results and videos and endpoint == "http://search:8080/search":
                    results = _watch_pages(endpoint, params, limit)
                if not results and raw.get("unresponsive_engines"):
                    raise ValueError
                return "SearXNG", results
            except _SEARCH_ERRORS:
                # Only the bundled gateway already includes Wikimedia. A custom
                # provider must never fail over to an unintended third party.
                if endpoint != "http://search:8080/search":
                    raise
        if videos:
            # A page from the text index is not evidence of a playable video.
            raise ValueError
        return "Wikimedia", _results(_wiki(query, images, limit), limit, images)
    except _SEARCH_ERRORS:
        raise CapabilityUnsupported(msg("web.searchFailed")) from None
