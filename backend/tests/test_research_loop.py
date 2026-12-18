"""Chat to durable research loop. Only the language decision is scripted."""

# ruff: noqa: F811
import json
import uuid

import pytest
from sqlalchemy import select

from app.core.config import settings
from app.models.harness import ProductionRun, ProductionTask
from app.models.narrative import Chapter
from app.modules.harness import kernel, research, runtime
from app.modules.harness.prompt_budget import MAX_BYTES
from tests.test_book_reading import book, turn
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def start(studio, monkeypatch):
    client, _, ids = studio
    monkeypatch.setattr(settings, "production_harness_enabled", True)
    base = f"/api/v1/projects/{ids['project']}/conversations"
    return base + "/" + post_ok(client, base, {})["id"]


def send(studio, url, question, ref=None, extended=False):
    client, _, _ = studio
    data = {
        "content": question,
        "mode": "test",
        "request_key": str(uuid.uuid4()),
        "project_files": [ref] if ref else [],
    }
    if extended:
        data["agent_options"] = {"profile": "extended"}
    result = post_ok(client, url + "/messages", data)
    assert (
        post_ok(client, url + "/messages", data)["messages"][-1]["id"]
        == result["messages"][-1]["id"]
    )
    return uuid.UUID(result["messages"][-1]["task_id"])


def play(studio, url, monkeypatch, rid, actions, *, scheduler="local"):
    client, sessions, _ = studio
    seen = []
    issued = []
    checks = []

    def decide(config, packet, media):
        prompt = kernel.prepare_cloud_prompt(packet)
        checks.append(len((prompt.system + json.dumps(prompt.view, ensure_ascii=False)).encode()))
        action = actions[len(seen)]
        seen.append(packet)
        if callable(action):
            action = action(packet)
        issued.append(action)
        return action

    monkeypatch.setitem(kernel._KERNELS, "mock", decide)
    for _ in range(len(actions) + 8):
        if turn(sessions, rid, scheduler) == "succeeded":
            break
    response = client.get(url).json()["messages"][-1]
    assert response["status"] == "completed", response
    assert len(seen) == len(issued) == len(actions)
    assert max(checks) <= MAX_BYTES
    return response, seen


def search(**args):
    return {"kind": "tool", "tool": research.SEARCH, "arguments": args}


def read(packet):
    result = packet["steps"][-1]["receipt"]
    return {
        "kind": "tool",
        "tool": research.READ,
        "arguments": {"hits": [item["hit"] for item in result["data"]["hits"][:8]]},
    }


def finish(message, **kwargs):
    return {"kind": "finish", "message": message, **kwargs}


def populate(studio):
    ref = book(studio, 90, length=12)
    _, sessions, _ = studio
    with sessions.begin() as db:
        for row in db.scalars(select(Chapter).where(Chapter.ordinal.in_([36, 68, 88]))):
            row.content = {
                36: "江雪带走信物。两个孩子以为父亲是仇人。",
                68: "江雪在港口归还信物。孩子们终于和父亲相认。",
                88: "终场有两位船主，江雪和小荷。",
            }[row.ordinal]
    return ref


