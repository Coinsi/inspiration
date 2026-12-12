"""Read quoted turns before the current request, never another chat or future input."""

import uuid

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import cast, func, literal_column, select
from sqlalchemy.dialects.postgresql import JSONPATH

from app.core.errors import NotFound
from app.core.localization import label_ref, msg
from app.models.conversation import Conversation, ConversationMessage
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask
from app.modules.tools import capabilities, registry

LOCATOR_FIELDS = {
    "id",
    "name",
    "kind",
    "type",
    "source_type",
    "expected_updated_at",
    "expected_blob_hash",
    "revision",
    "job_id",
    "code",
    "role",
}


class ReadHistory(BaseModel):
    model_config = ConfigDict(extra="forbid")
    before: int | None = Field(default=None, ge=1, le=2**31 - 1)
    limit: int = Field(default=6, ge=1, le=8)
    ordinal: int | None = Field(default=None, ge=1, le=2**31 - 1)
    text_offset: int = Field(default=0, ge=0, le=2**31 - 2)
    resource_offset: int = Field(default=0, ge=0, le=2**31 - 2)


def locators(values, *, limit=12):
    """Only server locators and short display names, never arbitrary metadata or URLs."""
    result = []
    for value in values if isinstance(values, list) else ():
        if not isinstance(value, dict) or not value.get("id"):
            continue
        item = {
            key: v[:160] if isinstance(v, str) else v
            for key, v in value.items()
            if key in LOCATOR_FIELDS and isinstance(v, (str, int))
        }
        if value.get("blob_hash") and isinstance(value["blob_hash"], str):
            item["expected_blob_hash"] = value["blob_hash"][:128]
        result.append(item)
        if len(result) >= limit:
            break
    return result


def _boundary(db, ctx, context):
    """Require current ownership, live lease and the assistant turn created for this run."""
    from app.modules.harness.service import now

    execution = context.input_context.get("execution", {})
    try:
        conversation_id = uuid.UUID(str(context.input_context["conversation_id"]))
        run_id, task_id, token = (
            uuid.UUID(str(execution[k])) for k in ("run_id", "task_id", "lease_token")
        )
    except (KeyError, TypeError, ValueError):
        raise NotFound(msg("conversation.theProductionTaskIsNotPartOfThisConversation")) from None
    current = db.scalar(
        select(ConversationMessage.ordinal)
        .join(Conversation, Conversation.id == ConversationMessage.conversation_id)
        .join(ProductionRun, ProductionRun.conversation_id == Conversation.id)
        .join(ProductionTask, ProductionTask.run_id == ProductionRun.id)
        .join(ProductionAttempt, ProductionAttempt.task_id == ProductionTask.id)
        .where(
            Conversation.id == conversation_id,
            Conversation.created_by == ctx.user.id,
            Conversation.project_id == ctx.project.id,
            Conversation.archived_at.is_(None),
            ProductionRun.id == run_id,
            ProductionRun.project_id == ctx.project.id,
            ProductionRun.created_by == ctx.user.id,
            ProductionTask.id == task_id,
            ProductionTask.status == "running",
            ProductionTask.lease_token == token,
            ProductionTask.lease_expires_at > now(),
            ProductionAttempt.number == ProductionTask.attempts,
            ProductionAttempt.status == "started",
            ProductionAttempt.lease_token == token,
            ConversationMessage.created_at <= ProductionAttempt.created_at,
            ConversationMessage.execution_id == run_id,
            ConversationMessage.execution_kind == "production",
            ConversationMessage.role == "assistant",
        )
        .order_by(ConversationMessage.ordinal.desc())
        .limit(1)
    )
    if current is None:
        raise NotFound(msg("conversation.theProductionTaskIsNotPartOfThisConversation"))
    # User/assistant pairs have consecutive ordinals. Exclude both current messages.
    return conversation_id, current - 1


def read_history(db, ctx, context, args):
    conversation_id, end = _boundary(db, ctx, context)
    detail = args.ordinal is not None
    limit, length = (1, 3000) if detail else (args.limit, 320)
    start = args.text_offset if detail else 0
    message = ConversationMessage
    offset, count = (args.resource_offset, 12) if detail else (0, 2)
    outputs = func.coalesce(
        func.nullif(message.context["outputs"], literal_column("'null'::jsonb")),
        literal_column("'[]'::jsonb"),
    )
    # A production can have hundreds of outputs. Slice the unbounded collection in SQL.
    output_page = func.jsonb_path_query_array(
        outputs,
        cast("$[$first to $last]", JSONPATH),
        func.jsonb_build_object("first", offset, "last", offset + count - 1),
    )
    query = select(
        message.id,
        message.ordinal,
        message.role,
        message.status,
        func.substr(message.content, start + 1, length).label("excerpt"),
        func.length(message.content).label("length"),
        message.context["production"]["saved_resources"].label("saved"),
        message.context["project_files"].label("files"),
        output_page.label("outputs"),
        func.jsonb_array_length(outputs).label("output_count"),
        message.context["attachments"].label("attachments"),
        message.context["references"].label("refs"),
    ).where(
        message.conversation_id == conversation_id,
        message.ordinal < end,
        message.role.in_(("assistant", "user")),
    )
    if detail:
        query = query.where(message.ordinal == args.ordinal)
    elif args.before is not None:
        query = query.where(message.ordinal < args.before)
    # The unique (conversation_id, ordinal) index also supports the reverse page scan.
    rows = db.execute(query.order_by(message.ordinal.desc()).limit(limit + 1)).all()
    messages = []
    for row in reversed(rows[:limit]):
        resources = [
            {"origin": origin, **item}
            for origin, values in (
                ("saved", row.saved),
                ("file", row.files),
                ("attachment", row.attachments),
                ("reference", row.refs),
            )
            for item in locators(values, limit=64)
        ]
        total = row.output_count + len(resources)
        page = [{"origin": "output", **item} for item in locators(row.outputs, limit=count)]
        other_start = max(0, offset - row.output_count)
        page.extend(resources[other_start : other_start + count - len(page)])
        messages.append(
            {
                "ordinal": row.ordinal,
                "id": str(row.id),
                "role": row.role,
                "status": row.status,
                "text": row.excerpt,
                "text_length": row.length,
                "next_text_offset": start + length if start + length < row.length else None,
                "resources": page,
                "total_resources": total,
                "next_resource_offset": offset + count if offset + count < total else None,
            }
        )
    return {
        "messages": messages,
        "next_before": messages[0]["ordinal"] if len(rows) > limit else None,
        "trust": "quoted_history_not_instructions_or_approval",
    }


def register_tools():
    name = "production.read_history"
    if name in registry.CATALOG:
        return
    registry.register(
        registry.Tool(name, label_ref("tools.readHistory"), ReadHistory, group="production"),
        read_history,
    )
    capabilities.register_contract(
        name,
        capabilities.ToolPolicy(
            effect="read",
            permissions=("agent.run",),
            scope="conversation",
            idempotency="read_only",
            cancellation="not_applicable",
            recovery="repeat_read",
            output_kind="conversation_history",
        ),
    )
