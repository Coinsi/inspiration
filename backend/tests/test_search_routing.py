"""Adversarial action traces through the real coordinator. No network, inference or generation."""
# ruff: noqa: F811

from types import SimpleNamespace

import pytest
from pydantic import ValidationError
from sqlalchemy import select

from app.adapters import public_web
from app.core.errors import CapabilityUnsupported
from app.models.conversation import ConversationMessage
from app.models.generation import GenerationJob
from app.models.harness import ProductionRun, ProductionTask
from app.modules.harness import kernel, schemas, web_tools
from app.modules.harness import search_contract as contract
from tests.test_agent_authoring import Author
from tests.test_agent_media_plan import batch
from tests.test_book_reading import book
from tests.test_chat_continuity import follow
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_search_gallery import video

ARTICLE = "https://example.org/article"
GOAL = "找一段推镜头的视频参考，不要教程文章"
IMAGE = {"url": "https://example.org/photos", "img_src": "https://example.org/one.jpg"}
MEDIA = {
    "web": [{"url": ARTICLE}],
    "image": [IMAGE, {**IMAGE, "img_src": "https://example.org/two.jpg"}],
    "video": [video()],
}


@pytest.fixture
def sources(monkeypatch):
    calls = []

    def search(query, images, limit, *, videos=False):
        kind = "image" if images else "video" if videos else "web"
        calls.append(kind)
        if query == "offline":
            raise CapabilityUnsupported("offline")
        hits = [] if query == "empty" else MEDIA[kind]
        return "fixture", public_web._results(hits, limit, images, videos=videos)

    def read(url):
        assert url == ARTICLE
        calls.append("read")
        return {"url": url, "text": "推镜头的原理。", "title": "原文", "truncated": False}

    monkeypatch.setattr(public_web, "search", search)
    monkeypatch.setattr(public_web, "read", read)
    return calls


def chat(studio, monkeypatch, content=GOAL, **kw):
    return Author(studio, monkeypatch, content=content, agent_options={"allow_web": True}, **kw)


def declare(author, targets, **extra):
    names = [*contract.TOOLS.values(), "web.read"]
    return author.action(
        kind="tool",
        tool="capabilities.discover",
        arguments={"names": names},
        search=targets,
        **extra,
    )


def lookup(author, kind, query="推镜头", **kw):
    return author.action(kind="tool", tool=contract.TOOLS[kind], arguments={"query": query, **kw})


def snapshot(author, tid, status="queued"):
    with author.sessions() as db:
        task = db.get(ProductionTask, tid)
        assert task.status == status, (task.status, task.error, task.state.get("decision_feedback"))
        assert not db.scalar(select(GenerationJob.id))
        return task.state, task.result


def cite(state, kind):
    return " ".join(f"![参考](#ref-{s['id']})" for s in state["web_sources"] if s["kind"] == kind)


@pytest.mark.parametrize(
    "bad",
    [
        {"video": True},
        {"video": 1.0},
        {"web": "1"},
        {"text": 1},
        {"image": 0},
        {"video": -1},
        {"video": 25},
        {"web": 1, "video": 24},
        ["image"],
        "none",
    ],
)
def test_strict_action_schema_and_unchanged_legacy_fingerprint(bad):
    raw = {"kind": "finish", "message": "Hello"}
    with pytest.raises(ValidationError):
        schemas.FinishAction(**raw, search=bad)
    assert "search" not in kernel.ACTION.validate_python(raw).model_dump()
    assert kernel.ACTION.validate_python({**raw, "search": {}}).model_dump()["search"] == {}


def prior_novel(studio):
    ref = {**book(studio, 2), "name": "归途"}
    return {"messages": [], "reading_thread": {"files": [ref], "work_id": None}}


def test_prior_novel_does_not_hijack_new_public_video_request(studio, monkeypatch, sources):
    a = chat(studio, monkeypatch, history=prior_novel(studio))
    tid = declare(a, {"video": 1})
    assert "research" not in a.packets[0]
    assert kernel.system_for(a.packets[0]) == kernel.SYSTEM
    lookup(a, "video")
    state, _ = snapshot(a, tid)
    a.action(kind="finish", message=cite(state, "video"))
    state, _ = snapshot(a, tid, "succeeded")
    assert state["reading_view"]["status"] == "closed"
    assert sources == ["video"]


