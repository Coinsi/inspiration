"""Interpret the current chat turn without granting permission to spend or publish."""

import re

from sqlalchemy import select

from app.models.harness import ProductionAttempt
from app.modules.harness import schemas

MEDIA = {"image", "video", "audio"}
READS = {
    "capabilities.discover", "project.search_text", "project.read_context",
    "project.browse", "project.overview", "project.read", "production.read_history",
    "media.models", "media.inspect", "media.search", "media.estimate", "media.quote",
}

INSTRUCTIONS = """
仅当输入中有顶层 turn_intent 时适用以下规则。auto 表示尚未判断，否则沿用已选的本轮交付类型。
先理解用户这一次要拿到什么，区分远期目标和眼前交付。以最新要求、否定、条件、上下文为准。
遇到多目标、条件或前后依赖，把本轮多个成果按顺序放在首个 JSON 动作的顶层 goals 数组。不要增加一次分类调用。
每项 outcome 写具体结果；proof 是可验收的凭据类型 text（任意文字）、source（要求联网核查）、project（已保存）、
quote（明确要报价）、image、video 或 audio（实际文件），多份文件用 count；等用户决定或将来再做的用 deferred:true。
如“查公开资料、给我两张海报，先别做视频”，goals=[{"outcome":"查公开来源","proof":"source"},
{"outcome":"海报","proof":"image","count":2},{"outcome":"后续视频","proof":"video","deferred":true}]。
只执行当前目标，中间素材不计作交付。能独立出图、视频等时合并到同一 media.plan，按依赖顺序推进其余目标。
组内每个当前目标都要有结果，最终消息逐一回应，资料和模型不能替用户追加授权。有 goals 时可省略 intent。
只有 allow_web 为 true 才能联网。需要外部核查但未开放联网时，请用户开启联网或提供资料，严禁编造出处。
需要联网核查和制作时先取得网络资料。没有可靠来源时，停止依赖它的制作并请用户补充信息。
同时要求报价和实际生成时须先通过 media.quote 或 media.estimate 取得报价，再按创作目标和授权处理。
简单单项任务在 JSON 动作的 kind 之后附上顶层 intent（不要放在 arguments 中），不需要额外解释或额外调用。
answer 是讨论、分析、回答原文问题。draft 是交付文字，如提示词、脚本、创意或方案。
project 是实际修改、保存项目内容等操作，保留原有审阅步骤。提出澄清问题时可以省略 intent。
若用户想提炼为可复用技能、提示词或片段，在 finish 中附
library_draft={"kind":"skill","title":"短标题","description":"适用范围"}，kind 也可为 prompt 或 fragment。
message 只放可复用正文。去除私密信息与项目专属设定，保留可替换的输入、步骤和验收标准。
这是供用户审阅的个人草稿，不要调用项目写入工具，不得声称已保存、启用或发布。
“想做立绘，先给我提示词看看”“确认后再出图”交付 draft。可先查原文，区分原著依据和创作补充，
最终直接给可复制的文本，如 {"kind":"finish","intent":"draft","message":"…"}。不提交媒体计划。
仅问费用是 quote，只查价。仅当现在就要制作文件（如“就用第二版，画出来”），
用 image、video 或 audio，按需先查资料，再加载 media.models 和 media.plan，等待用户确认费用。
小说也可以作为创作参考，生成用的资料可先查证。交付目标确实不明时使用 question 澄清。
intent 不授予执行权限。未经工具验证不得称已生成、已交付，不能用一段文字代替用户要的实际文件。
"""


def _root(run, task):
    return (
        run.conversation_id and (task.key == "coordinator" or task.state.get("appended"))
        and task.kind == "agent" and not run.context.get("side_for")
        and not task.parent_id and not run.context.get("direct_request")
        and not run.context.get("request", {}).get("plan")
        and not task.specification.get("quality_requirements")
    )


def active(run, task):
    return bool(run.context.get("turn_intent_version") == 1 and _root(run, task))


