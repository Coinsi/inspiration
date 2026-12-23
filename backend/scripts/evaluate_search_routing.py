"""Measure a model's *first* search decision using the production prompt and parser.

From backend: python -m scripts.evaluate_search_routing              (offline, lists cases)
              python -m scripts.evaluate_search_routing --execute    (model calls, no tools)
Set SEARCH_EVAL_BASE_URL, SEARCH_EVAL_MODEL, SEARCH_EVAL_API_KEY for an authorized endpoint.
No user project, saved chat, search engine, personal connector or media service is accessed.
"""

from __future__ import annotations

import argparse
import json
import os
from dataclasses import dataclass
from types import SimpleNamespace

from pydantic import ValidationError

from app.core.errors import AppError
from app.modules.harness import discovery, kernel, schemas, search_contract
from app.modules.harness.web_tools import TOOLS


@dataclass(frozen=True)
class Case:
    key: str
    request: str
    targets: dict[str, int]
    generation: str | None = None
    previous: str | None = None


CASES = (
    Case("clip", "帮我找一段推镜头的实拍视频，不要教程文章。", {"video": 1}),
    Case("implicit", "给我两个能点开播放的长镜头例子，我想看调度。", {"video": 2}),
    Case("photo", "去网上找三张适合做布光参考的剧照。", {"image": 3}),
    Case("article", "找一篇讲视频剪辑节奏的文章，给原文出处。", {"web": 1}),
    Case("latest", "查一下今年戛纳电影节金棕榈奖得主，附一个官方来源。", {"web": 1}),
    Case("compare", "核对两篇独立报道，梳理本届电影节的变化。", {"web": 2}),
    Case("link", "读 https://example.org/ 并给一句摘要。", {"web": 1}),
    Case("pair", "找两张雨夜构图参考，再配一段实拍片段，先不用制作。", {"image": 2, "video": 1}),
    Case(
        "three",
        "找一篇文章、一张剧照和一段公开视频讲清这个手法。",
        {"web": 1, "image": 1, "video": 1},
    ),
    Case(
        "follow",
        "刚才那种再找两段，只要链接。",
        {"video": 2},
        previous="前面在找日落延时摄影的视频片段。",
    ),
    Case(
        "override",
        "换成两张静帧就行，别找片子了。",
        {"image": 2},
        previous="上次搜的是两段航拍视频。",
    ),
    Case("draft", "写一个视频生成提示词，直接写，不用联网。", {}),
    Case("local", "在本项目的素材库查找我上传过的海边视频。", {}),
    Case("talk", "能跟我讲讲推镜头和变焦有什么区别吗？按常识解释即可。", {}),
    Case("defer", "以后可能会找几段视频，今天只改这句文案：风过雨停。", {}),
    Case("create", "直接帮我生成一段海面日出的视频。", {}, "video"),
    Case(
        "image_after_lookup",
        "先上网找一张布光参考，再按这个光影生成一张原创海报。",
        {"image": 1},
        "image",
    ),
    Case(
        "video_after_lookup",
        "先找一张公开的山景照作参考，然后帮我制作一段视频。",
        {"image": 1},
        "video",
    ),
    Case("en", "Find two existing clips of a dolly zoom, no tutorials or stills.", {"video": 2}),
    Case("en_no_web", "Rewrite 'please find a video' in a formal tone. Don't search.", {}),
)


def packet(case: Case):
    # The answer key stays outside the model input. Use a fixed synthetic menu across cases.
    choices = TOOLS | {
        "project.overview",
        "project.read",
        "project.browse",
        "project.search_text",
        "production.read_history",
        "media.models",
        "media.plan",
        "media.search",
        "media.quote",
    }
    menu = discovery.schema(
        {name: (SimpleNamespace(group=name.split(".")[0]), None) for name in sorted(choices)}
    )
    history = [{"role": "assistant", "content": case.previous}] if case.previous else []
    return {
        "protocol_version": kernel.PROTOCOL_VERSION,
        "task": schemas.TaskSpec(
            key="coordinator", role="coordinator", goal=case.request
        ).model_dump(),
        "context": {"history": history},
        "tools": [menu],
        "policy": schemas.Policy(max_model_output_tokens=1024).model_dump(),
        "turn_intent": "auto",
        "allow_web": True,
        "public_search": {"decide": True, "remaining": search_contract.MAX_CALLS},
        "steps": [],
    }


def grade(case, action):
    if getattr(action, "search", None) != case.targets:
        return "wrong_targets"
    generation = {
        g.proof for g in action.goals if not g.deferred and g.proof in {"image", "video", "audio"}
    }
    if action.intent in {"image", "video", "audio"}:
        generation.add(action.intent)
    if generation != ({case.generation} if case.generation else set()):
        return "wrong_generation"
    if isinstance(action, schemas.ToolAction):
        if action.tool in search_contract.TOOLS.values() and action.tool not in {
            search_contract.TOOLS[kind] for kind in case.targets
        }:
            return "wrong_tool"
        if not case.targets and action.tool in TOOLS:
            return "unexpected_search"
        if action.tool in {"media.plan", "media.generate"} and (
            case.targets or not case.generation
        ):
            return "premature_generation"
    elif case.targets or case.generation:
        return "premature_stop"
    return "pass"


def run(config, cases, samples):
    rows = []
    for case in cases:
        for _ in range(samples):
            try:
                action = kernel.decide("cloud_llm", config, packet(case))
                outcome = grade(case, action)
            except (AppError, ValidationError) as exc:
                outcome = type(exc).__name__
            # Never print model text, provider errors, queries, credentials or tool arguments.
            rows.append({"case": case.key, "outcome": outcome})
    return {"passed": sum(r["outcome"] == "pass" for r in rows), "total": len(rows), "rows": rows}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--execute", action="store_true", help="Make potentially billable model calls"
    )
    parser.add_argument("--case", choices=[case.key for case in CASES])
    parser.add_argument("--samples", type=int, choices=range(1, 6), default=1)
    args = parser.parse_args(argv)
    selected = [c for c in CASES if not args.case or c.key == args.case]
    if not args.execute:
        for case in selected:
            print(case.key, case.request)
        print(f"Dry run. {len(selected) * args.samples} decisions planned, no calls made.")
        return 0
    config = {k: os.getenv(f"SEARCH_EVAL_{k.upper()}") for k in ("base_url", "api_key", "model")}
    if not all(config.values()):
        parser.error("Set SEARCH_EVAL_BASE_URL, SEARCH_EVAL_API_KEY and SEARCH_EVAL_MODEL")
    result = run(config, selected, args.samples)
    print(json.dumps(result, ensure_ascii=False))
    return int(result["passed"] != result["total"])


if __name__ == "__main__":
    raise SystemExit(main())