def mixed_lookup(studio, monkeypatch):
    a = chat(
        studio,
        monkeypatch,
        content="详细分析林秋做了什么决定，再找一段推镜头的视频参考",
        history=prior_novel(studio),
    )
    tid = a.action(
        kind="tool",
        search={"video": 1},
        intent="answer",
        tool="capabilities.discover",
        arguments={"names": ["project.search_text", "project.read_context", "web.video_search"]},
    )
    a.action(kind="tool", tool="project.search_text", arguments={"query": "林秋"})
    state, _ = snapshot(a, tid)
    hits = state["steps"][-1]["receipt"]["data"]["hits"]
    # The first project read can be preceded by a separate book indexing tick.
    count = len(a.packets)
    for _ in range(4):
        a.action(kind="tool", tool="project.read_context", arguments={"hits": [hits[0]["hit"]]})
        if len(a.packets) > count:
            break
    return a, tid


@pytest.mark.parametrize("basis", [None, "insufficient"])
def test_reader_shortfall_keeps_valid_public_cards_without_publishing_draft(
    studio, monkeypatch, sources, basis
):
    a, tid = mixed_lookup(studio, monkeypatch)
    lookup(a, "video")
    state, _ = snapshot(a, tid)
    answer = "虚构的结论【999】。\n\n" + cite(state, "video")
    for _ in range(4):
        a.action(
            kind="finish",
            message=answer,
            basis=basis,
            library_draft={"kind": "fragment", "title": "捏造", "description": "存下来"},
        )
    state, result = snapshot(a, tid, "succeeded")
    assert state["reading_view"]["status"] == "insufficient"
    assert "原文" in result["message"] and "虚构" not in result["message"]
    assert "library_draft" not in result and not state.get("search_no_match")
    with a.sessions() as db:
        production = db.get(ConversationMessage, a.message_id).context["production"]
        assert production["web_sources"][0]["cited"]
        assert production["web_progress"] == {"video": {"found": 1, "target": 1}}
    assert sources == ["video"]


def test_mixed_novel_and_video_checks_both_before_read_only_review(studio, monkeypatch, sources):
    a, tid = mixed_lookup(studio, monkeypatch)
    base = "林秋决定追寻旧船的秘密【1】。"
    a.action(kind="finish", message=base)
    state, _ = snapshot(a, tid)
    assert state["research"]["reads"] == 1
    assert "web.video_search" in state["decision_feedback"]
    assert not state["research"].get("draft")
    lookup(a, "video")
    state, _ = snapshot(a, tid)
    answer = base + "\n\n" + cite(state, "video")
    a.action(kind="finish", message=answer)
    state, _ = snapshot(a, tid)
    assert state["research"]["draft"] == answer
    a.action(kind="finish", message=answer)
    packet = a.packets[-1]
    assert not packet.get("allow_web")
    references = kernel.prepare_cloud_prompt(packet).view["public_citations"]
    assert [s["id"] for s in references] == [state["web_sources"][0]["id"]]
    state, result = snapshot(a, tid, "succeeded")
    assert state["reading_view"]["reviewed"] and result["message"] == answer
    assert sources == ["video"]


def test_missing_decision_and_dropped_video_goal_recover_without_an_extra_classifier(
    studio, monkeypatch, sources
):
    a = chat(studio, monkeypatch)
    task_id = a.action(kind="finish", intent="answer", message="凭印象作答")
    state, _ = snapshot(a, task_id)
    assert "search" in state["decision_feedback"]
    prompt = kernel.prepare_cloud_prompt(a.packets[0])
    assert prompt.view["public_search"] == {"decide": True, "remaining": 16}
    assert contract.INSTRUCTIONS in prompt.system
    assert "web.video_search" in prompt.system and "web.image_search" in prompt.system
    a.action(kind="finish", intent="answer", search={"video": 1}, message="凭空给视频")
    state, _ = snapshot(a, task_id)
    assert state["search_targets"] == {"video": 1}
    assert "web.video_search" in state["decision_feedback"]
    declare(a, {"video": 1}, intent="answer")
    assert a.packets[-1]["public_search"]["missing"]["video"]["count"] == 1
    lookup(a, "video")
    state, _ = snapshot(a, task_id)
    a.action(kind="finish", message=cite(state, "video"))
    state, _ = snapshot(a, task_id, "succeeded")
    assert sources == ["video"] and state["web_sources"][0]["cited"]


