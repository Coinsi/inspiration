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
在本次 JSON 动作的 kind 之后附上顶层 intent（不要放在 arguments 中），不需要额外解释或额外调用。
answer 是讨论、分析、回答原文问题。draft 是交付文字，如提示词、脚本、创意或方案。
project 是实际修改、保存项目内容等操作，保留原有审阅步骤。提出澄清问题时可以省略 intent。
“想做立绘，先给我提示词看看”“确认后再出图”交付 draft。可先查原文，区分原著依据和创作补充，
最终直接给可复制的文本，如 {"kind":"finish","intent":"draft","message":"…"}。不提交媒体计划。
仅问费用是 quote，只查价。仅当现在就要制作文件（如“就用第二版，画出来”），
用 image、video 或 audio，按需先查资料，再加载 media.models 和 media.plan，等待用户确认费用。
小说也可以作为创作参考，生成用的资料可先查证。交付目标确实不明时使用 question 澄清。
intent 不授予执行权限。未经工具验证不得称已生成、已交付，不能用一段文字代替用户要的实际文件。
"""


def _root(run, task):
    return (
        run.conversation_id and task.key == "coordinator" and task.kind == "agent"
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
    requested = state.get("turn_intent")
    if requested in {"answer", "draft", "quote"} or requested in MEDIA - media:
        return "harness.intentMismatch"
    medium = requested if requested in MEDIA else next(iter(media)) if len(media) == 1 else None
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
    intent = getattr(action, "intent", None) or previous
    if not intent and isinstance(action, schemas.ToolAction) and action.tool == "media.quote":
        intent = "quote"
    if isinstance(action, schemas.QuestionAction):
        return  # let the user resolve the ambiguity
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
