"""Exercise real projections, control fencing and both model stream readers."""

# ruff: noqa: F811
import io
import json
import uuid
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.adapters.assist import streaming
from app.models.conversation import ConversationMessage
from app.models.harness import ProductionEvent, ProductionRun, ProductionTask
from app.modules.admin import trace
from app.modules.conversation import production
from app.modules.harness import service
from app.modules.harness.live_progress import writer
from tests.test_harness_conversation import conversation
from tests.test_harness_preview import _start, partial
from tests.test_media_workflow import studio  # noqa: F401


@pytest.mark.parametrize("sdk", [False, True])
def test_productive_stream_may_pass_four_minutes_but_stalls_and_total_are_bounded(sdk, monkeypatch):
    clock = SimpleNamespace(now=0)
    monkeypatch.setattr(streaming, "time", SimpleNamespace(monotonic=lambda: clock.now))

    def read(values):
        clock.now = 0

        def chunks():
            for start, text in values:
                clock.now = start
                yield {"choices": [{"delta": {"content": text}}]}
            yield {"choices": [{"finish_reason": "stop"}]}

        if sdk:
            return streaming.read_sdk_completion(chunks())[0]

        class Stream(io.BytesIO):
            headers = {"Content-Type": "text/event-stream"}
            records = chunks()

            def readline(self, size):
                if self.tell() == 0:
                    frame = next(self.records, None)
                    if frame is None:
                        return b""
                    self.write(b" ")
                    return b"data: " + json.dumps(frame).encode() + b"\n"
                self.seek(0)
                return b"\n"

        return streaming.read_completion(Stream())[0]

    assert read([(1, "开"), (210, "始"), (320, "了")]) == "开始了"
    with pytest.raises(streaming.StreamIdle):
        read([(1, "a"), (160, ""), (242, "")])
    with pytest.raises(streaming.StreamLimit):
        read([(n, "a") for n in range(0, 1250, 100)])
    with streaming.progress(None, deadline=305), pytest.raises(streaming.StreamLimit):
        read([(1, "a"), (190, "b"), (310, "c")])
    assert read([(1, "a"), (190, "b"), (310, "c")]) == "abc"


def test_retry_refresh_next_attempt_and_accepted_answer(studio):
    sessions, ticket, mid = _start(studio)
    rid = uuid.UUID(ticket["run_id"])
    with sessions.begin() as db:
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        task.state = {**task.state, "web_sources": [{"url": "https://example.org"}]}
    writer(sessions, ticket)(partial("可以继续阅读的片段"))
    with sessions.begin() as db:
        assert service.finish_attempt(
            db, ticket, status="queued",
            error={"code": "PROVIDER_ERROR", "model_retry": {"number": 1},
                   "message_key": "adapters.streamIdle", "message": "DO_NOT_EXPOSE_PROVIDER_BODY"},
        )

    def view():
        with sessions() as db:
            msg = db.get(ConversationMessage, mid)
            production.refresh(db, db.get(production.Conversation, msg.conversation_id), [msg])
            return msg.content, msg.context["production"]

    text, state = view()
    assert text == "可以继续阅读的片段" and state["incomplete_reply"]
    assert not state["streaming_reply"] and len(state["web_sources"]) == 1
    with sessions.begin() as db:
        current = service.claim(db, rid)
    with sessions() as db:
        records = trace.attempts(db, rid, uuid.UUID(ticket["task_id"]), 0, 10)
        assert records["items"][-1]["stream_reason"] == "idle"
        assert "DO_NOT_EXPOSE_PROVIDER_BODY" not in str(records)
    assert view()[0] == text
    writer(sessions, current)(partial("新片段"))
    active, state = view()
    assert active == "新片段" and state["previous_fragment"] == text and state["streaming_reply"]
    with sessions.begin() as db:
        assert service.finish_attempt(db, current, status="succeeded", result={"message": "验证后正文"})
    content, state = view()
    assert content == "验证后正文" and not state["previous_fragment"]
    assert not state["streaming_reply"] and not state["incomplete_reply"]


def test_progress_does_not_mutate_and_cancel_retains_partial_across_late_result(studio):
    client, _, ids = studio
    sessions, ticket, mid = _start(studio)
    rid = uuid.UUID(ticket["run_id"])
    writer(sessions, ticket)(partial("保留到这里"))
    with sessions.begin() as db:
        cid = db.get(ConversationMessage, mid).conversation_id
        other = conversation(db, ids).id
        run = db.get(ProductionRun, rid)
        version = (run.revision, run.event_sequence)
    base = f"/api/v1/projects/{ids['project']}/conversations"
    url = f"{base}/{cid}/runs/{rid}/progress"
    assert client.get(f"{base}/{other}/runs/{rid}/progress").status_code == 404
    for _ in range(2):
        r = client.get(url)
        assert r.status_code == 200 and r.json()["status"] == "running" and r.json()["text"]
    with sessions() as db:
        run = db.get(ProductionRun, rid)
        assert (run.revision, run.event_sequence) == version
        assert list(db.scalars(select(ConversationMessage.id).where(
            ConversationMessage.conversation_id == cid))) == [mid]
    command = {"action": "cancel", "origin": "composer_stop", "request_key": str(uuid.uuid4())}
    for _ in range(2):
        out = client.post(f"{base}/{cid}/messages/{mid}/control", json=command)
        assert out.status_code == 200, out.text
    assert client.get(url).json()["status"] == "canceled"
    with sessions.begin() as db:
        assert not service.finish_attempt(
            db, ticket, status="succeeded", result={"message": "不能强行提交"})
    writer(sessions, ticket)(partial("不能覆盖"))
    with sessions() as db:
        msg = db.get(ConversationMessage, mid)
        assert msg.status == "cancelled" and msg.content == "保留到这里"
        assert msg.context["production"]["incomplete_reply"]
        [evt] = db.scalars(select(ProductionEvent).where(
            ProductionEvent.run_id == rid, ProductionEvent.kind == "user.cancel"
        )).all()
        assert evt.payload["origin"] == "composer_stop"
        events = trace._events(db, db.get(ProductionRun, rid), None, 10)
        [stop] = [item for item in events if item["kind"] == "user.cancel"]
        assert stop["cancel_origin"] == "composer_stop"
        assert "request" not in stop and "payload" not in stop