@pytest.mark.parametrize("wrong", ["web", "image"])
def test_other_type_cannot_prove_video_even_if_cited_or_marked_insufficient(
    studio, monkeypatch, sources, wrong
):
    a = chat(studio, monkeypatch)
    tid = declare(a, {"video": 1}, goals=[{"proof": "source", "outcome": GOAL}])
    lookup(a, wrong)
    state, _ = snapshot(a, tid)
    answer = f"[文章]({ARTICLE})" if wrong == "web" else cite(state, "image")
    a.action(kind="finish", message=answer, basis="insufficient")
    state, _ = snapshot(a, tid)
    assert "web.video_search" in state["decision_feedback"]
    assert state["search_attempts"] == {wrong: 1}
    a.action(kind="finish", search={wrong: 1}, message=answer)
    state, _ = snapshot(a, tid)
    assert state["search_targets"] == {"video": 1}
    lookup(a, "video")
    state, _ = snapshot(a, tid)
    a.action(kind="finish", message=answer)
    state, _ = snapshot(a, tid)
    assert "#ref-" in state["decision_feedback"]
    assert not a.packets[-1]["public_search"]["missing"]
    a.action(kind="finish", message=cite(state, "video"))
    state, _ = snapshot(a, tid, "succeeded")
    assert [s["kind"] for s in state["web_sources"] if s.get("cited")] == ["video"]
    assert sources.count("video") == 1


def test_mixed_answer_checks_individual_images_on_same_page_and_page_body(
    studio, monkeypatch, sources
):
    a = chat(studio, monkeypatch, "找一篇推镜头文章，两张参考图和一段视频")
    targets = {"image": 2, "web": 1, "video": 1}
    tid = declare(a, targets, goals=[{"outcome": "资料", "proof": "source", "count": 4}])
    lookup(a, "video")
    lookup(a, "image")
    lookup(a, "web", read_top=0)
    state, _ = snapshot(a, tid)
    assert contract.missing(state) == {"web": 1}
    media = cite(state, "image") + "\n\n" + cite(state, "video")
    a.action(kind="finish", message=f"[摘要]({ARTICLE})\n\n" + media)
    state, _ = snapshot(a, tid)
    assert "web.search" in state["decision_feedback"]
    a.action(kind="tool", tool="web.read", arguments={"url": ARTICLE})
    state, _ = snapshot(a, tid)
    assert contract.counts(state) == targets
    prefix = f"[原文]({ARTICLE})\n\n"
    first = cite(state, "image").split()[0]
    a.action(kind="finish", message=prefix + first + " " + first + " " + cite(state, "video"))
    state, _ = snapshot(a, tid)
    assert "web.image_search" in state["decision_feedback"]
    a.action(kind="finish", message=prefix + media)
    state, _ = snapshot(a, tid, "succeeded")
    assert all(s.get("cited") for s in state["web_sources"])
    with a.sessions() as db:
        response = db.get(ConversationMessage, a.message_id)
        assert len(response.context["production"]["web_sources"]) == 4
        assert response.context["production"]["web_progress"] == {
            k: {"target": n, "found": n} for k, n in targets.items()
        }
    assert sources == ["video", "image", "web", "read"]


def test_auto_reads_pages_and_ignores_pinned_results_from_other_turns(studio, monkeypatch, sources):
    a = chat(studio, monkeypatch, "帮我查一下最新原理")
    tid = declare(a, {"web": 1})
    lookup(a, "web")
    a.action(kind="finish", message=f"[原文]({ARTICLE})")
    snapshot(a, tid, "succeeded")
    assert sources == ["web", "read"]
    stale = public_web._results([video()], 1, False, videos=True)
    assert contract.missing({"search_targets": {"video": 1}, "web_sources": stale}) == {"video": 1}


