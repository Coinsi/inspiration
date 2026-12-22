"""Ownership, ordering and history are business rules, independent of execution."""

import json
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace

from sqlalchemy import and_, case, func, literal_column, select, true
from sqlalchemy.orm import aliased, undefer

from app.core import audit
from app.core.config import settings
from app.core.errors import Conflict, NotFound
from app.core.localization import msg
from app.models.conversation import Conversation, ConversationMessage
from app.models.identity import Project
from app.modules.conversation import execution, inputs, recall
from app.modules.conversation.media_progress import localized_progress
from app.modules.conversation.reply_copy import localize_reply
from app.modules.harness.error_copy import localized_error

PAGE_SIZE = 100
ACTIVE = {"queued", "running", "needs_review", "paused"}


def get(db, ctx, conversation_id, lock=False):
    q = select(Conversation).where(
        Conversation.id == conversation_id,
        Conversation.project_id == ctx.project.id,
        Conversation.created_by == ctx.user.id,
    )
    if lock:
        q = (
            q.options(undefer(Conversation.rollup)).with_for_update()
            .execution_options(populate_existing=True)
        )
    conversation = db.scalar(q)
    if not conversation:
        raise NotFound(msg('conversation.theConversationDoesNotExistOrDoesNotBelongTo'))
    return conversation


def summary(c):
    return {
        "id": c.id,
        "title": c.title,
        "work_id": c.work_id,
        "archived": c.archived_at is not None,
        "created_at": c.created_at,
        "updated_at": c.updated_at,
    }


def message_out(m):
    context = dict(m.context or {})
    for key in ("exclude_recall", "dialogue_decision", "private_turn", "inherited_options"):
        context.pop(key, None)
    system_spans = context.pop("system_copy", None)
    system_error = context.pop("system_error", None)
    if context.get("media_progress"):
        context["media_progress"] = localized_progress(context["media_progress"])
    # Older assistant receipts stored the generated status as Chinese prose.
    # Recognize the complete legacy templates only when the receipt contains media evidence.
    if (
        m.role == "assistant"
        and "system_media_reply" not in context
        and (context.get("media_progress") or context.get("outputs"))
    ):
        text = m.content or ""
        kinds = ("图片", "视频", "音频", "素材")
        queued = {f"收到，我来按这些要求生成{k}。" for k in kinds}
        complete = {
            f"{prefix}已生成{k}{ending}"
            for k in kinds
            for prefix in ("", "模拟测试：")
            for ending in (
                "，可以预览、继续讨论或作为下一次创作的参考。",
                "候选，可以预览或继续修改。",
            )
        }
        context["system_media_reply"] = text in queued or text in complete
        context["simulated"] = text in complete and text.startswith("模拟测试：")
    kind = "generation" if m.execution_kind == "generation" else "agent"
    return {
        "id": m.id,
        "ordinal": m.ordinal,
        "role": m.role,
        "content": localize_reply(m.content, system_spans) if m.role == "assistant" else m.content,
        "status": m.status,
        "context": context,
        "progress": m.progress,
        "error": localized_error({**system_error, "message": m.error})["message"]
        if system_error and m.role == "assistant"
        else m.error,
        "created_at": m.created_at,
        "updated_at": m.updated_at,
        "task_id": m.execution_id,
        "execution_kind": m.execution_kind,
        "task_path": (
            f"workbench?conversation={m.conversation_id}&message={m.id}&ordinal={m.ordinal}"
            if m.execution_kind == "production"
            else f"tasks?kind={kind}&task={m.execution_id}"
            if m.execution_id
            else None
        ),
    }