@pytest.mark.parametrize("scheduler", ["local", "temporal"])
def test_follow_up_reads_sources_checks_versions_and_reviews(studio, monkeypatch, scheduler):
    client, sessions, _ = studio
    monkeypatch.setattr(settings, "production_orchestrator", scheduler)
    ref = populate(studio)
    url = start(studio, monkeypatch)

    first = send(studio, url, "这本小说有多少位船主？", ref)
    msg, packets = play(
        studio,
        url,
        monkeypatch,
        first,
        [
            finish("猜想"),
            search(query="船主"),
            read,
            finish("不能直接收尾【1】"),
            search(query="终场"),
            read,
            finish("复核人数【1】"),
            finish("终场出现两位船主【1】。"),
        ],
        scheduler=scheduler,
    )
    assert msg["content"] == "终场出现两位船主【1】。"
    assert packets[0]["book_reading"][0]["mode"] == "indexed"
    assert (
        packets[1]["decision_feedback"] and "project.search_text" in packets[1]["decision_feedback"]
    )
    assert packets[-1]["research"]["sources"][0]["ordinal"] == 88
    assert packets[0]["research"]["mode"] == "inventory"
    assert "统计口径" in packets[4]["decision_feedback"]
    assert msg["context"]["production"]["reading"]["reviewed"]
    assert kernel.prepare_cloud_prompt(packets[0]).system == research.SYSTEM
    lookup = kernel.prepare_cloud_prompt(packets[2])
    assert lookup.view["next"]["stage"] == "read"
    assert lookup.view["research"]["recent_hits"][0]["excerpt"]
    assert lookup.system == research.SYSTEM
    alias = lookup.view["research"]["recent_hits"][0]["hit"]
    full = read(packets[2])["arguments"]["hits"][0]
    assert alias == "h21" and alias != full and full not in json.dumps(lookup.view)
    assert kernel._entry_action(lookup, lookup.view["next"]["example"]) == read(packets[2])
    assert kernel._entry_action(lookup, search(query="岸", within_hit=alias)) == search(
        query="岸",
        within_hit=full,
    )
    stale = search(query="岸", within_hit="h83")
    assert kernel._entry_action(lookup, stale) == stale
    assert not lookup.view["steps"]
    assert kernel._entry_action(lookup, finish("猜错了")) == finish("猜错了")
    assert kernel._entry_action(lookup, search(query="换个词")) == search(query="换个词")
    follow = kernel.prepare_cloud_prompt(packets[3])
    assert follow.view["next"]["stage"] == "refine"
    assert "两位船主" in follow.view["research"]["sources"][0]["text"]
    assert not follow.view["steps"]
    assert (
        "query"
        in next(t for t in follow.view["tools"] if t["name"] == research.SEARCH)["input_schema"][
            "properties"
        ]
    )
    with sessions() as db:
        run = db.get(ProductionRun, first)
        assert run.policy["max_actions"] == 96 and run.policy["max_total_actions"] == 600
        assert run.policy["budget_points"] == 0 and "generate" not in run.policy["effects"]

    second = send(studio, url, "那她们叫什么名字？")
    msg, packets = play(
        studio,
        url,
        monkeypatch,
        second,
        [
            search(query="船主"),
            read,
            finish("江雪和小荷【1】。"),
        ],
        scheduler=scheduler,
    )
    assert not packets[0].get("project_files")
    assert packets[0]["research"]["origin"] == "history"
    assert packets[0]["research"]["previous_locations"][0]["ordinal"] == 88
    assert "project_files" not in client.get(url).json()["messages"][-2]["context"]
    assert msg["context"]["production"]["reading"]["sources"][0]["ordinal"] == 88

    third = send(studio, url, "那你给我讲讲江雪的感情线吧，都经历过哪些事情", extended=True)
    response, packets = play(
        studio,
        url,
        monkeypatch,
        third,
        [
            search(query="江雪"),
            finish("被带走了【93】。"),  # result list alone is not evidence
            read_last_matches,
            finish("江雪拿走了信物【1】。"),
            search(terms=["信物", "父亲"], mode="all"),
            read,
            finish("未经复核的底稿【4】【5】。"),
            {"kind": "tool", "tool": "story.create_novel", "arguments": {}},
            finish("孩子误以为父亲是仇人【4】，后来在港口相认【5】。"),
        ],
        scheduler=scheduler,
    )
    assert "证" in packets[2]["decision_feedback"] or "原文" in packets[2]["decision_feedback"]
    assert "两处" in packets[4]["decision_feedback"]
    assert "底稿" in packets[-1]["research"]["review_draft"]
    assert packets[-1]["decision_feedback"]
    assert all(t["name"] in research.REVIEW_TOOLS for t in packets[-1]["tools"])
    assert "底稿" not in json.dumps(response, ensure_ascii=False)
    assert "【1】" in response["content"] and "【2】" in response["content"]
    assert "【4】" not in response["content"]
    evidence = response["context"]["production"]["reading"]
    assert evidence["reviewed"] and evidence["verified_versions"]
    assert evidence["searches"] == 2 and evidence["passages"] == 5
    assert [s["ordinal"] for s in evidence["sources"]] == [36, 68]
    assert "quote" not in evidence["sources"][0]
    with sessions() as db:
        run = db.get(ProductionRun, third)
        task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == third))
        assert task.status == "succeeded" and not task.state["research"].get("draft")
        assert not runtime.tool_context(
            run, {"attempt_id": "a", "task_id": "b", "lease_token": "c"}, task
        ).input_context.get("project_files")
        assert run.policy["max_actions"] == 192 and run.policy["max_total_actions"] == 1800
        assert run.policy["budget_points"] == 0 and "generate" not in run.policy["effects"]


