"""Turn the last complete video delivery into a reviewable cut, without a new batch."""

import re
import uuid

from sqlalchemy import func, select

from app.core.errors import Conflict
from app.core.localization import msg
from app.models.conversation import ConversationMessage
from app.models.harness import ProductionRun, ProductionTask
from app.modules.harness import assembly, history_tools


def _refers_to_set(goal):
    """Offer a shortcut, never infer a mutation or a permission from text."""
    from app.modules.harness.media_quote import instruction

    text = instruction(re.sub(r"```[\s\S]*?(?:```|$)|`[^`\n]*`", " ", goal))
    if re.search(
        r"从头开始|无关|(?:不用|不要|忽略|别用|排除).{0,8}(?:上次|上一|刚才|视频|素材)|"
        r"倒序|倒放|逆序|对调|换序|裁掉|截取|只用|只保留|只剪|"
        r"\b(?:unrelated|from scratch|ignore|forget|reverse|swap|trim|only use)\b",
        text, re.I,
    ):
        return False
    return bool(
        re.search(
            r"刚才|刚生成|刚做|上一轮|上次|上面|这(?:几|些|两|组|一批|\d+)|前面|"
            r"\b(?:previous|just made|last|these|those|just generated|both)\b", text, re.I,
        ) and re.search(
            r"剪|时间线|拼接|合并|合成|串起来|连起来|接起来|"
            r"\b(?:timeline|join|combine|assemble|edit|stitch|cut|merge)\b", text, re.I,
        )
    )


def selection(run, context):
    history = run.context.get("history")
    if (
        not history or context.scope or context.input_context.get("project_files")
        or run.context.get("current_attachments") or not _refers_to_set(run.goal)
    ):
        return None
    previous = history[-1]
    rows = previous.get("media_outputs") or []
    if (
        previous.get("role") != "assistant" or previous.get("status") != "completed"
        or previous.get("partial") or not previous.get("id") or not previous.get("ordinal")
        or not 2 <= len(rows) <= 12
        or any(
            row.get("type") != "video" or not row.get("job_id") or not row.get("id")
            or not row.get("blob_hash") for row in rows
        )
        or len({row["job_id"] for row in rows}) != len(rows)
        or len({row["id"] for row in rows}) != len(rows)
    ):
        return None
    return previous


def _identity(row):
    return tuple(row.get(k) for k in ("id", "type", "job_id", "blob_hash"))


def resolve(db, ctx, context, run):
    """The history snapshot offers locators only. Re-read owner, turn and decoded receipts."""
    previous = selection(run, context)
    if not previous:
        raise Conflict(msg("harness.assemblyEvidence"))
    boundary = history_tools.history_boundary(db, ctx, context)
    if previous["ordinal"] != boundary.end - 1 or boundary.conversation_id != run.conversation_id:
        raise Conflict(msg("harness.assemblyEvidence"))
    outputs = previous["media_outputs"]
    message = ConversationMessage
    actual = db.execute(
        select(ProductionRun.id, message.context["outputs"].label("outputs"))
        .join(message, message.execution_id == ProductionRun.id)
        .where(
            message.id == uuid.UUID(previous["id"]),
            message.conversation_id == boundary.conversation_id,
            message.ordinal == boundary.end - 1,
            message.role == "assistant", message.status == "completed",
            message.execution_kind == "production",
            message.context["production"]["is_current"].as_boolean().is_(True),
            func.jsonb_array_length(message.context["outputs"]) == len(outputs),
            ProductionRun.status == "succeeded",
            ProductionRun.conversation_id == boundary.conversation_id,
            ProductionRun.created_by == ctx.user.id, ProductionRun.project_id == ctx.project.id,
            ProductionRun.work_id == run.work_id,
        )
    ).one_or_none()
    if not actual or list(map(_identity, actual.outputs)) != list(map(_identity, outputs)):
        raise Conflict(msg("harness.assemblyEvidence"))
    task = ProductionTask
    receipts = db.scalars(
        select(task.result)
        .where(
            task.run_id == actual.id, task.parent_id.is_not(None), task.status == "succeeded",
            task.kind == "tool", task.specification["tool"].astext == "media.generate",
            task.result["data"]["job_id"].astext.in_([row["job_id"] for row in outputs]),
        )
        .limit(len(outputs) + 1)
    )
    checked = {}
    for receipt in receipts:
        job_id = receipt["data"]["job_id"]
        clip = assembly.validated_clip(receipt)
        if not clip or job_id in checked:
            raise Conflict(msg("harness.assemblyEvidence"))
        checked[job_id] = clip
    items = []
    for output in outputs:
        clip = checked.get(output["job_id"])
        if (
            not clip or clip["id"] != output["id"]
            or clip["expected_blob_hash"] != output["blob_hash"]
        ):
            raise Conflict(msg("harness.assemblyEvidence"))
        items.append(clip)
    return items
