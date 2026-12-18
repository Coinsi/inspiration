"""Resolve application-owned messages at the HTTP boundary, including regional locales."""

import json
import re
from contextvars import ContextVar
from functools import cache, lru_cache
from pathlib import Path

from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Receive, Scope, Send
from starlette.types import Message as ASGIMessage

ROOT = Path(__file__).resolve().parents[1] / "locales"
DEFAULT = "zh"
_request_language = ContextVar("request_language", default=DEFAULT)
LANGUAGES = json.loads((ROOT / "languages.json").read_text(encoding="utf-8"))
TOKEN = re.compile(r"{{\s*(\w+)\s*}}")


def current_language() -> str:
    return _request_language.get()


def match_language(tag: str) -> str | None:
    tag = tag.strip().replace("_", "-").lower()
    while tag:
        for code in LANGUAGES:
            if code.lower() == tag:
                return code
        tag = tag.rpartition("-")[0]
    return None


def preferred_language(header: str | None) -> str:
    choices = []
    for part in (header or "").split(","):
        tag, *params = part.strip().split(";")
        quality = 1.0
        for param in params:
            name, _, value = param.strip().partition("=")
            if name.lower() == "q":
                try:
                    quality = float(value)
                except ValueError:
                    quality = 0
        locale = match_language(tag)
        if locale and 0 < quality <= 1:
            choices.append((quality, locale))
    return max(choices, key=lambda item: item[0])[1] if choices else DEFAULT


class LocaleMiddleware:
    """Keep the negotiated locale available to async routes and synchronous dependencies."""

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        locale = preferred_language(Headers(scope=scope).get("Accept-Language"))
        token = _request_language.set(locale)

        async def send_with_language(event: ASGIMessage):
            if event["type"] == "http.response.start" and scope["path"].startswith("/api/"):
                headers = MutableHeaders(scope=event)
                if "application/json" in headers.get("content-type", ""):
                    headers.setdefault("Content-Language", LANGUAGES[locale]["tag"])
                    if "accept-language" not in {
                        v.strip().lower() for v in headers.get("Vary", "").split(",")
                    }:
                        headers.add_vary_header("Accept-Language")
            await send(event)

        try:
            await self.app(scope, receive, send_with_language)
        finally:
            _request_language.reset(token)


@cache
def catalog(locale: str, resource: str = "errors") -> dict[str, str]:
    return json.loads((ROOT / locale / (resource + ".json")).read_text(encoding="utf-8"))


class Message(str):
    key: str
    values: dict
    resource: str

    def render(self, locale: str) -> str:
        template = catalog(locale, self.resource).get(
            self.key, catalog(DEFAULT, self.resource)[self.key]
        )
        return TOKEN.sub(lambda m: str(render_labels(self.values[m[1]], locale)), template)


def _message(resource: str, key: str, values: dict) -> Message:
    template = catalog(DEFAULT, resource)[key]
    text = TOKEN.sub(lambda m: str(values[m[1]]), template)
    result = Message(text)
    result.resource, result.key, result.values = resource, key, values
    return result


def msg(key: str, **values) -> Message:
    return _message("errors", key, values)


def label_ref(key: str, **values) -> Message:
    """Mark built-in catalog entries at import time and retain their source text for workers."""
    return _message("labels", key, values)


def display(key: str, **values) -> str:
    return label_ref(key, **values).render(_request_language.get())


def render_labels(value, locale=None):
    """Render marked application copy, leaving user values and provider diagnostics untouched."""
    locale = locale or _request_language.get()
    if isinstance(value, Message):
        return value.render(locale)
    if isinstance(value, list):
        return [render_labels(item, locale) for item in value]
    if isinstance(value, dict):
        return {key: render_labels(item, locale) for key, item in value.items()}
    return value


@lru_cache(maxsize=1)
def _command_aliases() -> dict[str, str]:
    aliases = {}
    for locale in LANGUAGES:
        path = ROOT / locale / "commands.json"
        for intent, phrases in json.loads(path.read_text(encoding="utf-8")).items():
            for phrase in phrases:
                aliases[_command_form(phrase)] = intent
    return aliases


def _command_form(value: str) -> str:
    # Match the whole command. Never join fragments separated by punctuation.
    return " ".join(value.strip().rstrip("。.!！").casefold().split())


_QUESTIONS = frozenset("?？﹖؟¿⁇⁈⁉‽")


def command_question(text: str) -> bool:
    """A question about a command is a query, even in a pending review."""
    return bool(_QUESTIONS.intersection(text)) and _question_subject(text) is not None


def _question_subject(text: str) -> str | None:
    plain = "".join(ch for ch in text if ch not in _QUESTIONS)
    return _command_aliases().get(_command_form(plain))


def command_intent(text: str) -> str | None:
    if _QUESTIONS.intersection(text):
        return "progress" if _question_subject(text) == "progress" else None
    return _command_aliases().get(_command_form(text))
