"""The live, task-scoped index. Search never loads a schema or invokes a tool."""

import json
import re
import unicodedata

from app.core.localization import render_labels
from app.modules.harness.prompt_budget import MAX_TOOLS
from app.modules.tools import capabilities

PAGE_SIZE = 24
MAX_PAGE = 32
MAX_QUERY = 160
# Examples are retrieval metadata, never intent or authority. Extensions remain
# searchable by their own description, group, name and declared output.
_HINTS = {
    "web.search": "搜索公开网页、最新报道、资料、教程和原文。web research news articles",
    "web.image_search": "找网上已有图片、剧照、海报和构图参考。find reference images photos stills",
    "web.video_search": "找网上已有视频、实拍片段、运镜示例和短片。find videos clips footage",
    "web.read": "阅读公开链接的网页正文。read public page",
    "web.find": "在已读网页内查找原文。find in page",
    "web.view": "查看检索图片和视频封面。inspect images and video thumbnails",
    "cloud.search": "在飞书云文档、百度网盘或 Google Drive 搜索个人文件。find drive files",
    "cloud.open": "打开已查到的文档原文、图片、视频或音频。open drive file",
    "media.quote": "估价、询价、只报价，核对一批生成任务的积分，不提交。quote price",
    "media.plan": "规划图片、视频或音频的生成批次，交用户审核方案。generation plan",
    "media.models": "核对模型输入、参考素材和规格限制。model capabilities",
    "project.search_text": "在项目原文里查小说章节或剧本情节。search passages",
    "project.read_context": "回读命中段落的上下文，核对原文。read context",
    "skill.load": "读取用户选择或允许匹配的技能正文，固定版本。load skill",
    "skill.read_file": "按路径分页读取技能参考文件。read reference",
}


def _terms(value):
    parts = re.findall(r"[\u3400-\u9fff]+|[a-z0-9]+", value)
    for part in parts:
        if len(part) > 1 and not part.isascii():
            yield from (part[i:i + 2] for i in range(len(part) - 1))
        else:
            yield part


def _normalize(text):
    return unicodedata.normalize("NFKC", text).casefold().strip()


def ranker(query):
    """A stable lexical shortlist. The model can search again or browse all."""
    phrase = _normalize(query)
    terms = set(_terms(phrase))

    def score(name, text):
        key = _normalize(name)
        body = _normalize(text)
        if phrase and key == phrase:
            return 100000
        return (
            (1000 if phrase and phrase in key else 0)
            + (300 if phrase and phrase in body else 0)
            + 4 * len(terms.intersection(_terms(key)))
            + len(terms.intersection(_terms(body)))
        )

    return score


def index(ctx, context, run, task, *, names=None):
    from app.modules.harness import guidance, research

    effects = set(run.policy["effects"])
    read_only = (
        guidance.is_impact(task) or research.reviewing(task)
        or effects <= {"read"} or bool(run.context.get("side_for"))
    )
    return {
        item.name: (item, reason)
        for item, reason in capabilities.tool_index(
            ctx=ctx, context=context, names=names, allowed=research.review_tools(task),
            read_only=read_only,
        )
        # Coordinators can plan generation for approval. Discovery cannot grant it.
        if (policy := capabilities.policy_for(item.name)) is not None
        and (policy.effect in effects or (
            policy.effect == "generate" and not read_only
            and run.conversation_id and task.kind == "agent"
        ))
    }


def schema(entries):
    available = sorted(name for name, (_, reason) in entries.items() if reason is None)
    names = {
        "type": "array", "items": {"type": "string"}, "maxItems": MAX_TOOLS if available else 0,
    }
    if available and len(available) <= 96:
        names["items"]["enum"] = available
    groups = sorted({entries[n][0].group for n in available})
    group = {"type": "string"}
    if 0 < len(groups) <= 64:
        group["enum"] = groups
    return {
        "name": "capabilities.discover",
        "description": (
            "按用途 query 或 group 搜索可用工具，用 next_offset 翻页。"
            "使用 names 按准确名称加载最多 4 项，检索不会自动调用。"
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "group": group, "names": names,
                "query": {"type": "string", "maxLength": MAX_QUERY},
                "offset": {"type": "integer", "minimum": 0},
                "limit": {"type": "integer", "minimum": 1, "maximum": MAX_PAGE},
            },
            "additionalProperties": False,
        },
    }


def valid(arguments):
    return (
        arguments.keys() <= {"group", "names", "query", "offset", "limit"}
        and all(isinstance(arguments.get(k, ""), str) and len(arguments.get(k, "")) <= MAX_QUERY
                for k in ("group", "query"))
        and type(arguments.get("offset", 0)) is int and arguments.get("offset", 0) >= 0
        and type(arguments.get("limit", 1)) is int and 1 <= arguments.get("limit", 1) <= MAX_PAGE
        and not (arguments.get("names") and {"query", "offset", "limit"} & arguments.keys())
    )


def entry(item, reason):
    policy = capabilities.policy_for(item.name)
    text = render_labels(item.description)
    if hint := _HINTS.get(item.name):
        text = f"{hint} {text}"
    return {
        "name": item.name, "group": item.group, "description": text[:180],
        "available": reason is None, "unavailable_reason": reason,
        "effect": policy.effect, "output": policy.output_kind, "scope": policy.scope,
        "review": item.review, "charges": policy.charges_on_invoke,
    }


def page(entries, arguments):
    names = arguments.get("names")
    query = arguments.get("query", "").strip()
    group = arguments.get("group")
    offset = arguments.get("offset", 0)
    limit = arguments.get("limit", PAGE_SIZE)
    score = ranker(query) if query else None
    results = []
    for name, (item, reason) in entries.items():
        if group is not None and group != item.group:
            continue
        if (names and name not in names) or (not names and reason is not None):
            continue
        weight = 0
        if score:
            weight = score(name, " ".join((
                item.group, render_labels(item.description), _HINTS.get(name, ""),
                capabilities.policy_for(name).output_kind,
            )))
            if not weight:
                continue
        results.append((-weight, name))
    results.sort()
    count = len(results)
    # Bound encoded bytes as well as the number of rows. Wide labels and
    # JSON escaping must not turn a page into an unparseable receipt excerpt.
    chosen, size = [], 0
    for _, name in results[offset:offset + limit]:
        row = entry(*entries[name])
        size += len(json.dumps(row, ensure_ascii=False).encode()) + 2
        if not names and chosen and size > 16_000:
            break
        chosen.append(row)
    end = offset + len(chosen)
    return chosen, {"total": count, "offset": offset, "next_offset": end if end < count else None}