def read_last_matches(packet):
    return {
        "kind": "tool",
        "tool": research.READ,
        "arguments": {"hits": [s["hit"] for s in packet["research"]["recent_hits"]]},
    }


@pytest.mark.parametrize(("topic", "answer"), [
    ("二加二等于多少？", "四。"),
    ("剪辑软件的时间线怎么添加背景音乐？", "把音频拖到音轨上。"),
])
def test_no_pin_recovers_one_book_then_an_unrelated_topic_closes_it(
    studio, monkeypatch, topic, answer,
):
    ref = populate(studio)
    url = start(studio, monkeypatch)
    first = send(studio, url, "小说中是谁在港口归还信物？")
    response, packets = play(
        studio,
        url,
        monkeypatch,
        first,
        [
            search(query="在港口归还信物"),
            read,
            finish("是江雪【1】。"),
        ],
    )
    assert packets[0]["research"]["origin"] == "project"
    thread = response["context"]["production"]["reading"]["thread"]
    assert [item["id"] for item in thread["files"]] == [ref["id"]]
    assert "edition" in thread["files"][0]

    follow_up = send(studio, url, "那之前信物去了哪里？")
    _, packets = play(
        studio,
        url,
        monkeypatch,
        follow_up,
        [
            finish("不是上个话题", basis="unrelated"),
            search(query="带走信物"),
            read,
            finish("江雪带走了信物【1】。"),
        ],
    )
    assert packets[0]["research"]["origin"] == "history"
    assert "book_reading" not in packets[0] and packets[1]["decision_feedback"]
    assert packets[-1]["book_reading"][0]["indexed"] == 90

    other = send(studio, url, topic)
    message, _ = play(studio, url, monkeypatch, other, [finish(answer, basis="unrelated")])
    assert message["content"] == answer
    assert message["context"]["production"]["reading"]["status"] == "closed"
    for question in ("加上三", "再加五"):
        next_id = send(studio, url, question)
        _, packets = play(studio, url, monkeypatch, next_id, [finish("好")])
        assert "research" not in packets[0]


def test_stalled_model_and_reordered_queries_do_not_publish_guesses(studio, monkeypatch):
    ref = populate(studio)
    url = start(studio, monkeypatch)
    rid = send(studio, url, "把江雪的时间线梳理一下", ref)
    response, packets = play(
        studio,
        url,
        monkeypatch,
        rid,
        [
            search(terms=["江雪", "信物"]),
            read,
            search(terms=["信物", "江雪"]),
            search(terms=["江雪", "信物"], parent_id=ref["id"]),
            search(query="根本不存在的事件"),
            *[finish("虚构情节【1】【2】") for _ in range(4)],
        ],
    )
    assert packets[-1]["research"]["read_count"] == 3
    assert packets[3]["decision_feedback"] and packets[4]["research"]["stalls"] == 2
    assert len(packets[-1]["research"]["queries"]) == 2
    assert "虚构" not in response["content"]
    summary = response["context"]["production"]["reading"]
    assert summary["status"] == "insufficient" and not summary["verified_versions"]
    assert not summary["sources"] and not summary["reviewed"]
    rid = send(studio, url, "那山谷里还有谁？")
    response, _ = play(
        studio,
        url,
        monkeypatch,
        rid,
        [
            search(query="山谷"),
            search(query="山沟"),
            finish("捏造的名字", basis="insufficient"),
        ],
    )
    assert "捏造" not in response["content"]
    assert response["context"]["production"]["reading"]["status"] == "insufficient"


