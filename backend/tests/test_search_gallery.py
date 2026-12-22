"""Exercise real harness checkpoints with deterministic public data, not paid models."""

import io
import uuid
from types import SimpleNamespace

import pytest
from PIL import Image
from sqlalchemy import select

from app.adapters import public_web, search_results
from app.core.errors import CapabilityUnsupported, Conflict, Forbidden, NotFound
from app.models.conversation import Conversation, ConversationMessage
from app.models.harness import ProductionRun, ProductionTask
from app.modules.conversation import router, service
from app.modules.conversation.schemas import SearchReference, Send
from app.modules.harness import kernel, web_tools
from tests.test_agent_authoring import Author
from tests.test_harness_context import context
from tests.test_media_workflow import studio  # noqa: F401

PAGE = "https://www.youtube.com/watch?v=abcdefghijk"
POSTER = "https://photos.example.org/cover.jpg"


def video():
    return {
        "url": PAGE,
        "thumbnail": POSTER,
        "title": "<b>Movement</b>",
        "length": 125,
        "author": "Test",
        "iframe_src": "https://host.invalid/fake",
    }


def test_video_providers_and_no_silent_text_downgrade(monkeypatch):
    calls = []

    def fake(endpoint, params, headers):
        calls.append((endpoint, params))
        if "brave.com" in endpoint:
            return {
                "results": [
                    {
                        "url": PAGE,
                        "thumbnail": {"src": POSTER},
                        "video": {"creator": "Test", "duration": "02:05"},
                    }
                ]
            }
        return {"results": [video(), {**video(), "url": "https://youtu.be/abcdefghijk?t=2"}]}

    monkeypatch.setattr(public_web, "_json", fake)
    monkeypatch.setattr(public_web.settings, "web_brave_api_key", "")
    monkeypatch.setattr(public_web.settings, "web_search_endpoint", "http://search:8080/search")
    provider, (s,) = public_web.search("摄影", False, 6, videos=True)
    assert provider == "SearXNG" and "bilibili" in calls[0][1]["engines"]
    assert (s["kind"], s["title"], s["author"], s["duration"]) == (
        "video",
        "Movement",
        "Test",
        "2:05",
    )
    assert s["thumbnail_url"] == POSTER and "iframe_src" not in s
    monkeypatch.setattr(public_web.settings, "web_brave_api_key", "fake")
    provider, (b,) = public_web.search("shot", False, 6, videos=True)
    assert provider == "Brave" and calls[-1][0].endswith("/videos/search")
    assert b["thumbnail_url"] == POSTER and b["author"] == "Test" and s["id"] == b["id"]
    monkeypatch.setattr(public_web.settings, "web_brave_api_key", "")
    monkeypatch.setattr(public_web.settings, "web_search_endpoint", "")
    with pytest.raises(CapabilityUnsupported):
        public_web.search("shot", False, 6, videos=True)


def test_query_merge_partial_failures_and_safe_preflight(monkeypatch):
    calls = []

    def fake(q, *args):
        calls.append(q)
        if q == "miss":
            raise CapabilityUnsupported("down")
        return "sample", [
            {"url": "https://example.org/reference?utm_source=" + q, "title": "A"},
            {"url": "https://example.org/other", "title": "B"},
            {"url": "https://other.org/guide", "title": "C"},
        ]

    monkeypatch.setattr(public_web, "search", fake)
    with pytest.raises(CapabilityUnsupported):
        search_results.collect(["good", "access_token=secret"], "web", 6)
    assert not calls
    result = search_results.collect(["wide", "miss", "full"], "web", 6)
    assert [s["title"] for s in result["results"]] == ["A", "C", "B"]
    assert result["unavailable_queries"] == 1
    assert all(s["kind"] == "web" for s in result["results"])