def deciding(run, task):
    return (
        active(run, task) and not run.context.get("quote_only")
        and task.specification.get("expected_output") == "reply"
        and not any(task.state.get(key) for key in (
            "outline", "pending_plan", "approved_media_plans", "children", "child_results",
            "review_decision", "saved_resources", "repair_finish",
        ))
    )


def _requirements(medium):
    from app.modules.harness.technical_validation import Expectations

    result = Expectations(media_type=medium).model_dump(exclude_none=True)
    if medium in {"audio", "video"}:
        result[f"has_{medium}"] = True
    return result


def required(state, proofs):
    return [g for g in state.get("goals", []) if not g.get("deferred") and g["proof"] in proofs]


def missing_proof(state, verified):
    from collections import Counter

    needed, available = Counter(), Counter(v.get("kind") for v in verified)
    for item in required(state, MEDIA):
        needed[item["proof"]] += item["count"]
    if needed - available:
        return "harness.mediaProofRequired"
    if required(state, {"quote"}) and not state.get("media_quote"):
        return "harness.quoteOnly"
    if required(state, {"project"}) and not state.get("saved_resources"):
        return "harness.projectProof"
    if required(state, {"source"}) and not state.get("web_sources"):
        return "harness.sourceProof"


def bind_plan(run, task, state, plan):
    """A checked proposal fixes the contract. Neither later prose nor a new hint can lower it."""
    if not active(run, task) or task.specification.get("expected_output") != "reply":
        return
    outline = state.get("outline", {}).get("tools", [])
    if outline and outline[-1] == "project.create_timeline":
        return  # the approved edit is a project document, not a rendered file
    media = {
        step.arguments.get("request_type") for step in plan.tasks
        if step.tool == "media.generate"
    } & MEDIA
    if not media:
        return
    if outline and outline[-1] == "media.export_timeline":
        media = {"video"}
    goals = {g["proof"] for g in required(state, MEDIA)}
    if state.get("goals") and (not goals or (not outline and not media <= goals)):
        return "harness.intentMismatch"
    if required(state, {"source"}) and not state.get("web_sources"):
        return "harness.sourceProof"
    if required(state, {"quote"}) and not state.get("media_quote"):
        return "harness.quoteBeforePlan"
    requested = state.get("turn_intent")
    if requested in {"answer", "draft", "quote"} or requested in MEDIA - media:
        return "harness.intentMismatch"
    medium = (next(iter(goals)) if len(goals) == 1 else None) if goals else (
        requested if requested in MEDIA else next(iter(media)) if len(media) == 1 else None
    )
    task.specification = {
        **task.specification, "expected_output": "artifact",
        "output_requirements": _requirements(medium),
    }
    if medium:
        state["turn_intent"] = medium


# A compatibility check for unsupported completion claims from older agents.
# Never run this against the user's instructions or use it to select a tool.
_CLAIM = re.compile(
    r"^(?:我?(?:已经|已)(?:为你|帮你)?|我(?:为你|帮你)?(?:成功)?|成功)(?:生成|渲染|导出|交付)"
    r"(?:好|完成|了|出)*(?:这|一|两|[0-9])?[张段个份部]?[^。！？\n]{0,10}(?:图片|视频|立绘|音频|成片|海报)"
    r"(?![的或与\s]*(?:提示词|脚本|描述|教程|方案|方法|参数))"
    r"|^(?:图片|视频|立绘|音频|成片|海报)(?:已经|已)(?:为你)?(?:生成|渲染|导出|交付)"
    r"|^(?:the |your |i(?:'ve| have)? )?(?:final )?(?:mp4|image|video|audio|file)\b"
    r"[^.\n]{0,32}\b(?:was|has been|is) (?:rendered|delivered|generated|exported)\b"
    r"|^i(?:'ve| have)? (?:generated|rendered|exported|delivered) (?:the |your |an? )?"
    r"(?:final )?(?:image|video|mp4|audio)\b(?! prompt)", re.I,
)


