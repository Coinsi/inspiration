import io
import json

import pytest

from app.adapters.assist.streaming import (
    MAX_REPLY_BYTES,
    progress,
    read_completion,
    read_sdk_completion,
)
from app.core.errors import CapabilityUnsupported
from app.modules.harness.live_progress import preview
from app.modules.harness.prompt_budget import bounded


def response(events):
    result = io.BytesIO(events.encode())
    result.headers = {"Content-Type": "text/event-stream; charset=utf-8"}
    return result


def event(value):
    return "data: " + json.dumps(value, ensure_ascii=False) + "\n\n"


def test_stream_delivers_deltas_and_usage_before_returning():
    seen = []
    stream = response(
        ": heartbeat\n\n"
        + event({"choices": [{"delta": {"content": "你"}}]})
        + event({"choices": [{"delta": {"content": "好"}, "finish_reason": "stop"}]})
        + event({"choices": [], "usage": {"total_tokens": 9}})
        + "data: [DONE]\n\n"
    )
    with progress(seen.append):
        text, usage = read_completion(stream)
    assert seen == ["你", "你好"]
    assert text == "你好" and usage["total_tokens"] == 9


@pytest.mark.parametrize("sdk_reader", [False, True])
def test_reply_size_limit_uses_utf8_text_bytes(sdk_reader):
    content = "画" * (MAX_REPLY_BYTES // 3) + "x" * (MAX_REPLY_BYTES % 3)

    def read(tail):
        frames = [
            {"choices": [{"delta": {"content": content}}]},
            {"choices": [{"delta": {"content": tail}, "finish_reason": "stop"}]},
        ]
        if sdk_reader:
            return read_sdk_completion(frames)[0]
        return read_completion(response("".join(event(frame) for frame in frames)))[0]

    assert read("") == content
    with pytest.raises(ValueError, match="正文超过"):
        read("字")


@pytest.mark.parametrize("sdk_reader", [False, True])
def test_excessive_stream_metadata_has_its_own_limit(sdk_reader, monkeypatch):
    from app.adapters.assist import streaming

    monkeypatch.setattr(streaming, "MAX_TRANSPORT_BYTES", 512)
    frame = {"id": "x" * 512, "choices": [{"delta": {"content": "a"}, "finish_reason": "stop"}]}
    with pytest.raises(streaming.CompletionReadError, match="传输数据"):
        if sdk_reader:
            read_sdk_completion([frame])
        else:
            read_completion(response(event(frame)))


@pytest.mark.parametrize(
    "ending",
    [
        "",
        "data: [DONE]\n\n",
        event({"error": {"message": "bad"}}),
        event({"choices": [{"finish_reason": "length"}]}),
    ],
)
def test_incomplete_or_failed_stream_is_never_a_completed_action(ending):
    with pytest.raises(ValueError):
        read_completion(response(event({"choices": [{"delta": {"content": "{"}}]}) + ending))


def test_non_streaming_supplier_response_remains_supported():
    value = io.BytesIO(b'{"choices":[{"message":{"content":"ok"}}]}')
    value.headers = {"Content-Type": "application/json"}
    assert read_completion(value) == ("ok", None)


def test_stream_heartbeats_cannot_keep_request_alive_indefinitely(monkeypatch):
    ticks = iter([0, 241])
    monkeypatch.setattr("app.adapters.assist.streaming.time.monotonic", lambda: next(ticks))
    with pytest.raises(ValueError, match="时限"):
        read_completion(response(": heartbeat\n\n"))


def test_non_streaming_truncated_response_is_rejected():
    value = io.BytesIO(b'{"choices":[{"message":{"content":"{}"},"finish_reason":"length"}]}')
    value.headers = {"Content-Type": "application/json"}
    with pytest.raises(ValueError, match="未完整"):
        read_completion(value)


def test_preview_only_exposes_top_level_reply_not_tool_arguments():
    assert preview('{"kind":"finish","message":"hello') == "hello"
    assert preview('{"kind":"finish","intent":"draft","message":"正文') == "正文"
    assert preview('{"intent":"answer", "kind":"finish","message":"你好') == "你好"
    assert preview('{"intent":"image","kind":"finish","message":"假装出图') == ""
    assert preview('{"kind":"finish","intent":"unknown","message":"草稿') == ""
    assert preview('{"intent":"draft","kind":"tool","message":"保密') == ""
    assert preview('{"kind":"tool","arguments":{"message":"secret') == ""
    assert preview('{"kind":"plan","plan":{"message":"draft') == ""
    assert preview('{"kind":"finish","message":"a\\u4f') == "a"
    assert preview('{"kind":"finish","message":"a\\u4f60') == "a你"


@pytest.mark.parametrize("fields", [
    '"kind":"finish","search":{}',
    '"kind":"finish","intent":"answer","search":{}',
    '"search":{ },"kind":"finish","intent":"draft"',
    '"kind":"finish","search":{},"intent":"answer"',
    '"intent":"draft","search":{},"kind":"finish"',
])
def test_ordinary_reply_streams_with_explicit_no_search(fields):
    raw = "{" + fields + ',"message":"继续写'
    assert preview(raw, require_search=True) == "继续写"
    assert preview(raw) == "继续写"
    assert not preview(raw + '"}', require_search=True)


def test_stream_withholds_missing_or_nonempty_search_decisions():
    assert not preview('{"kind":"finish","message":"没有声明', require_search=True)
    for decision in ('{"video":1}', '{"web":2}', 'null'):
        assert not preview('{"kind":"finish","search":' + decision + ',"message":"尚未查证')


def test_request_budget_preserves_decisions_and_never_mutates_original():
    packet = {
        "context": {"facts": {"user_decision": ["keep this"]}, "history": ["x" * 100000]},
        "tools": [],
        "steps": [],
    }
    actual = bounded(packet, "system")
    assert actual["context"]["history"] == []
    assert packet["context"]["history"]
    assert actual["context"]["facts"] == packet["context"]["facts"]
    with pytest.raises(CapabilityUnsupported):
        bounded({"context": {"facts": {"user_decision": ["x" * 100000]}}}, "system")


def test_discovery_schema_not_repeated_in_history():
    packet = {
        "steps": [
            {
                "receipt": {
                    "tool": "capabilities.discover",
                    "data": [{"name": "x", "input_schema": {"big": "x" * 100000}}],
                }
            }
        ]
    }
    assert "input_schema" not in bounded(packet, "")["steps"][0]["receipt"]["data"][0]


def test_complete_message_is_published_only_after_commit_and_surrogate_pairs_are_buffered():
    assert preview('{"kind":"finish","message":"验证通过"}') == ""
    assert preview('{"kind":"finish","message":"验证通过",') == ""
    assert preview('{"kind":"finish","message":"hi\\ud83c') == "hi"
    assert preview('{"kind":"finish","message":"hi\\ud83c\\udfac') == "hi🎬"


def test_throttle_precedes_cumulative_string_copy(monkeypatch):
    from app.adapters.assist import streaming

    copied = []

    class Buffer(io.StringIO):
        def getvalue(self):
            copied.append(self.tell())
            return super().getvalue()

    monkeypatch.setattr(streaming, "StringIO", Buffer)
    clock = 0.0
    monkeypatch.setattr(streaming.time, "monotonic", lambda: clock)
    reply = streaming._Reply()
    seen = []
    with progress(seen.append, min_interval=0.4):
        for _ in range(4000):
            reply.consume({"choices": [{"delta": {"content": "a"}}]})
        clock = 0.41
        reply.consume({"choices": [{"delta": {"content": "b"}}]})
        reply.consume({"choices": [{"delta": {"content": "c"}, "finish_reason": "stop"}]})
    assert seen == ["a", "a" * 4000 + "b"]
    assert reply.result() == ("a" * 4000 + "bc", None)
    assert copied == [1, 4001, 4002]