def test_preview_is_bounded_decoded_and_ephemeral(monkeypatch):
    src = io.BytesIO()
    Image.new("RGB", (1200, 480)).save(src, "PNG")
    monkeypatch.setattr(
        public_web, "_request_public", lambda *a: (src.getvalue(), "image/png", "", "")
    )
    result = public_web.preview(POSTER)
    with Image.open(io.BytesIO(result)) as image:
        assert image.format == "JPEG" and image.width == 1024 and not image.getexif()
    monkeypatch.setattr(
        public_web, "_request_public", lambda *a: (b"<svg/>", "image/svg+xml", "", "")
    )
    with pytest.raises(CapabilityUnsupported):
        public_web.preview(POSTER)
    monkeypatch.setattr(search_results, "thumbnail", lambda source: result)
    s = public_web._results([video()], 1, False, videos=True)
    parts, shown = search_results.visual_parts(s, {"modalities": ["text"]})
    assert not shown and not any("image_url" in p for p in parts)
    parts, shown = search_results.visual_parts(
        s, {"modalities": ["image", "text"], "max_images": 1}
    )
    assert shown == [s[0]["id"]] and "视频封面" in parts[0]["text"]
    assert parts[1]["image_url"]["url"].startswith("data:image/jpeg;base64,")


def test_focus_cannot_finish_from_unread_snippets(studio, monkeypatch):  # noqa: F811
    author = Author(studio, monkeypatch, search_focus="web")
    link = "https://research.example.org/report"
    hits = public_web._results([{"url": link, "title": "Evidence", "content": "Snippet"}], 1, False)
    monkeypatch.setattr(public_web, "search", lambda *a: ("fixture", hits))
    monkeypatch.setattr(
        public_web,
        "read",
        lambda url: {
            "url": url,
            "text": "original",
            "title": "Article",
            "truncated": False,
        },
    )
    author.action(
        kind="tool", tool="capabilities.discover", arguments={"names": ["web.search", "web.read"]}
    )
    assert kernel.prepare_cloud_prompt(author.packets[0]).view["search_focus"] == "web"
    author.action(kind="tool", tool="web.search", arguments={"query": "research", "read_top": 0})
    task_id = author.action(kind="finish", message=f"Snippet [report]({link})")
    with author.sessions() as db:
        assert db.get(ProductionTask, task_id).status != "succeeded"
    author.action(kind="tool", tool="web.read", arguments={"url": link})
    author.action(kind="finish", message=f"Found [evidence]({link})")
    with author.sessions() as db:
        task = db.get(ProductionTask, task_id)
        assert task.status == "succeeded", (
            task.status,
            task.state.get("decision_feedback"),
            task.error,
        )
        assert task.state["web_sources"][0]["cited"]


def test_video_answer_persists_sources_and_pins_only_selected_result(studio, monkeypatch):  # noqa: F811
    author = Author(studio, monkeypatch, search_focus="video")
    hits = public_web._results([video()], 3, False, videos=True)
    sid = hits[0]["id"]
    monkeypatch.setattr(public_web, "search", lambda *a, **kw: ("fixture", hits))
    author.action(
        kind="tool", tool="capabilities.discover", arguments={"names": ["web.video_search"]}
    )
    author.action(kind="tool", tool="web.video_search", arguments={"query": "摄影"})
    task_id = author.action(kind="finish", message=f"**案例**\n![片段一](#ref-{sid})")
    with author.sessions.begin() as db:
        task = db.get(ProductionTask, task_id)
        assert task.status == "succeeded", (
            task.status,
            task.state.get("decision_feedback"),
            task.error,
        )
        message = db.get(ConversationMessage, author.message_id)
        assert message.context["production"]["web_sources"][0]["cited"]
        ctx = context(db, author.ids)
        ref = SearchReference(message_id=author.message_id, source_id=sid)
        with pytest.raises(Forbidden):
            web_tools.bind_references(db, uuid.uuid4(), [ref])
        with pytest.raises(NotFound):
            router.source_preview(
                message.conversation_id, author.message_id, "w0000000000", ctx, db
            )
        ref_data = Send(
            request_key=uuid.uuid4(), web_references=[ref], content="分析封面", mode="test"
        )
        cid = message.conversation_id
        service.send(db, ctx, cid, ref_data)
        service.send(db, ctx, cid, ref_data)
        follow = db.scalar(
            select(ConversationMessage).where(
                ConversationMessage.conversation_id == cid,
                ConversationMessage.role == "assistant",
                ConversationMessage.request_key == ref_data.request_key,
            )
        )
        run = db.get(ProductionRun, follow.execution_id)
        assert not run.context["allow_web"]
        assert run.context["web_references"][0]["id"] == sid
        assert "cited" not in run.context["web_references"][0]
        with pytest.raises(Conflict):
            service.send(db, ctx, cid, ref_data.model_copy(update={"search_focus": "video"}))
    with author.sessions() as db:
        ctx = context(db, author.ids)
        monkeypatch.setattr(search_results, "thumbnail", lambda source: b"local-only")
        assert router.source_preview(cid, author.message_id, sid, ctx, db).body == b"local-only"
        other = SimpleNamespace(project=ctx.project, user=SimpleNamespace(id=uuid.uuid4()))
        with pytest.raises(NotFound):
            router.source_preview(cid, author.message_id, sid, other, db)
        assert db.get(Conversation, cid).created_by == ctx.user.id


