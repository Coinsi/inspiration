"""Typed public research goals. Only server-side search/read receipts can satisfy them."""

from __future__ import annotations

from app.adapters import public_web
from app.core.config import settings
from app.core.localization import msg
from app.modules.harness import schemas, turn_intent
from app.modules.tools import capabilities

MAX_CALLS = 16
MAX_SOURCES = 24
TOOLS = {"web": "web.search", "image": "web.image_search", "video": "web.video_search"}

INSTRUCTIONS = """
有 public_search 时，按用户本轮要拿到的结果、上下文、否定和先后条件判断是否需要公开资料。
当 public_search.decide=true，首个动作顶层必须给 search 对象（澄清 question 除外）。
写在 message 之前，不放进 arguments。自行选类型，不要让用户选择工具或检索模式。
参考 previous 理解澄清前的需求，以用户最新要求为准。minimum 是用户明确指定的最低要求。
无需联网填 "search":{}。仅查项目、个人文件、复用已选来源、写提示词或直接生成时不要默认搜索。
查公开事实、最新资料或阅读指定链接用 web；找现成图片、剧照用 image；找现成视频或运镜片段用 video。
数量填各类最少需要的不同来源数，未指定时每类 1，总共最多 24，超出先澄清分批。可同时要多类。
“找两段推镜头实拍，不要教程” → {"kind":"tool","intent":"answer","search":{"video":2},
"tool":"capabilities.discover","arguments":{"names":["web.video_search"]}}。
“找一篇文章和两张配图” → "search":{"web":1,"image":2}。不能用文章替代视频或以封面充当图片。
“写视频提示词，不用搜” → "intent":"draft","search":{}。
“帮我生成视频” → "intent":"video","search":{}。
“先查图，再帮我制作视频” → "search":{"image":1}，goals 分别为 source 和 video。
检索与制作独立。只查资料可用 intent=answer，goals 中的 image/video 指生成新文件，绝不用于找参考。
"""

PROGRESS_INSTRUCTIONS = """
public_search.targets 为本轮已确定的最低要求，后续省略 search。不得降低或绕过要求。
missing 标出缺少的类型、数量和工具。优先补齐尚未尝试的类型；失败或不足时更换关键词、语言或来源。
剩余次数 remaining 含变体、阅读和预览。web 需要读到正文，图片和视频需专属搜索结果。
已齐时用已有证据回答，不要重复搜索。逐项引用，网页用链接，图和视频用实际 #ref- 编号。
数量足够仍要判断相关性。确无匹配结果时用 basis="insufficient"，不得凑数、据此生成或暗示已完成。
"""


def enabled(run, task):
    # Old checkpoints never acquire a new mandatory field midway through a run.
    return bool(
        run.context.get("search_contract_version") == 1
        and run.context.get("allow_web")
        and not run.context.get("private_drive")
        and settings.web_research_enabled
        and turn_intent.deciding(run, task)
    )


def focus_for(run, task):
    return run.context.get("search_focus") if task.key == "coordinator" else None


def observe(run, task, state, action):
    """Bind the declared minimum once. A later model action cannot waive a requirement."""
    if not enabled(run, task) or isinstance(action, schemas.QuestionAction):
        return
    focus = focus_for(run, task)
    current = state.get("search_targets")
    proposed = action.search
    if proposed is None:
        if current is None and not focus:
            return "web.decide"
        proposed = current or {}
    if focus:
        proposed = {focus: 1, **proposed}
    if current and proposed != current:
        return "web.keepTargets"
    goals = [g.model_dump() for g in action.goals] or state.get("goals", [])
    source_count = sum(g["count"] for g in goals if g["proof"] == "source" and not g["deferred"])
    if sum(proposed.values()) > MAX_SOURCES or source_count > sum(proposed.values()):
        return "web.checkTargets"
    if not proposed and isinstance(action, schemas.ToolAction) and action.tool in TOOLS.values():
        return "web.checkTargets"
    state["search_targets"] = proposed
    if (
        proposed
        and not (goals or state.get("goal_revision"))
        and action.intent in (None, "answer", "draft")
    ):
        # A search with no production objective is a read-only answer.
        state.setdefault("turn_intent", action.intent or "answer")


def identity(item, focus=None):
    """Distinct evidence, not hits. A tracking variant or redirect is still one source."""
    kind = item.get("kind", "web")
    if kind == "web":
        if not item.get("read") or (focus == "web" and not item.get("searched")):
            return None
        url = item.get("resolved_url") or item.get("url")
    elif kind in ("image", "video") and item.get("searched"):
        url = item.get("image_url") if kind == "image" else item.get("url")
    else:
        return None
    if url:
        return kind, public_web.canonical(url)


def counts(state, focus=None, *, cited=False):
    seen = set()
    result = dict.fromkeys(state.get("search_targets", {}), 0)
    if not result:
        return result
    for item in state.get("web_sources", []):
        if cited and not item.get("cited"):
            continue
        key = identity(item, focus)
        if key and key[0] in result and key not in seen:
            result[key[0]] += 1
            seen.add(key)
    return result


def missing(state, focus=None, *, cited=False):
    have = counts(state, focus, cited=cited)
    return {k: n - have[k] for k, n in state.get("search_targets", {}).items() if n > have[k]}