def test_retains_and_reopens_early_sources_through_large_batches(studio, monkeypatch):
    ref = book(studio, 96, length=100)
    url = start(studio, monkeypatch)
    rid = send(studio, url, "这本小说中哪里有打捞队？", ref)

    def full_page(packet):
        data = packet["steps"][-1]["receipt"]["data"]
        hits = [h["hit"] for h in data["hits"]]
        assert len(hits) == 12
        return {
            "kind": "tool",
            "tool": research.READ,
            "arguments": {
                "hits": hits,
                **({"retain": [5, 8]} if packet["research"]["sources"] else {}),
            },
        }

    def expand(packet):
        data = packet["research"]
        assert data["read_count"] == 36 and len(data["sources"]) == 24
        assert [s["number"] for s in data["sources"][:2]] == [5, 8]
        assert data["retained"] == [5, 8]
        return {
            "kind": "tool",
            "tool": research.READ,
            "arguments": {
                "source_numbers": [5],
                "before": 50,
                "after": 500,
            },
        }

    def answer(packet):
        data = packet["research"]
        assert data["sources"][-1]["number"] == 37
        assert data["sources"][0]["id"] == data["sources"][-1]["id"]
        assert "打捞队" in data["sources"][-1]["quote"]
        return finish("前段【5】、后段【36】都出现了打捞队。")

    response, _ = play(
        studio,
        url,
        monkeypatch,
        rid,
        [
            search(query="打捞队"),
            full_page,
            search(query="打捞队", offset=12),
            full_page,
            search(query="打捞队", offset=24),
            full_page,
            expand,
            answer,
        ],
    )
    sources = response["context"]["production"]["reading"]["sources"]
    assert [s["number"] for s in sources] == [1, 2]
    assert response["content"] == "前段【1】、后段【2】都出现了打捞队。"


def test_prompt_pressure_preserves_review_numbers_and_user_request():
    from app.modules.harness.prompt_budget import bounded

    packet = {
        "task": {"goal": "理清关系变化"},
        "research": {
            "sources": [
                {
                    "number": n,
                    "quote": "好" * 215,
                    "name": "章" * 120,
                    "id": str(uuid.uuid4()),
                    "parent_name": "山" * 80,
                    "kind": "chapter",
                    "offset": n,
                    "start": n,
                    "end": n + 200,
                }
                for n in range(1, 25)
            ],
            "queries": [{"query": ["云" * 98] * 8}] * 8,
            "recent_hits": [{"name": "湖" * 120, "hit": str(n), "offset": 0} for n in range(16)],
            "review_draft": "复" * 7990 + "【1】【24】",
        },
        "context": {"history": [{"role": "user", "content": "水" * 6000}] * 5},
        "steps": [{"receipt": {"data": {"text": "风" * 11500}}}] * 4,
    }
    view = bounded(packet, research.SYSTEM)
    assert len((research.SYSTEM + json.dumps(view, ensure_ascii=False)).encode()) <= MAX_BYTES
    assert view["task"] == packet["task"]
    assert view["research"]["review_draft"] == packet["research"]["review_draft"]
    assert [s["number"] for s in view["research"]["sources"]] == list(range(1, 25))
    assert len(packet["research"]["sources"][0]["quote"]) == 215


def test_renumbering_skips_code_and_links_and_preserves_order():
    text = "见【9】后又有【3】【9】。示例 `【5】`，[【8】](https://example.test/)。"
    numbered, actual = research._numbered(text)
    assert research._numbers(text) == [9, 3, 9] and actual == {9: 1, 3: 2}
    assert numbered == "见【1】后又有【2】【1】。示例 `【5】`，[【8】](https://example.test/)。"