def test_no_made_up_references_or_duplicate_evidence():
    sources = public_web._results([video()], 3, False, videos=True)
    sources[0]["searched"] = True
    assert (
        web_tools.check_answer({"web_sources": sources}, "![图](#ref-w0000000000)")
        == "web.badReference"
    )
    assert (
        web_tools.check_answer({"web_sources": sources}, "[链接](https://other.org)", "video")
        == "web.badReference"
    )
    assert web_tools.check_answer({}, "文字", "image") == "harness.sourceProof"
    assert web_tools.check_answer({"web_sources": sources}, "文字", "web") == "harness.sourceProof"


def test_view_receipt_requires_image_bytes_in_a_real_decision(studio, monkeypatch):  # noqa: F811
    from app.modules.harness import runtime
    from app.modules.harness import service as harness_service

    author = Author(studio, monkeypatch, search_focus="video")
    (item,) = public_web._results(
        [{**video(), "thumbnail": "//i1.hdslb.com/img.jpg"}], 1, False, videos=True
    )
    assert item["thumbnail_url"] == "https://i1.hdslb.com/img.jpg"
    sid = item["id"]
    monkeypatch.setattr(public_web, "search", lambda *a, **kw: ("fixture", [item]))
    author.action(
        kind="tool",
        tool="capabilities.discover",
        arguments={"names": ["web.video_search", "web.view"]},
    )
    author.action(kind="tool", tool="web.video_search", arguments={"query": "摄影"})
    tid = author.action(kind="tool", tool="web.view", arguments={"ids": [sid]})
    with author.sessions() as db:
        state = db.get(ProductionTask, tid).state
        assert state.get("web_previews") == [sid] and not state["web_sources"][0].get("viewed")
    image = io.BytesIO()
    Image.new("RGB", (150, 90), "green").save(image, "JPEG")
    monkeypatch.setattr(search_results, "thumbnail", lambda s: image.getvalue())
    actual = []

    def see(config, packet, media):
        actual.append((kernel.prepare_cloud_prompt(packet, media), media))
        return {"kind": "finish", "message": f"![封面](#ref-{sid})"}

    see.input_capabilities = {"modalities": ["text", "image"], "max_images": 1}
    monkeypatch.setitem(kernel._KERNELS, "mock", see)
    with author.sessions.begin() as db:
        ticket = harness_service.claim(db, author.run_id)
    runtime.execute(ticket, author.sessions)
    assert len(actual) == 1
    prompt, parts = actual[0]
    assert prompt.view["web_evidence"][0]["id"] == sid
    assert (
        "视频封面" in parts[0]["text"] and "data:image/jpeg;base64," in parts[1]["image_url"]["url"]
    )
    with author.sessions() as db:
        task = db.get(ProductionTask, tid)
        assert task.status == "succeeded", task.error
        assert task.state["web_sources"][0]["viewed"] and "web_previews" not in task.state
        info = db.get(ConversationMessage, author.message_id).context["production"]
        assert info["web_sources"][0]["viewed"] and "data:image" not in str(info) + str(task.state)
    parts, shown = search_results.visual_parts(
        [item], {**see.input_capabilities, "max_media_bytes": 8}
    )
    assert not shown and len(parts) == 1 and parts[0]["type"] == "text"