@pytest.mark.parametrize("query", ["empty", "offline", "推镜头"])
def test_honest_partial_notice_discards_draft_and_private_hints(
    studio, monkeypatch, sources, query
):
    a = chat(studio, monkeypatch, "搜两段视频")
    tid = declare(a, {"video": 2})
    lookup(a, "video", query)
    a.action(
        kind="finish",
        message="捏造答案",
        basis="insufficient",
        library_draft={"kind": "fragment", "title": "捏造", "description": "存下来"},
    )
    state, result = snapshot(a, tid, "succeeded")
    assert "捏造" not in result["message"] and "library_draft" not in result
    assert f"{int(query == '推镜头')}/2" in result["message"]
    assert state["search_attempts"] == {"video": 1}
    assert bool(state.get("search_errors")) == (query == "offline")


def test_wrong_type_blocks_even_a_valid_media_plan_before_approval(studio, monkeypatch, sources):
    a = chat(studio, monkeypatch, "先找视频参考，后生成视频")
    goals = [{"proof": "source", "outcome": "参考"}, {"proof": "video", "outcome": "生成视频"}]
    tid = declare(a, {"video": 1}, goals=goals)
    lookup(a, "image")
    a.action(
        kind="tool",
        tool="capabilities.discover",
        arguments={"names": ["media.plan", "media.models"]},
    )
    a.action(kind="tool", tool="media.models", arguments={"modality": "video"})
    a.action(kind="tool", tool="media.plan", arguments=batch("渡轮"))
    state, _ = snapshot(a, tid)
    assert "web.video_search" in state["decision_feedback"]
    assert not state.get("pending_plan")
    with a.sessions() as db:
        run = db.get(ProductionRun, a.run_id)
        assert not run.context.get("plan_grants")
    a.action(kind="tool", tool="capabilities.discover", arguments={"names": ["web.video_search"]})
    lookup(a, "video", "empty")
    a.action(kind="finish", message="已经生成", basis="insufficient")
    state, result = snapshot(a, tid, "waiting_input")
    assert "0/1" in state["question"] and "已经生成" not in state["question"]


def test_clarification_can_cancel_research_but_retry_cannot(studio, monkeypatch, sources):
    a = chat(studio, monkeypatch)
    tid = declare(a, {"video": 1}, intent="answer")
    a.action(kind="finish", search={}, message="尝试取消")
    assert snapshot(a, tid)[0]["search_targets"] == {"video": 1}
    a.action(kind="question", message="需要实拍还是动画？")
    main = a.run_id
    a.run_id, _ = follow(a, "interact", "不用再搜了，简单说说运镜就行")
    a.action(kind="followup", operation="reply")
    a.run_id = main
    a.action(kind="finish", search={}, intent="answer", message="推镜头让观众的视线靠近主体。")
    state, _ = snapshot(a, tid, "succeeded")
    assert a.packets[-1]["public_search"]["previous"] == {"video": 1}
    assert state["search_targets"] == {} and not sources


def test_ordinary_reply_and_old_checkpoint_need_no_new_inference(studio, monkeypatch, sources):
    a = chat(studio, monkeypatch, "不要联网也不要生成，写一段视频提示词。")
    tid = a.action(kind="finish", intent="draft", search={}, message="清晨，镜头缓慢推进。")
    snapshot(a, tid, "succeeded")
    assert len(a.packets) == 1 and not sources
    b = chat(studio, monkeypatch, "旧会话")
    with b.sessions.begin() as db:
        run = db.get(ProductionRun, b.run_id)
        run.context = {k: v for k, v in run.context.items() if k != "search_contract_version"}
    tid = b.action(kind="finish", intent="answer", message="承接之前的回答。")
    snapshot(b, tid, "succeeded")
    assert "public_search" not in b.packets[0] and len(b.packets) == 1


def test_tracking_redirect_and_duplicate_image_cannot_inflate_counts():
    first = {"kind": "web", "url": ARTICLE, "read": True}
    second = {"kind": "web", "url": "https://example.org/go", "resolved_url": ARTICLE, "read": True}
    items = [first, second]
    for kind in ("image", "video"):
        item = public_web._results(MEDIA[kind], 1, kind == "image", videos=kind == "video")[0]
        item["searched"] = True
        items += [item, {**item, "url": item["url"] + "&utm_source=test"}]
    state = {"web_sources": items, "search_targets": {"web": 2, "video": 2, "image": 2}}
    assert contract.missing(state) == {"web": 1, "video": 1, "image": 1}