def test_review_rehydrates_cited_text_after_trim_and_rejects_a_new_version(studio):
    from app.core.errors import Conflict
    from app.modules.harness import text_tools
    from app.modules.tools.contracts import ToolContext
    from tests.test_harness_context import context

    _, sessions, ids = studio
    book(studio, 3, length=300)
    with sessions() as db:
        ctx = context(db, ids)
        target = db.scalar(select(Chapter).where(Chapter.ordinal == 2))
        tc = ToolContext()
        page = text_tools.read_context(
            db,
            ctx,
            tc,
            text_tools.ReadContext(
                locations=[
                    text_tools.Location(
                        kind="chapter",
                        id=target.id,
                        expected_updated_at=target.updated_at,
                        offset=1000,
                    )
                ],
                before=500,
                after=1600,
            ),
        )["sources"][0]
        evidence = {
            **research._public_source(page),
            "quote": "缩略内容",
            "end": page["start"] + len(page["text"]),
        }
        work = {"draft": "先核实这个判断【1】", "sources": [evidence]}
        prompt = {}
        research.prepare_evidence(db, ctx, work, prompt)
        (source,) = prompt["sources"]
        assert len(source["quote"]) == 2000 and source["quote_start"] == 500
        assert source["quote"] == target.content[500:2500]
        assert work["sources"][0]["quote"] == "缩略内容"
        target.content = "新版内容"
        db.commit()
        with pytest.raises(Conflict):
            research.prepare_evidence(db, ctx, work, {})


def test_duplicate_locations_and_imperfect_delimiters_are_normalized():
    first = {"number": 8, "kind": "chapter", "id": "a", "offset": 9, "expected_updated_at": "v"}
    same = {**first, "number": 11}
    other = {**first, "number": 13, "offset": 90}
    answer, items = research._numbered(
        "回港【8】【11】、归还【13}、另见【11]。示例 `【8】`。",
        [first, same, other],
    )
    assert answer == "回港【1】、归还【2】、另见【1】。示例 `【8】`。"
    assert items == {8: 1, 13: 2}


def test_repeated_successful_lookups_end_without_fake_progress(studio, monkeypatch):
    ref = populate(studio)
    url = start(studio, monkeypatch)
    rid = send(studio, url, "江雪的时间线是什么？", ref)
    response, packets = play(studio, url, monkeypatch, rid, [search(query="江雪")] * 5)
    result = response["context"]["production"]["reading"]
    assert result["status"] == "insufficient"
    assert result["searches"] == 1 and result["passages"] == 0
    assert not result["sources"]
    assert len(packets[-1]["steps"]) == 1 and packets[-1]["research"]["stalls"] == 3


def test_long_book_index_leads_and_grouped_citation_review(studio, monkeypatch):
    _, sessions, _ = studio
    ref = populate(studio)
    with sessions.begin() as db:
        rows = db.scalars(select(Chapter).where(Chapter.novel_id == uuid.UUID(ref["id"])))
        for row in rows:
            row.content += "林秋问道，今晚回港吗？高桥摇了摇头。"
    url = start(studio, monkeypatch)
    rid = send(studio, url, "讲讲江雪的感情线", ref)
    long = "归航之后他们重新开始了生活。" * 10 + "【1】【2】"
    accepted = "江雪带走信物【1】，后来又在港口归还【2】。"
    msg, packets = play(
        studio,
        url,
        monkeypatch,
        rid,
        [
            search(query="江雪"),
            read,
            search(query="信物"),
            read,
            finish(long),
            finish(long),
            finish(accepted),
        ],
    )
    lookup = kernel.prepare_cloud_prompt(packets[0])
    assert lookup.system == research.SYSTEM
    assert research.READ_TOOLS <= {tool["name"] for tool in lookup.view["tools"]}
    leads = lookup.view["research"]["files"][0]["leads"]
    assert {"林秋", "高桥"} <= set(leads[0]["terms"])
    assert not lookup.view["research"]["sources"]
    assert kernel.prepare_cloud_prompt(packets[-2]).system == research.REVIEW_SYSTEM
    final = kernel.prepare_cloud_prompt(packets[-1])
    assert final.system == research.FINAL_SYSTEM and not final.view["tools"]
    assert "将每个" in final.view["decision_feedback"]
    assert msg["content"] == accepted and "归航" not in json.dumps(msg, ensure_ascii=False)


