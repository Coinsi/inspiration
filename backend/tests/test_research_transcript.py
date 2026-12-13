"""The chat locator and file preview must refer to identical published cue text."""

import uuid

from app.models.transcription import TranscriptionRun
from app.modules.harness import text_tools
from app.modules.tools.contracts import ToolContext
from tests import test_harness_transcription_tools as protocol
from tests.test_harness_context import context
from tests.test_harness_transcription_tools import register  # noqa: F401
from tests.test_media_workflow import studio  # noqa: F401


def test_read_hit_after_preview_and_open_same_offset(studio, monkeypatch):  # noqa: F811
    client, _, _ = studio
    sessions, ids, _, _, _, _, tid = protocol.start(studio, monkeypatch)
    cues = [
        {"id": str(uuid.uuid4()), "text": f"字幕🍃{i}。", "start_ms": 0, "end_ms": 250}
        for i in range(101)
    ]
    cues[95]["text"] = "江雪在北港归还信物。"
    with sessions.begin() as db:
        row = db.get(TranscriptionRun, tid)
        row.raw_cues, row.cues = [{**cues[0], "text": "未采用的识别结果"}], cues
        row.status, row.completed = "ready", 1
    with sessions() as db:
        ctx, tools = context(db, ids), ToolContext()
        query = text_tools.SearchText(kind="transcription", query="北港")
        result = text_tools.search_text(db, ctx, tools, query)
        (hit,) = result["hits"]
        assert hit["offset"] == "\n".join(c["text"] for c in cues).index("北港")
        tools.input_context["text_matches"] = [hit]
        (source,) = text_tools.read_context(
            db, ctx, tools, text_tools.ReadContext(hits=[hit["hit"]], before=0)
        )["sources"]
        assert source["text"].startswith("北港归还信物")
        assert not text_tools.search_text(
            db, ctx, tools, text_tools.SearchText(kind="transcription", query="未采用")
        )["hits"]
    url = f"/api/v1/projects/{ids['project']}/production/resources/transcription/{tid}"
    preview = client.get(url).json()["item"]
    assert "content" not in preview and len(preview["preview"]) == 4
    page = client.get(
        url,
        params={
            "offset": hit["offset"],
            "expected_updated_at": hit["expected_updated_at"],
            "plain_text": "true",
        },
    )
    assert page.status_code == 200
    assert page.json()["item"]["content"] == source["text"]