def create(db, ctx, data):
    db.scalar(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
    prior = db.get(Conversation, data.id)
    if prior:
        return summary(get(db, ctx, data.id))
    if data.work_id:
        from app.modules.conversation.works import get as get_work

        get_work(db, ctx.project.id, data.work_id)
    c = Conversation(
        id=data.id,
        project_id=ctx.project.id,
        created_by=ctx.user.id,
        title=data.title,
        work_id=data.work_id,
    )
    db.add(c)
    db.flush()
    return summary(c)


def update(db, ctx, conversation_id, data):
    c = get(db, ctx, conversation_id, True)
    if "work_id" in data.model_fields_set and data.work_id != c.work_id:
        if _has_active(db, c, include_production=True):
            raise Conflict(msg('conversation.pleaseEndTheCurrentTaskFirstThenChangeThe'))
        if data.work_id:
            from app.modules.conversation.works import get as get_work

            get_work(db, ctx.project.id, data.work_id)
        c.work_id = data.work_id
    if data.title is not None:
        c.title = data.title
    if data.archived is not None:
        c.archived_at = datetime.now(UTC) if data.archived else None
    c.updated_at = datetime.now(UTC)
    db.flush()
    return summary(c)


_TAB_STATUS = {1: "paused", 2: "busy", 3: "needs_review"}


def _tab_activity(c):
    """Aggregate only an authorized page or a bounded set of owned tabs."""
    from app.models.generation import GenerationJob as Job
    from app.models.harness import ProductionRun as Run
    from app.modules.conversation import media, production

    m = ConversationMessage
    priority = {"paused": 1, "queued": 2, "running": 2, "needs_review": 3}

    def rank(states, column):
        values = {key: priority[value] for key, value in states.items() if value in priority}
        return case(values, value=column, else_=0)

    # A final receipt can already have committed while the saved assistant
    # message is still marked running. Match the ownership checks in refresh.
    state = case(
        (m.execution_kind == production.KIND, rank(production.STATES, Run.status)),
        (m.execution_kind == "generation", rank(media.STATES, Job.status)),
        else_=case(priority, value=m.status, else_=0),
    )
    return (
        select(c.id, func.max(state).label("activity"))
        .select_from(c)
        .join(m, m.conversation_id == c.id)
        .outerjoin(Run, and_(
            m.execution_kind == production.KIND, Run.id == m.execution_id,
            Run.conversation_id == c.id, Run.project_id == c.project_id,
            Run.created_by == c.created_by,
        ))
        .outerjoin(Job, and_(
            m.execution_kind == "generation", Job.id == m.execution_id,
            Job.project_id == c.project_id, Job.created_by == c.created_by,
        ))
        .where(
            m.role == literal_column("'assistant'"), m.status.in_(ACTIVE),
        )
        .group_by(c.id)
    )


def tab_activity(db, ctx, ids):
    """Report active tabs in one owner-scoped query. Never read the transcript."""
    c = Conversation
    rows = db.execute(
        _tab_activity(c).where(
            c.id.in_(ids), c.project_id == ctx.project.id, c.created_by == ctx.user.id,
        ).order_by(c.id)
    )
    return [{"id": cid, "status": _TAB_STATUS[value]} for cid, value in rows if value]


def conversation_page(db, ctx, *, archived, offset, q):
    c = Conversation
    query = select(c).where(
        c.project_id == ctx.project.id,
        c.created_by == ctx.user.id,
        c.archived_at.is_not(None) if archived else c.archived_at.is_(None),
    )
    match = recall.matching_chat(q) if q.strip() else None
    if match is not None:
        query = query.where(
            match | c.title.icontains(q.strip().replace("\x00", ""), autoescape=True)
        )
    # Window first. Only displayed chats need an excerpt, hit count and active status.
    window = query.order_by(c.updated_at.desc(), c.id).offset(offset).limit(30).cte()
    page = aliased(c, window)
    activity = _tab_activity(page).subquery()
    details = select(page, activity.c.activity).outerjoin(activity, activity.c.id == page.id)
    if match is not None:
        matches = recall.list_matches(q, page)
        details = details.outerjoin(matches, true()).add_columns(
            matches.c.match_id, matches.c.match_ordinal, matches.c.excerpt, matches.c.matches
        )
    rows = db.execute(details.order_by(page.updated_at.desc(), page.id))
    return [
        {
            **summary(chat),
            **({"activity": _TAB_STATUS[value]} if value else {}),
            **({"match": {
                "id": hit[0], "ordinal": hit[1], "excerpt": hit[2], "count": hit[3],
            }} if hit and hit[0] else {}),
        }
        for chat, value, *hit in rows
    ]


def _has_active(db, c, *, include_production):
    """Check the authoritative state even if a terminal reply has not been published."""
    from app.models.generation import GenerationJob
    from app.models.harness import ProductionRun

    msg = ConversationMessage
    query = select(msg.id).where(
        msg.conversation_id == c.id,
        msg.role == "assistant",
        msg.status.in_(ACTIVE),
        ~select(GenerationJob.id)
        .where(
            msg.execution_kind == "generation",
            GenerationJob.id == msg.execution_id,
            GenerationJob.created_by == c.created_by,
            GenerationJob.project_id == c.project_id,
            GenerationJob.status.in_(["succeeded", "failed", "canceled"]),
        )
        .exists(),
    )
    if include_production:
        query = query.where(
            ~select(ProductionRun.id)
            .where(
                msg.execution_kind == "production",
                ProductionRun.id == msg.execution_id,
                ProductionRun.conversation_id == c.id,
                ProductionRun.created_by == c.created_by,
                ProductionRun.project_id == c.project_id,
                ProductionRun.status.in_(["succeeded", "failed", "canceled"]),
            )
            .exists()
        )
    else:
        query = query.where(msg.execution_kind != "production")
    return db.scalar(query.limit(1)) is not None


def _project_rows(db, c, rows, *, watches=None):
    from app.modules.conversation import media, production

    # Reading history must not flush stale progress over a worker's newer reply.
    # Use independent values even if the session also owns a writable message.
    messages = [SimpleNamespace(**row) for row in rows]
    media.refresh(db, c, messages)
    production.refresh(db, c, messages, watches=watches)
    return messages


def _page(db, c, before=None, *, watches=None):
    q = select(ConversationMessage.__table__).where(ConversationMessage.conversation_id == c.id)
    if before is not None:
        q = q.where(ConversationMessage.ordinal < before)
    window = q.order_by(ConversationMessage.ordinal.desc()).limit(PAGE_SIZE + 1)
    rows = db.execute(window).mappings().all()
    return _project_rows(db, c, reversed(rows[:PAGE_SIZE]), watches=watches), len(rows) > PAGE_SIZE


def detail(db, ctx, conversation_id, before=None):
    return conversation_detail(db, get(db, ctx, conversation_id), before)


def _followup_source(db, c, messages, more, *, watches=None):
    """Find the producer of the last side reply. Never guess from recency."""
    if not messages or messages[-1].role != "assistant":
        return None
    props = messages[-1].context or {}
    parent = props.get("progress_for") or (props.get("production") or {}).get("side_for")
    if not parent:
        return None
    for item in reversed(messages):
        if (item.role == "assistant" and item.execution_kind == "production"
                and str(item.execution_id) == parent
                and item.context.get("production", {}).get("is_current") is not False):
            return item
    if more:
        # One indexed lookup at most. The result can arrive after the original
        # turn has left the page, including a file retained after a failed check.
        m = ConversationMessage
        row = db.execute(select(m.__table__).where(
            m.conversation_id == c.id, m.role == "assistant",
            m.execution_kind == "production", m.execution_id == uuid.UUID(str(parent)),
            m.context["production"]["is_current"].astext.is_distinct_from("false"),
            m.ordinal < messages[0].ordinal,
        ).order_by(m.ordinal.desc()).limit(1)).mappings().first()
        if row:
            return _project_rows(db, c, [row], watches=watches)[0]
    return None


def conversation_detail(db, c, before=None, *, watches=None):
    from app.modules.conversation.production_view import legacy_video_inputs

    messages, more = _page(db, c, before, watches=watches)
    result = {**summary(c), "has_older": more}
    if more and before is None:
        anchor = _followup_source(db, c, messages, more, watches=watches)
        if anchor and anchor.ordinal < messages[0].ordinal:
            messages.insert(0, anchor)
            result["live_anchor"] = anchor.id
    legacy_video_inputs(db, c, messages)
    return {**result, "messages": [message_out(m) for m in messages]}


def _receipt_key(run_id, key, item):
    if not run_id or not item.get("id"):
        return None
    if key == "media_outputs":
        return run_id, key, item["id"], item.get("blob_hash")
    return run_id, key, item.get("kind"), item["id"], item.get("revision")


def history_snapshot(messages):
    history, budget, shortened = [], 24000, False
    included = set()
    for m in reversed(messages):
        content = m.content or m.error or ""
        selection = (m.context or {}).get("cut_selection")
        if selection and m.role == "user":
            content += "\n剪辑选区：" + json.dumps(selection, ensure_ascii=False)
        ui = (m.context or {}).get("ui_blocks", [])
        if (
            not content
            and not ui
            and not any(
                (m.context or {}).get(k)
                for k in (
                    "outputs", "attachments", "references", "generation_brief", "project_files"
                )
            )
        ):
            continue
        item = {
            "id": str(m.id),
            "ordinal": m.ordinal,
            "role": m.role,
            "content": content,
            "status": m.status,
        }
        production = (m.context or {}).get("production") or {}
        if m.role == "assistant" and production.get("draft_reply"):
            item["draft_reply"] = True
            if sources := production.get("draft_sources"):
                item["draft_sources"] = sources[:6]
                item["draft_images"] = [ref["id"] for ref in item["draft_sources"]]
        brief = (m.context or {}).get("generation_brief")
        if brief and m.role == "assistant":
            item["generation_brief"] = {
                k: brief.get(k) for k in ("prompt", "summary", "references")
            }
        if ui:
            item["ui_blocks"] = ui
        if (m.context or {}).get("outputs"):
            item["media_outputs"] = m.context["outputs"]
            item["media_note"] = "这些是生成素材引用，未附画面或音轨内容，不能声称已看过。"
        if m.role == "assistant" and (m.context or {}).get("production", {}).get("saved_resources"):
            saved = m.context["production"]["saved_resources"]
            item["saved_resources"] = saved[-12:]
            if len(saved) > 12:
                item["partial"] = True
        # Approval bubbles retain immutable receipts. Include overlapping
        # results once in the prompt, keeping their newest visible occurrence.
        run = ((m.context or {}).get("production") or {}) if m.role == "assistant" else {}
        if run.get("incomplete_reply") or run.get("streaming_reply"):
            # Keep continuity without presenting a preview as an accepted result.
            item["partial"] = True
            item["unverified_preview"] = True
        run_id = run.get("run_id")
        if run_id and run.get("is_current") is False:
            for key in ("media_outputs", "saved_resources"):
                if key in item:
                    unique = [
                        v for v in item[key] if _receipt_key(run_id, key, v) not in included
                    ]
                    if unique:
                        item[key] = unique
                    else:
                        item.pop(key)
            if "media_outputs" not in item:
                item.pop("media_note", None)
        for key in ("attachments", "references", "project_files"):
            if (m.context or {}).get(key) and m.role == "user":
                item[key] = m.context[key]
        cost = len(json.dumps(item, ensure_ascii=False))
        if cost > budget:
            # Keep the turn addressable even when a large result grid or interactive
            # tree would otherwise evict *all* recent dialogue.
            shortened = True
            item["partial"] = True
            item.pop("ui_blocks", None)
            item.pop("generation_brief", None)
            item["content"] = content[:4000]
            for key in (
                "media_outputs", "saved_resources", "attachments", "references", "project_files"
            ):
                if item.get(key):
                    item[key] = item[key][:6]
            cost = len(json.dumps(item, ensure_ascii=False))
            if cost > budget:
                break
        if run_id:
            for key in ("media_outputs", "saved_resources"):
                for receipt in item.get(key, []):
                    identity = _receipt_key(run_id, key, receipt)
                    if identity is not None:
                        included.add(identity)
        history.append(item)
        budget -= cost
    return {
        "messages": list(reversed(history)),
        "history_truncated": shortened or len(history) < len(messages),
    }


def send(db, ctx, conversation_id, data, *, retry_job_id=None, retry_message_id=None):
    # A production message needs the conversation lock (ordinal, history,
    # idempotency), not a project-wide lock across unrelated users. Legacy
    # execution and direct job retries retain their original lock ordering.
    if retry_job_id or not (settings.production_harness_enabled or data.production):
        db.scalar(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
    c = get(db, ctx, conversation_id, True)
    from app.modules.conversation import media, production

    query = select(ConversationMessage).where(ConversationMessage.conversation_id == c.id)
    prior = db.scalar(
        query.where(
            ConversationMessage.request_key == data.request_key,
            ConversationMessage.role == "user",
        )
    )
    if prior:
        expected = {
            "retry_message_id": str(retry_message_id) if retry_message_id else None,
            "mode": data.mode,
            "cloud_document_ids": [str(i) for i in data.cloud_documents] or None,
            "search_focus": data.search_focus,
            "web_references": [r.model_dump(mode="json") for r in data.web_references] or None,
            "file_requests": [ref.model_dump(mode="json") for ref in data.project_files] or None,
            "agent_options": data.agent_options.model_dump() if data.agent_options else None,
            "automation": data.automation.model_dump() if data.automation else None,
            "model_provider": data.model_provider,
            "scope": [item.model_dump(mode="json") for item in data.scope],
            "skills": [item.model_dump(mode="json") for item in data.skills],
            "media": data.media.model_dump(mode="json") if data.media else None,
            "cut_selection_request": data.cut_selection.model_dump(mode="json")
            if data.cut_selection
            else None,
            "production_request": data.production.model_dump(mode="json")
            if data.production
            else None,
            **inputs.request_context(data),
        }
        if prior.content != data.content or any(
            prior.context.get(k, [] if k in {"attachment_requests", "reference_requests"} else None)
            != v
            for k, v in expected.items()
        ):
            raise Conflict(msg('conversation.messageHasBeenSentPleaseSubmitDifferentContentOr'))
        return conversation_detail(db, c)
    if c.archived_at:
        raise Conflict(msg('conversation.restoreThisConversationBeforeSendingMoreMessages'))
    if _has_active(db, c, include_production=False):
        raise Conflict(msg('conversation.thisConversationHasAnUnfinishedTaskPleaseReviewContinue'))
    requested_options = data.agent_options
    if not retry_message_id and settings.production_harness_enabled:
        from app.modules.identity.assistant import resolve_turn

        data = resolve_turn(db, ctx, data)
    # Bound loading as well as model context, even after thousands of turns.
    rows, more = _page(db, c)
    ordinal = rows[-1].ordinal + 1 if rows else 1
    history = history_snapshot(rows)
    if not data.media and not data.production and history["messages"]:
        # A finished producer no longer receives a live side question. Include
        # its outcome with the old side reply, even outside the history window.
        # Never copy old inputs, permissions or attachment handles into this turn.
        source = _followup_source(db, c, rows, more)
        last = history["messages"][-1]
        if (not source and rows[-1].role == "assistant"
                and any(o.get("type") == "video"
                        for o in (rows[-1].context or {}).get("outputs", []))):
            source = rows[-1]
        if source and source.status not in ACTIVE and last["id"] == str(rows[-1].id):
            from app.modules.conversation.during_run import outcome

            last["task_update"] = outcome(db, c, source)
    from app.modules.harness.research import previous

    if previous_reading := previous(rows):
        history["reading_thread"] = previous_reading
    history["history_truncated"] |= more or bool(rows and rows[0].ordinal > 1)
    user = ConversationMessage(
        conversation_id=c.id,
        ordinal=ordinal,
        role="user",
        content=data.content,
        request_key=data.request_key,
        status="completed",
    )
    reply = ConversationMessage(
        conversation_id=c.id,
        ordinal=ordinal + 1,
        role="assistant",
        content="",
        request_key=data.request_key,
        status="queued",
    )
    db.add_all([user, reply])
    db.flush()
    execution_data, current_inputs, input_context = inputs.bind_inputs(db, ctx, c, user, data)
    if data.search_focus or data.web_references or data.cloud_documents:
        if not settings.production_harness_enabled:
            raise Conflict(msg("projectTools.chatOnly"))
        input_context["search_focus"] = data.search_focus
    if data.cloud_documents:
        from app.modules.cloud_drive import imports

        selected = imports.bind(db, ctx, user, data.cloud_documents)
        input_context["cloud_document_ids"] = [str(i) for i in data.cloud_documents]
        input_context["cloud_documents"] = history["cloud_documents"] = selected
    if data.web_references:
        # Resolve the entire explicit selection in one owner-scoped lookup. Never trust
        # a URL, title, tracking token or observation status from the browser.
        from app.modules.harness.web_tools import bind_references

        bound = bind_references(db, c.id, data.web_references)
        history["web_references"] = bound
        input_context["web_references"] = [r.model_dump(mode="json") for r in data.web_references]
        input_context["web_titles"] = [s["title"] for s in bound]
    if data.project_files:
        from app.modules.harness.project_tools import bind_files

        if not (settings.production_harness_enabled or data.production):
            raise Conflict(msg("projectTools.chatOnly"))
        files = bind_files(db, ctx, data.project_files)
        input_context.update(
            file_requests=[ref.model_dump(mode="json") for ref in data.project_files],
            project_files=files,
        )
        history["project_files"] = files
    if data.cut_selection:
        from app.modules.conversation.cut_selection import resolve

        selection = resolve(db, ctx, c.work_id, data.cut_selection)
        input_context.update(
            cut_selection=selection,
            cut_selection_request=data.cut_selection.model_dump(mode="json"),
        )
        history["messages"].append(
            {
                "id": str(user.id),
                "role": "user",
                "ordinal": user.ordinal,
                "status": "completed",
                "content": "本次引用的剪辑选区：" + json.dumps(selection, ensure_ascii=False),
            }
        )
    history["current_attachments"] = current_inputs
    history["dialogue"] = {
        "message_id": str(user.id), "ordinal": ordinal, "at": user.created_at.isoformat(),
        "digest": recall.rollup(c, rows, history, db=db),
        "can_learn": not (
            retry_message_id or data.media or data.production or data.mode != "standard"
        ),
    }
    job = None
    if retry_job_id:
        job = media.start(db, ctx, c, reply, execution_data, retry_job_id=retry_job_id)
    elif settings.production_harness_enabled or data.production:
        production.start(db, ctx, c, reply, execution_data, history)
    elif data.media:
        job = media.start(db, ctx, c, reply, execution_data)
    else:
        execution.start(db, ctx, c, reply, execution_data, history)
    reply.context = {**reply.context, **input_context}
    # Keep user input independent from the assistant's live production projection.
    user.context = {
        k: v for k, v in reply.context.items()
        if k not in {
            "production", "outputs", "ui_blocks", "media_progress", "system_copy", "system_error",
            "generation_brief", "system_media_reply",
        }
    }
    user.recall_text = recall.hints(user)
    # A follow-up can inherit a disabled permission even without resubmitting
    # options. Keep the original command unchanged for idempotent replays.
    effective = reply.context.get("production") or {}
    if effective.get("use_memory") is False or effective.get("use_history") is False:
        user.context["private_turn"] = True
    if requested_options:
        user.context["agent_options"] = requested_options.model_dump()
    elif data.agent_options:
        user.context["inherited_options"] = data.agent_options.model_dump()
    if data.automation:
        user.context["automation"] = data.automation.model_dump()
    if retry_message_id:
        user.context["retry_message_id"] = str(retry_message_id)
    elif reply.execution_kind == production.KIND and not effective.get("side_for"):
        from app.modules.harness.memory_capture import capture

        if suggestion := capture(db, ctx, c, user, data):
            user.context = {**user.context, "memory_hint": suggestion}
    if not rows and c.title == "新的对话":
        c.title = data.content.replace("\n", " ")[:48]
    c.updated_at = datetime.now(UTC)
    db.flush()
    audit.record(
        db,
        action="conversation.message",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="conversation",
        target_id=c.id,
        detail={"message_id": str(user.id), "execution_id": str(reply.execution_id)},
    )
    db.flush()
    if job is not None:
        from app.modules.generation.jobs import dispatch, dispatch_receipt

        if (
            retry_job_id
            and job.status == "running"
            and (job.routing_state or {}).get("poll_receipt")
        ):
            dispatch_receipt(db, job)
        else:
            dispatch(db, job)
    return detail(db, ctx, c.id)


def retry_input(db, ctx, conversation_id, message_id, *, allow_resume=False, allow_completed=False):
    c = get(db, ctx, conversation_id)
    reply = _reply_row(db, c, message_id)
    return _retry_payload(db, ctx, c, reply, allow_resume, allow_completed)


def _reply_row(db, c, message_id):
    reply_row = (
        db.execute(
            select(ConversationMessage.__table__).where(
                ConversationMessage.id == message_id,
                ConversationMessage.conversation_id == c.id,
                ConversationMessage.role == "assistant",
            )
        )
        .mappings()
        .one_or_none()
    )
    if not reply_row:
        raise NotFound(msg("conversation.theMessageDoesNotExist"))
    return reply_row


def _retry_payload(db, ctx, c, reply_row, allow_resume, allow_completed):
    reply = _project_rows(db, c, [reply_row])[0]
    # Read-only restore to the editor. A completed chat must never be
    # replayed via the retry endpoint or treated as authorization to spend.
    restore_text = (
        reply.execution_kind == "production" and bool(reply.content)
        and not (reply.context or {}).get("outputs")
        and not (reply.context or {}).get("media")
        and not (reply.context or {}).get("production_request")
    )
    restore_completed = (
        allow_completed
        and not allow_resume
        and reply.status == "completed"
        and reply.execution_kind in {"production", "generation"}
        and (restore_text or bool((reply.context or {}).get("outputs")))
    )
    if reply.execution_kind == "production" and not restore_completed:
        raise Conflict(msg('conversation.pleaseRetryTheFailedStepsOrProvideModificationsDuring'))
    if not restore_completed and reply.status not in {"failed", "cancelled"}:
        raise Conflict(msg('conversation.onlyFailedOrStoppedTasksCanBeRetried'))
    if reply.execution_kind == "generation" and not restore_completed:
        from app.models.generation import GenerationJob
        from app.modules.generation.model_routing import retry_allowed

        job = db.get(GenerationJob, reply.execution_id)
        if (
            not job
            or job.project_id != ctx.project.id
            or job.created_by != ctx.user.id
            or not retry_allowed(job)
        ):
            raise Conflict(msg('conversation.uploadStatusIsUncertainResendingHasBeenStoppedPlease'))
        if not allow_resume and (
            (job.routing_state or {}).get("resume")
            or (job.routing_state or {}).get("phase") in {"accepted", "generated"}
        ):
            raise Conflict(msg('conversation.theTaskHasBeenReceivedFromUpstreamPleaseUse'))
    source = db.scalar(
        select(ConversationMessage).where(
            ConversationMessage.conversation_id == c.id,
            ConversationMessage.request_key == reply.request_key,
            ConversationMessage.role == "user",
        )
    )
    if not source:
        raise NotFound(msg('conversation.originalCreativeRequirementsDoNotExist'))
    context = source.context or {}
    if restore_completed and not restore_text and not context.get("media"):
        raise Conflict(msg('conversation.thisMessageDoesNotHaveAnyRecoverableOriginalGeneration'))
    return {
        "content": source.content,
        "mode": context.get("mode", "standard"),
        "agent_options": context.get("agent_options") or context.get("inherited_options"),
        "project_files": context.get("file_requests", []),
        "search_focus": context.get("search_focus"),
        "web_references": context.get("web_references", []),
        "cloud_documents": context.get("cloud_document_ids", []),
        **({"drive_selections": context["cloud_documents"]}
           if allow_completed and context.get("cloud_documents") else {}),
        **({"web_titles": context["web_titles"]}
           if allow_completed and context.get("web_titles") else {}),
        # Editing restores the original labels and versions without another
        # lookup per file. A programmatic retry only takes Send fields.
        **({"file_selections": context["project_files"]}
           if allow_completed and context.get("project_files") else {}),
        "model_provider": context.get("model_provider"),
        "scope": context.get("scope", []),
        "skills": context.get("skills", []),
        "media": context.get("media"),
        "attachments": context.get("attachment_requests", []),
        "references": context.get("reference_requests", []),
        "cut_selection": context.get("cut_selection_request"),
    }


def retry(db, ctx, conversation_id, message_id, data):
    from app.modules.conversation.schemas import Send

    c = get(db, ctx, conversation_id)
    reply = _reply_row(db, c, message_id)
    if reply.execution_kind == "production":
        from app.modules.conversation.production import retry as retry_production

        retry_production(db, ctx, reply, data)
        db.flush()
        return conversation_detail(db, c)

    payload = _retry_payload(db, ctx, c, reply, allow_resume=True, allow_completed=False)
    return send(
        db,
        ctx,
        conversation_id,
        Send(**payload, request_key=data.request_key),
        retry_message_id=message_id,
        retry_job_id=reply.execution_id if reply.execution_kind == "generation" else None,
    )


def control(db, ctx, conversation_id, message_id, data):
    c = get(db, ctx, conversation_id, True)
    m = db.scalar(
        select(ConversationMessage).where(
            ConversationMessage.id == message_id,
            ConversationMessage.conversation_id == c.id,
            ConversationMessage.role == "assistant",
        )
    )
    if not m or not m.execution_id:
        raise NotFound(msg('conversation.runNotFound'))
    if data.action == "resume" and (
        c.archived_at
        or (
            m.execution_kind != "production"
            and m.ordinal
            != db.scalar(
                select(func.max(ConversationMessage.ordinal)).where(
                    ConversationMessage.conversation_id == c.id
                )
            )
        )
    ):
        raise Conflict(msg('conversation.youCanOnlyContinueTheLastTaskInUnarchived'))
    if m.execution_kind == "production":
        from app.modules.conversation.production import control as production_control

        production_control(db, ctx, m, data)
    elif m.execution_kind == "generation":
        from app.modules.conversation.media import control as media_control

        media_control(db, ctx, m, data)
    else:
        execution.control(db, ctx, m, data)
    return message_out(m)