def observe(run, task, state, action):
    if not deciding(run, task):
        return
    previous = state.get("turn_intent")
    if isinstance(action, schemas.QuestionAction):
        return
    if getattr(action, "goals", None):
        proposed = [g.model_dump() for g in action.goals]
        if state.get("goals") and state["goals"] != proposed:
            return "harness.intentMismatch"
        current = {g["proof"] for g in proposed if not g["deferred"]}
        if (not current or (previous in MEDIA and previous not in current)
                or (previous in {"answer", "draft", "quote"} and current & MEDIA)):
            return "harness.intentMismatch"
        state["goals"] = proposed
    intent = getattr(action, "intent", None) or previous
    if state.get("goals"):
        media = {g["proof"] for g in required(state, MEDIA)}
        if intent in MEDIA - media:
            return "harness.intentMismatch"
        if not previous:
            intent = (next(iter(media)) if len(media) == 1 else
                      "project" if media or required(state, {"project"}) else
                      "quote" if required(state, {"quote"}) else "answer")
        else:
            intent = previous
        if isinstance(action, schemas.FinishAction) and media:
            return "harness.mediaProofRequired"
    if not intent and isinstance(action, schemas.ToolAction) and action.tool == "media.quote":
        intent = "quote"
    if previous and intent != previous:
        return "harness.intentMismatch"
    if isinstance(action, schemas.FinishAction):
        if intent in MEDIA or _CLAIM.search(action.message.lstrip(" \n*#")):
            return "harness.mediaProofRequired"
    if intent in {"answer", "draft", "quote"} and (
        isinstance(action, schemas.ToolAction) and action.tool in {
            "media.plan", "media.generate", "media.export_timeline",
        }
        or isinstance(action, schemas.OutlineAction) and "media.plan" in action.tools
    ):
        return "harness.intentMismatch"
    if intent:
        state["turn_intent"] = intent
    if intent == "quote":
        from app.modules.harness.media_quote import READ_TOOLS

        allowed = task.specification.get("allowed_tools")
        task.specification = {
            **task.specification,
            "allowed_tools": [t for t in READ_TOOLS if allowed is None or t in allowed],
        }
        run.context = {**run.context, "quote_only": True}


def reopen_legacy_turn(db, run, task):
    """Only a manual retry of a pre-upgrade read-only chat can shed a guessed contract."""
    if (
        not _root(run, task) or run.context.get("turn_intent_version")
        or run.context.get("quote_only") or run.context.get("plan_grants")
        or task.state.get("agent_checkpoint", {}).get("links")
        or run.plan or task.result or task.status != "failed"
        or task.error.get("message_key")
        != "harness.thereAreNoResultsFromActualProductTestingSubmitting"
        or task.specification.get("expected_output") != "artifact"
        or any(task.state.get(key) for key in (
            "pending_action", "pending_plan", "plan_grant", "generation_grant", "children",
            "outline", "child_results", "saved_resources", "review_decision", "pending_delivery",
            "approved_media_plans", "pending_media_plan", "pending_retry",
        ))
    ):
        return
    req = task.specification.get("output_requirements", {})
    if req.get("media_type") not in MEDIA or req != _requirements(req["media_type"]):
        return
    # Inspect all receipts, not just the bounded tail of the checkpoint.
    for operation, result in db.execute(select(
        ProductionAttempt.operation["tool"].astext, ProductionAttempt.result["tool"].astext,
    ).where(ProductionAttempt.task_id == task.id)):
        if any(name and name not in READS for name in (operation, result)):
            return
    run.context = {**run.context, "turn_intent_version": 1}
    task.specification = {
        **task.specification, "expected_output": "reply",
        "output_requirements": _requirements(None),
    }
    task.state = {
        key: value for key, value in task.state.items()
        if key not in {"decision_feedback", "repair_finish", "pending_model_context"}
    }