def test_output_limits_never_execute_a_partial_decision_or_retry_filtered_content(monkeypatch):
    from types import SimpleNamespace

    from app.adapters import model_sdk
    from app.core.errors import ProviderError

    submitted = []
    end = "length"

    def completion(**kwargs):
        submitted.append(kwargs["max_completion_tokens"])
        # Even well-formed JSON may be one part of a truncated response.
        return [
            {
                "choices": [
                    {
                        "delta": {"content": json.dumps(search(query="未执行"))},
                        "finish_reason": end,
                    }
                ]
            }
        ]

    monkeypatch.setattr(model_sdk, "sdk", lambda: SimpleNamespace(completion=completion))
    config = {"api_key": "fake", "base_url": "http://local.invalid", "model": "fixture"}

    def request(stage, max_tokens=8192):
        view = {"policy": {"max_model_output_tokens": max_tokens}}
        if stage:
            view.update(research={"mode": "inventory"}, next={"stage": stage})
        return kernel._send_cloud(config, kernel.CloudPrompt(research.SYSTEM, view), [])

    with pytest.raises(ProviderError) as exc:
        request("lookup")
    assert exc.value.detail == {"retryable": True} and "未执行" not in str(exc.value.detail)
    with pytest.raises(ProviderError) as exc:
        request(None)
    assert exc.value.detail == {"output_truncated": True}
    end = "content_filter"
    with pytest.raises(ProviderError) as exc:
        request("read")
    assert not exc.value.detail.get("retryable")
    end = "stop"
    assert request("refine", 1000).action == search(query="未执行")
    assert request("synthesize").action == search(query="未执行")
    assert submitted == [8192, 8192, 8192, 1000, 8192]


def test_editorial_report_is_private_and_stall_can_use_existing_sources(studio, monkeypatch):
    ref = populate(studio)
    url = start(studio, monkeypatch)
    rid = send(studio, url, "讲讲江雪的时间线", ref)
    accepted = "江雪带走信物【1】，后来在港口归还了它【2】。"
    msg, packets = play(
        studio,
        url,
        monkeypatch,
        rid,
        [
            search(query="江雪"),
            read,
            search(query="信物"),
            read,
            search(query="江雪"),
            finish("原始答案【1】【2】"),
            finish("经核查，初稿中有两处问题【1】【2】"),
            finish(accepted),
        ],
    )
    ready = kernel.prepare_cloud_prompt(packets[5])
    assert ready.view["next"]["stage"] == "synthesize"
    assert research.READ_TOOLS <= {t["name"] for t in ready.view["tools"]}
    assert ready.view["research"]["sources"]
    retry = kernel.prepare_cloud_prompt(packets[-1])
    assert retry.system == research.FINAL_SYSTEM and not retry.view["tools"]
    assert "review_draft" not in retry.view["research"]
    assert "原始答案" not in json.dumps(retry.view, ensure_ascii=False)
    assert msg["content"] == accepted
    assert "初稿" not in json.dumps(msg, ensure_ascii=False)
    assert msg["context"]["production"]["reading"]["searches"] == 2