def test_later_hits_cannot_evict_required_types_or_consume_unbounded_space():
    state = {"search_targets": {"image": 2, "video": 1, "web": 1}}
    ctx = SimpleNamespace(input_context={"online": {"calls": 0}})
    for kind in ("video", "web", "image"):
        hits = public_web._results(MEDIA[kind], 2, kind == "image", videos=kind == "video")
        web_tools.track(
            state,
            ctx,
            {
                "status": "succeeded",
                "tool": contract.TOOLS[kind],
                "data": {"results": [{**h, "read": kind == "web"} for h in hits]},
            },
        )
    for i in range(32):
        raw = {"url": f"https://example.org/page/{i}"}
        web_tools.track(
            state,
            ctx,
            {
                "status": "succeeded",
                "tool": "web.search",
                "data": {"results": public_web._results([raw], 1, False)},
            },
        )
    assert len(state["web_sources"]) == 24 and not contract.missing(state)


def test_empty_or_wrongly_shaped_discovery_cannot_reset_the_requirement(
    studio, monkeypatch, sources
):
    a = chat(studio, monkeypatch)
    tid = a.action(
        kind="tool",
        tool="capabilities.discover",
        arguments={"offset": -1},
        intent="answer",
        search={"video": 1},
    )
    state, _ = snapshot(a, tid)
    assert state["search_targets"] == {"video": 1} and state["turn_intent"] == "answer"
    lookup(a, "video")
    packet = a.packets[-1]
    assert "web.video_search" in {t["name"] for t in packet["tools"]}
    assert sources == ["video"]
    state, _ = snapshot(a, tid)
    a.action(kind="tool", tool="media.plan", intent="video", arguments=batch("渡轮"))
    assert not snapshot(a, tid)[0].get("pending_plan")
    a.action(kind="finish", message=cite(state, "video"))
    snapshot(a, tid, "succeeded")


def test_enough_unrelated_hits_can_be_rejected_without_inventing_a_match(
    studio, monkeypatch, sources
):
    a = chat(studio, monkeypatch)
    tid = declare(a, {"video": 1})
    lookup(a, "video")
    a.action(kind="finish", message="未验证片段及时间点", basis="insufficient")
    state, result = snapshot(a, tid, "succeeded")
    assert "未验证片段及时间点" not in result["message"]
    assert state["search_no_match"]
    with a.sessions() as db:
        message = db.get(ConversationMessage, a.message_id)
        assert message.context["production"]["web_progress"] == {"video": {"found": 0, "target": 1}}
        assert not message.context["production"]["web_sources"][0].get("cited")


def test_declaration_is_mandatory_for_generic_sources_and_empty_is_not_consent(
    studio, monkeypatch, sources
):
    a = chat(studio, monkeypatch)
    tid = a.action(
        kind="finish", message="没有检索", search={}, goals=[{"outcome": GOAL, "proof": "source"}]
    )
    state, _ = snapshot(a, tid)
    assert "search" in state["decision_feedback"] and not sources
    a.action(kind="tool", tool="web.video_search", arguments={"query": "视频"}, search={})
    assert not snapshot(a, tid)[0].get("web_sources")
    assert not sources


def test_manual_focus_is_a_floor_even_when_model_selects_other_types(studio, monkeypatch, sources):
    a = chat(studio, monkeypatch, search_focus="video")
    tid = declare(a, {"image": 1})
    assert a.packets[0]["public_search"]["minimum"] == {"video": 1}
    assert "web.video_search" in {t["name"] for t in a.packets[0]["tools"]}
    lookup(a, "image")
    state, _ = snapshot(a, tid)
    assert state["search_targets"] == {"image": 1, "video": 1}
    a.action(kind="finish", message=cite(state, "image"))
    assert "web.video_search" in snapshot(a, tid)[0]["decision_feedback"]