def test_read_preserves_original_and_only_fresh_citations(monkeypatch):
    page = "https://example.org/story"
    target = page + "/edition"
    state = {
        "web_sources": [{**public_web._results([{"url": page}], 1, False)[0], "searched": True}]
    }
    context = SimpleNamespace(input_context={"online": {"sources": state["web_sources"]}})
    web_tools.track(
        state,
        context,
        {
            "tool": "web.read",
            "status": "succeeded",
            "data": {"requested_url": page, "url": target, "title": "Updated"},
        },
    )
    (entry,) = state["web_sources"]
    assert entry["url"] == page and entry["resolved_url"] == target
    assert not web_tools.check_answer(state, f"[更新]({target})", "web")
    assert web_tools.check_answer(state, "省略来源", "web") == "web.bodyRequired"
    assert not web_tools.check_answer(state, f"[原文]({page})", "web")
    assert (
        web_tools.check_answer({"web_sources": [dict(entry, searched=False)]}, "旧引用", "web")
        == "harness.sourceProof"
    )


def test_video_fallback_only_accepts_known_watch_urls(monkeypatch):
    calls = []

    def results(endpoint, params, headers):
        calls.append(params["q"])
        if "site:" not in params["q"]:
            return {"results": [], "unresponsive_engines": ["youtube"]}
        return {
            "results": [
                {"url": "https://www.bilibili.com/read/article"},
                {"url": "https://www.youtube.com.evil.org/watch?v=abcdefghijk"},
                {"url": PAGE},
                {"url": "https://www.bilibili.com/video/BV17x411w7KC/"},
            ]
        }

    monkeypatch.setattr(public_web, "_json", results)
    monkeypatch.setattr(public_web.settings, "web_brave_api_key", "")
    monkeypatch.setattr(public_web.settings, "web_search_endpoint", "http://search:8080/search")
    _, items = public_web.search("镜头运动", False, 5, videos=True)
    assert len(calls) == 2 and "site:www.bilibili.com/video" in calls[-1]
    assert [s["url"] for s in items] == [PAGE, "https://www.bilibili.com/video/BV17x411w7KC/"]
    assert items[0]["thumbnail_url"] == "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg"
    monkeypatch.setattr(public_web.settings, "web_search_endpoint", "https://custom.example.org")
    with pytest.raises(CapabilityUnsupported):
        public_web.search("镜头运动", False, 5, videos=True)
    assert len(calls) == 3


def test_receipts_survive_another_workers_duplicate_hits():
    cited = {"id": "w1234567890", "url": PAGE, "kind": "video", "cited": True, "viewed": True}
    later = [
        {"id": f"w{index:010x}", "url": f"https://example.org/hit/{index}"} for index in range(27)
    ]
    merged = web_tools.summary(
        [
            SimpleNamespace(state={"web_sources": [cited]}),
            SimpleNamespace(state={"web_sources": [{"id": cited["id"], "url": PAGE}, *later]}),
        ]
    )
    assert len(merged) == 24 and merged[0].get("cited") and merged[0].get("viewed")
    assert merged[-1] == later[-1]


def test_no_skip_of_explicit_research_existing_clips_or_unknown_embeds(monkeypatch):
    urls = ["https://example.org/shot_(angle)", "https://other.org/doc"]
    hits = public_web._results([{"url": url} for url in urls], 2, False)
    monkeypatch.setattr(public_web.settings, "web_research_enabled", True)
    monkeypatch.setattr(public_web, "search", lambda *a: ("fixture", hits))

    def fetch(url):
        if url == urls[1]:
            raise CapabilityUnsupported("offline")
        return {"url": url, "title": "Open", "text": "detail"}

    monkeypatch.setattr(public_web, "read", fetch)
    ctx = SimpleNamespace(
        input_context={
            "conversation_id": "chat",
            "allow_web": True,
            "execution": {"run_id": "run"},
            "online": {"focus": "web", "calls": 0, "sources": []},
        }
    )
    data = web_tools.search(ctx, web_tools.WebSearch(query="摄影"), "web")
    assert data["results"][0]["read"] and data["results"][1]["unavailable"]
    state = {}
    web_tools.track(state, ctx, {"tool": "web.search", "status": "succeeded", "data": data})
    assert not web_tools.check_answer(state, f"[原文]({urls[0]}#part)", "web")
    assert web_tools.check_answer(state, f"[无正文]({urls[1]})", "web") == "web.bodyRequired"
    ctx.input_context["web_references_only"] = True
    with pytest.raises(Forbidden):
        web_tools.search(ctx, web_tools.Search(query="摄影"), "video")