def test_numbered_chapter_opens_the_real_title_and_checks_the_end(studio, monkeypatch):
    _, sessions, _ = studio
    ref = populate(studio)
    quote = "灯塔里的那把铜钥匙已经还给林秋了"
    with sessions.begin() as db:
        rows = db.scalars(select(Chapter).where(Chapter.ordinal.in_([39, 43])))
        for row in rows:
            row.title = "第三卷" if row.ordinal == 39 else "第39章 暮色"
            row.content = "风停了。" * 840 + "高桥说：“" + quote + "。”"
    url = start(studio, monkeypatch)
    rid = send(studio, url, "第39章里他们找到钥匙了吗？最后又交给了谁？", ref)

    def first(packet):
        prompt = kernel.prepare_cloud_prompt(packet)
        assert prompt.view["next"]["stage"] == "chapter"
        action = prompt.view["next"]["example"]
        assert action["arguments"] == {"query": "第39章", "field": "title"}
        return action

    def read_all(packet):
        prompt = kernel.prepare_cloud_prompt(packet)
        row = prompt.view["research"]["recent_hits"][0]
        assert row["ordinal"] == 43
        action = {"kind": "tool", "tool": research.READ, "arguments": {"hits": [row["hit"]]}}
        normalized = kernel._entry_action(prompt, action)
        assert normalized["arguments"].keys() == {"hits"}
        assert prompt.view["next"]["example"]["arguments"]["after"] == 9000
        return normalized

    correct = f"高桥说“{quote}”【1】。"
    msg, packets = play(
        studio,
        url,
        monkeypatch,
        rid,
        [
            first,
            read_all,
            finish(correct),
            finish("高桥说“所有的东西都沉入了海底”【1】。"),
            finish(correct),
        ],
    )
    notes = kernel.prepare_cloud_prompt(packets[2])
    assert notes.system == research.SYSTEM and notes.view["tools"]
    assert quote in notes.view["research"]["sources"][0]["text"]
    review = kernel.prepare_cloud_prompt(packets[3])
    assert review.system == research.REVIEW_SYSTEM
    assert quote in review.view["research"]["sources"][0]["quote"]
    assert "逐字" in packets[-1]["decision_feedback"]
    assert msg["content"] == correct
    source = msg["context"]["production"]["reading"]["sources"][0]
    assert source["ordinal"] == 43
    assert source["offset"] == len("风停了。" * 840 + "高桥说：“")


def test_unverified_cast_list_is_not_published_even_when_a_marker_exists(studio, monkeypatch):
    ref = populate(studio)
    url = start(studio, monkeypatch)
    rid = send(studio, url, "这本小说有哪些重要的女角色？", ref)
    correct = "江雪和小荷在终场被称为船主【1】。"
    msg, packets = play(
        studio,
        url,
        monkeypatch,
        rid,
        [
            search(query="船主"),
            read,
            search(query="江雪"),
            read,
            finish(correct),
            finish("主要人物有江雪、徐月、季荷、姜红、吴江、小荷【1】。"),
            finish(correct),
        ],
    )
    assert packets[-1]["research"]["cast"]
    assert "名单" in packets[-1]["decision_feedback"]
    assert msg["content"] == correct