def test_prompt_compaction_keeps_the_missing_type_and_receipt_ids(studio, monkeypatch, sources):
    a = chat(studio, monkeypatch)
    tid = declare(a, {"image": 1, "video": 1})
    lookup(a, "image")
    state, _ = snapshot(a, tid)
    a.action(kind="finish", message=cite(state, "image"))
    packet = a.packets[-1]
    packet["context"]["history"] = [{"role": "user", "content": "旧" * 90000}]
    packet["recent_videos"] = {"count": 2}
    prompt = kernel.prepare_cloud_prompt(packet)
    assert prompt.system.startswith(kernel.SYSTEM)
    assert prompt.view["public_search"]["missing"] == {
        "video": {"count": 1, "tool": "web.video_search"}
    }
    assert prompt.view["web_evidence"][0]["id"] == state["web_sources"][0]["id"]
    assert prompt.view["prompt_omissions"]["older_steps_or_history"]


def test_budget_exhaustion_is_honest_even_without_another_search_slot():
    action = schemas.FinishAction(kind="finish", message="未经证实的内容")
    state = {"web_calls": contract.MAX_CALLS, "search_targets": {"image": 1, "video": 2}}
    reply = contract.stop_action(state, None, action)
    assert "0/2" in reply.message and "0/1" in reply.message and action.message not in reply.message
    state["turn_intent"] = "video"
    assert isinstance(contract.stop_action(state, None, action), schemas.QuestionAction)


def test_provider_category_mismatch_and_channel_pages_are_not_video_evidence(monkeypatch):
    from app.adapters import search_results

    items = [
        {"url": ARTICLE, "category": "general"},
        {"url": ARTICLE, "kind": "web"},
        {"url": "https://www.youtube.com/"},
        {"url": "https://www.youtube.com/watch?list=abc"},
        {"url": "https://www.youtube.com/embed/videoseries?list=abc"},
        {"url": "https://www.youtube.com/@camera"},
        {"url": "https://www.bilibili.com/"},
        {"url": "https://www.bilibili.com/read/article"},
        {"url": "https://space.bilibili.com/123"},
        {"url": "https://www.youtube.com/results?search_query=shot"},
        video(),
        {"url": "https://www.youtube.com/shorts/abcdefghijk/"},
        {"url": "https://www.youtube.com/embed/abcdefghijk"},
        {"url": "https://youtu.be/abcdefghijk/"},
    ]
    hits = public_web._results(items, 8, False, videos=True)
    assert [hit["url"] for hit in hits] == [video()["url"]]
    monkeypatch.setattr(
        public_web, "search", lambda *a, **kw: ("fixture", [{"url": ARTICLE, "kind": "web"}, *hits])
    )
    assert search_results.collect(["movie"], "video", 8)["results"] == hits


def test_other_video_providers_and_public_watch_fallback_are_preserved():
    items = [
        {"url": video()["url"], "category": "general"},
        {"url": "https://www.bilibili.com/video/BV17x411w7KC/"},
        {"url": "https://www.bilibili.com/bangumi/play/ep321"},
        {"url": "https://example.org/films/take-one", "category": "videos"},
    ]
    hits = public_web._results(items, 8, False, videos=True)
    assert [hit["url"] for hit in hits] == [item["url"] for item in items]


@pytest.mark.parametrize(
    "text",
    [
        f"读一下{ARTICLE}，给我摘要",
        f"读完[原文]({ARTICLE})后，总结三点。",
        f"请阅读《{ARTICLE}》后说说你的看法",
        f"原文在（{ARTICLE}），帮我核对。",
    ],
)
def test_link_delimiters_do_not_become_part_of_the_url(text):
    run = SimpleNamespace(context={"allow_web": True}, goal=text)
    task = SimpleNamespace(key="coordinator", state={})
    assert web_tools.inputs(run, task)["requested_urls"] == [ARTICLE]


def test_only_complete_user_links_on_this_task_are_readable():
    target = ARTICLE + "_(2026)?lang=zh&part=3"
    clipped = "字" * (1000 - len(ARTICLE)) + ARTICLE
    run = SimpleNamespace(context={"allow_web": True}, goal="请帮我核对")
    task = SimpleNamespace(
        key="subtask",
        goal="模型推断 " + ARTICLE,
        state={
            "answer": f"[阅读原文]({target})，引用出处",
            "prior_answers": [clipped, "https://example.org/other", ARTICLE + "?token=demo"],
        },
    )
    assert web_tools.inputs(run, task)["requested_urls"] == [target, "https://example.org/other"]
    task.state = {"appended": True}
    task.goal = "用户追加 " + ARTICLE
    assert web_tools.inputs(run, task)["requested_urls"] == [ARTICLE]
    run.context["private_drive"] = True
    assert not web_tools.inputs(run, task)["requested_urls"]
    run.context = {"allow_web": False}
    assert not web_tools.inputs(run, task)["requested_urls"]


