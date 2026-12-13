"""A compact model view over the full, versioned reading receipts.

The persisted input proof and tool invocations use the original packet. Only
this projection is sent to the text model, after authorization and before
applying its request budget.
"""

from app.modules.harness import research


def _pick(data, keys):
    return {key: data[key] for key in keys if data.get(key) is not None}


def _schema(value):
    # Drop generated display titles, preserving actual property names, required
    # fields, enum values, constraints and every permission-edited schema.
    if isinstance(value, list):
        return [_schema(child) for child in value]
    if not isinstance(value, dict):
        return value
    return {
        key: (
            {name: _schema(v) for name, v in child.items()}
            if key in {"properties", "$defs"}
            else _schema(child)
        )
        for key, child in value.items()
        if key != "title"
    }


def _hits(data):
    hits = data["hits"]
    size = min(180, 2150 // max(1, len(hits)))
    result = []
    for item in hits:
        # Keep enough text around the match to choose the next read. These
        # snippets cannot be cited. Each handle resolves server-side.
        start = max(0, min(75, item["offset"]) - 36)
        result.append(
            {
                **_pick(item, ("hit", "name", "parent_name", "ordinal", "offset")),
                "excerpt": item["excerpt"][start : start + size],
            }
        )
    return result


def _source(item, expanded):
    row = _pick(item, ("number", "kind", "name", "ordinal", "parent_name", "offset", "next_offset"))
    row["cite"] = f"【{item['number']}】"
    if expanded:
        return {**row, **_pick(expanded, ("start", "text", "next_offset"))}
    return {**row, **_pick(item, ("quote", "quote_start"))}


def model_view(packet):
    """Present a single copy of the latest full batch plus the working set."""
    context = packet.get("context") or {}
    view = {
        "tools": [
            {
                **_pick(t, ("name", "description", "available")),
                "input_schema": _schema(t.get("input_schema", {})),
            }
            for t in packet["tools"]
        ],
        "policy": packet["policy"],
        "task": {
            k: v
            for k, v in packet["task"].items()
            if k
            in (
                "goal",
                "role",
                "expected_output",
                "quality_requirements",
                "output_requirements",
            )
            and v
        },
        "context": {
            **{k: context[k] for k in ("references", "omitted") if context.get(k)},
            "history": [
                _pick(m, ("role", "content", "partial", "trust"))
                for m in context.get("history", [])
            ],
            "facts": {k: v for k, v in context.get("facts", {}).items() if v},
        },
    }
    for key in (
        "answer",
        "personal_memory",
        "scope",
        "skills",
        "guidance",
        "work_id",
        "decision_feedback",
        "review_decision",
        "sandbox",
        "earlier_messages",
        "dependencies",
        "preserved_results",
        "replaced_results",
    ):
        if packet.get(key):
            view[key] = packet[key]
    info = dict(packet["research"])
    info["files"] = [
        _pick(item, ("id", "name", "kind", "entries", "ordinal", "parent_name"))
        for item in info.get("files", [])
    ]
    # Search cues are untrusted, scoped by edition and never numbered.
    guides = {b["id"]: b for b in packet.get("book_reading", []) if b.get("leads")}
    for item in info["files"]:
        if item["kind"] == "novel" and (book := guides.get(item["id"])):
            item["entries"] = book["entries"]
            item["leads"] = book["leads"]
    info["previous_locations"] = [
        _pick(item, ("kind", "id", "name", "offset", "expected_updated_at", "ordinal"))
        for item in info.get("previous_locations", [])
    ]
    steps = packet.get("steps", [])
    latest = steps[-1].get("receipt", {}) if steps else {}
    expanded = {}
    if latest.get("status") == "succeeded":
        data = latest.get("data") or {}
        if latest["tool"] == research.SEARCH and "hits" in data:
            info["recent_hits"] = _hits(data)
        if (
            latest["tool"] == research.READ
            and "sources" in data
            and info.get("read_count", 0) > info.get("review_reads", 0)
        ):
            expanded = {item["number"]: item for item in data["sources"]}
    info["sources"] = [_source(item, expanded.get(item["number"])) for item in info["sources"]]
    # Preserve other project reads, failed tool results, approval decisions,
    # and the latest independent sandbox output. Never repeat old full-text pages.
    view["steps"] = [
        step
        for step in steps
        if step.get("receipt", {}).get("tool") not in research.READ_TOOLS
        or step.get("receipt", {}).get("status") != "succeeded"
    ]
    if latest.get("tool") in research.READ_TOOLS:
        info["last_action"] = _pick(latest, ("status", "tool", "truncated"))
    view["research"] = info
    view["next"] = _direction(info, latest, packet["tools"])
    if view["next"]["stage"] == "final":
        view["tools"] = []
        info.pop("recent_hits", None)
        if info.get("direct_answer"):
            info.pop("review_draft", None)
    return view


def _direction(info, latest, tools):
    """Suggest a next step without restricting the available search strategies."""
    active = {t["name"] for t in tools if t.get("available", True)}
    data = latest.get("data") or {}
    if info.get("review_draft") and (
        info.get("direct_answer") or info.get("attribution_retry") or info.get("stalls")
    ):
        return {"stage": "final", "rule": "只提交根据原文核实的完整答复，删除无法支持的判断。"}

    queries = info.get("queries", [])
    if (
        info.get("chapter_title")
        and not info.get("review_draft")
        and not any(q.get("field") == "title" for q in queries)
        and research.SEARCH in active
    ):
        return {
            "stage": "chapter",
            "rule": "先按读者指定的原始章名定位。卷名、序章会使目录序号与章号不一致。",
            "example": {
                "kind": "tool",
                "tool": research.SEARCH,
                "arguments": {"field": "title", "query": info["chapter_title"]},
            },
        }
    if (
        latest.get("tool") == research.SEARCH
        and latest.get("status") == "succeeded"
        and data.get("hits")
        and research.READ in active
        and not info.get("stalls")
    ):
        hits = data["hits"]
        batch = [hits[i]["hit"] for i in sorted({0, len(hits) // 2, len(hits) - 1})]
        args = {"hits": batch}
        if data.get("field") == "title" and len(hits) <= 3 and data.get("kind") == "chapter":
            args.update(before=0, after=min(9000, 12000 // len(batch)))
        return {
            "stage": "read",
            "rule": "按相关性选择命中回读，或换词继续查。示例仅供参考，检索摘要不能作为证据。",
            "example": {"kind": "tool", "tool": research.READ, "arguments": args},
        }
    if info.get("review_draft"):
        return {
            "stage": "review",
            "rule": (
                "逐项核对原文、角色、原话、时间和因果。有缺口继续查证，否则直接给读者完整答案。"
            ),
        }
    if not info["sources"]:
        return {
            "stage": "search",
            "rule": (
                "先定位原文。若上次没有结果，缩短搜索词或改查别名、相关人物、关键事件。"
                "直接查找多个关键词时用 terms，不能将空格分隔的多个词当作原文。"
            ),
        }
    if info.get("mode") in {"timeline", "inventory"} and info["checked_queries"] < 2:
        return {
            "stage": "refine",
            "checked": [q["query"] for q in queries],
            "rule": "根据已读事实换一组线索查证并回读，核实转折、遗漏和反例。不要重复已有检索。",
        }
    return {
        "stage": "synthesize",
        "rule": (
            "检查是否覆盖用户的每个问题。还缺依据时继续搜索或扩大阅读范围，足够时逐项作答并标明来源。"
        ),
    }


def short_hits(view):
    """Shorten only the scoped handles shown to this one model decision.

    Keep the original, versioned hit in the tool argument and persisted intent.
    The map is local to the authorized prompt. An unknown alias is rejected by
    the ordinary tool validator, never guessed from an ordinal or current row.
    """
    info = view["research"]
    items = info.get("recent_hits", [])
    if not items:
        return {}
    base = info.get("search_count", 0) * 20
    codes = {item["hit"]: item.get("alias", f"h{base + i}") for i, item in enumerate(items, 1)}
    info["recent_hits"] = [
        {
            **_pick(row, ("name", "parent_name", "ordinal", "offset", "excerpt")),
            "hit": codes[row["hit"]],
        }
        for row in items
    ]
    args = view["next"].get("example", {}).get("arguments", {})
    if "hits" in args:
        args["hits"] = [codes[h] for h in args["hits"]]
    for tool in view["tools"]:
        if tool["name"] == research.SEARCH:
            props = tool.get("input_schema", {}).get("properties", {})
            if "within_hit" in props:
                props["within_hit"] = {"type": "string", "enum": list(codes.values())}
    return {alias: key for key, alias in codes.items()}


def resolve_hits(aliases, action):
    if not aliases or not isinstance(action, dict) or action.get("kind") != "tool":
        return action
    args = action.get("arguments")
    if not isinstance(args, dict):
        return action
    if action.get("tool") == research.READ and isinstance(args.get("hits"), list):
        hits = [aliases.get(h, h) if isinstance(h, str) else h for h in args["hits"]]
        return {**action, "arguments": {**args, "hits": hits}}
    if action.get("tool") == research.SEARCH and isinstance(args.get("within_hit"), str):
        if key := aliases.get(args["within_hit"]):
            return {**action, "arguments": {**args, "within_hit": key}}
    return action