def test_chapter_can_continue_on_the_wire_without_a_file_id_or_guessed_offset(studio, monkeypatch):
    """Exercise the actual SDK request/response boundary with a synthetic, local peer."""
    from types import SimpleNamespace

    from app.adapters import model_sdk

    _, sessions, _ = studio
    ref = populate(studio)
    fact = "旧船最终停在青沙渡口"
    with sessions.begin() as db:
        row = db.scalar(select(Chapter).where(Chapter.ordinal == 77))
        row.content = "风🌊" * 10700 + fact
    url = start(studio, monkeypatch)
    rid = send(studio, url, "第77章的船最终停在哪里？", ref)
    windows = []

    def local_peer(**req):
        assert req["api_base"] == "http://local.invalid"
        value = json.loads(req["messages"][1]["content"][0]["text"])
        stage, info = value["next"]["stage"], value["research"]
        if stage in {"chapter", "read"}:
            action = value["next"]["example"]
            if stage == "read":
                action["arguments"] = {"hits": action["arguments"]["hits"]}
        else:
            last = info["sources"][-1]
            if stage == "review":
                assert fact in last["quote"]
            else:
                windows.append((last["start"], len(last["text"])))
            if last.get("next_offset") is not None:
                action = {
                    "kind": "tool",
                    "tool": research.READ,
                    "arguments": {
                        "continuations": [last["number"]],
                    },
                }
            else:
                assert fact in last.get("text", last.get("quote", ""))
                action = finish("停在青沙渡口" + last["cite"] + "。")
        return [
            {
                "choices": [
                    {
                        "delta": {"content": json.dumps(action)},
                        "finish_reason": "stop",
                    }
                ]
            }
        ]

    def decision(packet):
        return kernel._send_cloud(
            {"base_url": "http://local.invalid", "model": "fixture", "api_key": "fixture"},
            kernel.prepare_cloud_prompt(packet),
            [],
        ).action

    monkeypatch.setattr(model_sdk, "sdk", lambda: SimpleNamespace(completion=local_peer))
    msg, _ = play(studio, url, monkeypatch, rid, [decision] * 6)
    assert windows == [(0, 9000), (9000, 9000), (18000, 3400 + len(fact))]
    assert msg["content"] == "停在青沙渡口【1】。"
    (source,) = msg["context"]["production"]["reading"]["sources"]
    assert (source["ordinal"], source["offset"]) == (77, 18000)


@pytest.mark.parametrize(
    ("goal", "mode", "title"),
    [
        ("请看看第 77 章", "investigate", "第77章"),
        ("这本小说第77章讲了什么", "investigate", "第77章"),
        ("第七十七章", "investigate", "第七十七章"),
        ("Chapter   77", "investigate", "Chapter 77"),
        ("第77章之后", "investigate", None),
        ("第77章和第88章", "investigate", None),
        ("介绍一下江雪的身世", "investigate", None),
        ("你看这本小说讲了什么", "overview", None),
        ("简单介绍一下这本小说", "overview", None),
        ("请帮我润色第77章", None, None),
        ("给我续写第七十七章", None, None),
        ("请翻译第77章", None, None),
        ("把目录里有哪些章节告诉我", None, None),
    ],
)
def test_chapter_request_or_followup_does_not_become_a_whole_book_summary(goal, mode, title):
    from types import SimpleNamespace

    data = SimpleNamespace(
        content=goal, media=None, scope=[], references=[], attachments=[], production=None
    )
    files = [{"kind": "novel", "id": "a", "expected_updated_at": "v"}]
    for origin, history in (
        ("current", {"project_files": files}),
        ("history", {"reading_thread": {"files": files}}),
    ):
        run = SimpleNamespace(context={}, work_id=None)
        research.begin(run, data, history)
        thread = run.context.get("reading_thread", {})
        assert thread.get("mode") == mode
        assert thread.get("chapter_title") == title
        if mode:
            assert thread["origin"] == origin
        else:
            assert not thread


def test_verbatim_quotes_resolve_their_own_citation_in_public_order(studio, monkeypatch):
    url = start(studio, monkeypatch)
    rid = send(studio, url, "找到两次提到信物时孩子们的原话了吗？", populate(studio))
    early, late = "两个孩子以为父亲是仇人", "孩子们终于和父亲相认"
    msg, packets = play(
        studio,
        url,
        monkeypatch,
        rid,
        [
            search(query="信物", order="position"),
            read,
            finish(f"后来“{late}”【1】，之前“{early}”【2】。"),  # Both exist, both links are wrong.
            finish(f"后来“{late}”【2】，之前“{early}”【1】。"),
        ],
    )
    assert "对应编号" in packets[-1]["decision_feedback"]
    assert msg["content"] == f"后来“{late}”【1】，之前“{early}”【2】。"
    reading = msg["context"]["production"]["reading"]
    assert [(s["number"], s["ordinal"], s["offset"]) for s in reading["sources"]] == [
        (1, 68, len("江雪在港口归还信物。")),
        (2, 36, len("江雪带走信物。")),
    ]
    assert reading["thread"]["last_sources"] == reading["sources"]