def progress(run, task):
    state = task.state
    focus = focus_for(run, task)
    result = {"remaining": max(0, MAX_CALLS - state.get("web_calls", 0))}
    if "search_targets" not in state:
        result["decide"] = True
        if focus:
            result["minimum"] = {focus: 1}
        if state.get("previous_search"):
            result["previous"] = state["previous_search"]
    else:
        result["targets"] = state["search_targets"]
        result["available"] = counts(state, focus)
        result["missing"] = {
            k: {"count": n, "tool": TOOLS[k]} for k, n in missing(state, focus).items()
        }
    if state.get("search_attempts"):
        result["attempts"] = state["search_attempts"]
    if state.get("search_errors"):
        result["failed"] = state["search_errors"]
    return result


def pending_tools(run, task):
    """Suggest only the schemas needed to resolve a real gap, never a query or side effect."""
    if not enabled(run, task):
        return []
    focus = focus_for(run, task)
    gaps = missing(task.state, focus)
    if "search_targets" not in task.state and focus:
        gaps = {focus: 1}
    return [TOOLS[kind] for kind in gaps]


def public_progress(run, tasks):
    """One compact line for the latest active request. Do not expose queries or prompts."""
    for task in reversed(tasks):
        if task.parent_id or (task.key != "coordinator" and not task.state.get("appended")):
            continue
        targets = task.state.get("search_targets")
        if not targets:
            return None
        found = counts(task.state, focus_for(run, task))
        return {
            k: {"target": n, "found": 0 if task.state.get("search_no_match") else found[k]}
            for k, n in targets.items()
        }


def starts_work(action, compiled_plans):
    if isinstance(action, (schemas.PlanAction, schemas.OutlineAction, schemas.WaitAction)):
        return True
    if not isinstance(action, schemas.ToolAction):
        return False
    if action.tool in compiled_plans or action.tool == "media.plan":
        return True
    policy = capabilities.policy_for(action.tool)
    return policy is not None and policy.effect != "read"


def correction(gaps, *, citations=False):
    return msg(
        "web.citationsMissing" if citations else "web.targetsMissing",
        missing=", ".join(f"{TOOLS[k]} × {n}" for k, n in gaps.items()),
    )


def feedback(state, focus, problem):
    if problem in {"web.targetsMissing", "web.citationsMissing"}:
        citations = problem == "web.citationsMissing"
        return correction(missing(state, focus, cited=citations), citations=citations)
    return msg(problem)


def stop_action(state, focus, action, *, run=None):
    """Replace, never append to, the draft. A retrieval hit need not be a relevant match."""
    wanted = state.get("search_targets")
    if run and (wanted or action.search) and run.context.get("search_contract_version") == 1:
        if not settings.web_research_enabled:
            return _notice(state, str(msg("web.noService")))
        if not run.context.get("allow_web") or run.context.get("private_drive"):
            return _notice(state, str(msg("web.noAccess")))
    if not wanted:
        return
    gaps = missing(state, focus)
    if not gaps:
        if action.basis != "insufficient":
            return
        if state.get("research") and not depends_on_search(state):
            # A mixed request can have sufficient public references and
            # insufficient project text. Let the reader check that separately.
            from app.modules.harness import web_tools

            if not web_tools.check_answer(state, action.message, focus):
                return
        state["search_no_match"] = True
        return _notice(state, str(msg("web.unconfirmed")))
    exhausted = state.get("web_calls", 0) >= MAX_CALLS
    if not exhausted and (
        action.basis != "insufficient"
        or not all(state.get("search_attempts", {}).get(k) for k in gaps)
    ):
        return
    have = counts(state, focus)
    totals = " · ".join(
        str(msg(f"web.found.{k}", found=min(have[k], n), needed=n))
        for k, n in state["search_targets"].items()
    )
    attempts = state.get("search_attempts", {})
    failed = state.get("search_errors", {})
    unavailable = any(failed.get(k) and failed[k] == attempts.get(k) for k in gaps)
    return _notice(
        state, str(msg("web.unavailable" if unavailable else "web.incomplete", totals=totals))
    )


def depends_on_search(state):
    dependent = {*turn_intent.MEDIA, "project", "quote"}
    return state.get("turn_intent") in dependent or bool(turn_intent.required(state, dependent))


def _notice(state, text):
    # No dependent operation, approval, memory, or reusable draft may be released.
    if depends_on_search(state):
        return schemas.QuestionAction(
            kind="question", message=str(msg("web.beforeWork", summary=text))
        )
    return schemas.FinishAction(kind="finish", message=text, basis="insufficient")


def retain(entries, state, *, previews=()):
    """Keep distinct requested types across later searches without growing the checkpoint."""
    if len(entries) <= MAX_SOURCES:
        return entries
    keep = set()
    left = dict(state.get("search_targets", {}))
    ranked = sorted(
        range(len(entries)),
        key=lambda i: (
            bool(entries[i].get("cited")),
            entries[i].get("id") in previews,
            bool(entries[i].get("read") or entries[i].get("viewed")),
            i,
        ),
        reverse=True,
    )
    seen = set()
    for i in ranked:
        key = identity(entries[i])
        if key and left.get(key[0]) and key not in seen:
            left[key[0]] -= 1
            keep.add(i)
            seen.add(key)
    for i in ranked:
        if len(keep) >= MAX_SOURCES:
            break
        keep.add(i)
    return [entries[i] for i in sorted(keep)]