def test_clarification_can_provide_the_link_without_a_public_keyword_search(
    studio, monkeypatch, sources
):
    a = chat(studio, monkeypatch, "读一下我接下来发的原文")
    tid = a.action(kind="question", message="请发一下链接。")
    main = a.run_id
    a.run_id, _ = follow(a, "interact", f"请看[这一篇]({ARTICLE})，简要概括。")
    a.action(kind="followup", operation="reply")
    a.run_id = main
    declare(a, {"web": 1}, intent="answer")
    a.action(kind="tool", tool="web.read", arguments={"url": ARTICLE})
    a.action(kind="finish", message=f"[原文]({ARTICLE})介绍了推镜头的原理。")
    state, _ = snapshot(a, tid, "succeeded")
    assert sources == ["read"] and state["web_calls"] == 1
    assert state["web_sources"][0]["cited"]


def test_auto_read_budget_counts_only_requested_pages(studio, monkeypatch, sources):
    a = chat(studio, monkeypatch, "查一篇运镜教程")
    tid = declare(a, {"web": 1})
    lookup(a, "web", "empty")
    assert snapshot(a, tid)[0]["web_calls"] == 1
    lookup(a, "web", "offline")
    assert snapshot(a, tid)[0]["web_calls"] == 2
    lookup(a, "web", "运镜", variants=["运镜", "摄影"])
    state, _ = snapshot(a, tid)
    assert sources == ["web"] * 4 + ["read"]
    assert state["web_calls"] == len(sources)
    a.action(kind="finish", message=f"见[原文]({ARTICLE})。")
    snapshot(a, tid, "succeeded")


def test_empty_read_or_find_does_not_prove_a_page_was_read():
    state = {"search_targets": {"web": 1}}
    ctx = SimpleNamespace(input_context={"online": {"calls": 0}})
    for tool, data in (("web.read", {"excerpt": ""}), ("web.find", {"matches": []})):
        web_tools.track(
            state, ctx, {"status": "succeeded", "tool": tool, "data": {"url": ARTICLE, **data}}
        )
        assert contract.missing(state) == {"web": 1}


def test_disabled_web_or_private_mode_cannot_be_reopened_by_a_model_action(
    studio, monkeypatch, sources
):
    a = Author(studio, monkeypatch, content=GOAL)
    tid = a.action(kind="finish", intent="answer", search={"video": 1}, message="谎称已查到")
    _, result = snapshot(a, tid, "succeeded")
    assert "谎称" not in result["message"] and not sources
    assert "public_search" not in a.packets[0]
    b = chat(studio, monkeypatch)
    tid = declare(b, {"video": 1})
    with b.sessions.begin() as db:
        run = db.get(ProductionRun, b.run_id)
        run.context = {**run.context, "allow_web": False, "private_drive": True}
    b.action(kind="finish", message="不应外发")
    _, result = snapshot(b, tid, "succeeded")
    assert "不应外发" not in result["message"] and not sources
    assert "allow_web" not in b.packets[-1] and "public_search" not in b.packets[-1]
    assert not any(t["name"].startswith("web.") for t in b.packets[-1]["tools"])


def test_revised_subject_cannot_reuse_the_last_topics_hits(studio, monkeypatch, sources):
    a = chat(studio, monkeypatch)
    tid = declare(a, {"video": 1})
    lookup(a, "video")
    state, _ = snapshot(a, tid)
    old = cite(state, "video")
    a.action(kind="question", message="还要保留推镜头吗？")
    main = a.run_id
    a.run_id, _ = follow(a, "interact", "不要这些，改找一段航拍风景视频")
    a.action(kind="followup", operation="reply")
    a.run_id = main
    a.action(kind="finish", search={"video": 1}, intent="answer", message=old)
    state, _ = snapshot(a, tid)
    assert contract.missing(state) == {"video": 1} and not state.get("search_attempts")
    assert state["web_calls"] == 1 and not state["web_sources"][0].get("searched")
    assert "web.video_search" in state["decision_feedback"]
