"""Resolve editor coordinates against the saved revision. The model never supplies offsets."""

from sqlalchemy import select

from app.core.errors import Conflict
from app.core.localization import msg
from app.models.narrative import Chapter, Novel
from app.modules.assist.targets import OpError
from app.modules.setting.service import settings_context
from app.modules.shot.breakdown import source_excerpt

PASSAGE_HELP = (
    '可回答问题，或用唯一一个 {"op":"write_passage","text":"正文"} 提出修改。'
    "只写替换选区或插到光标处的文字，不要重写前后文。换段用换行。"
)
BUDGET = 32000


def _script_rows(blocks, *, focused):
    total = sum(len(b["text"]) + 96 for b in blocks)
    if total <= BUDGET:
        return blocks, ""
    if focused:
        raise Conflict(msg('assist.thisTextIsQuiteLongPleaseSelectTheParagraph'))
    # Cover the whole document in order, including its ending. Only intact blocks may be edited.
    per_block = max(30, BUDGET // max(1, len(blocks)) - 96)
    rows = []
    size = 0
    stride = max(1, (len(blocks) + 199) // 200)
    for i, b in enumerate(blocks):
        if (
            stride > 1
            and i % stride
            and i != len(blocks) - 1
            and b["block_type"] != "scene_heading"
        ):
            continue
        if size >= BUDGET and i != len(blocks) - 1:
            continue
        text = b["text"]
        row = (
            b
            if len(text) <= per_block
            else {**b, "text": text[:per_block] + "…", "excerpt_only": True}
        )
        rows.append(row)
        size += len(row["text"]) + 96
    return (
        rows,
        "长剧本按顺序选取了片段；带 excerpt_only 的段落仅可阅读，需要修改时请作者选择该场或该段。",
    )


def prepare(db, project_id, kind, obj, state, focus, *, read_only=False):
    if focus and focus.revision != obj.content_revision:
        raise Conflict(msg('assist.theTextHasChangedPleaseCheckTheLatestVersion'))
    mode = focus.mode if focus else ("cursor" if kind == "chapter" else "document")
    blocks = state.get("blocks", [])
    index = next((i for i, b in enumerate(blocks) if focus and b["id"] == focus.block_id), None)
    context = {"title": state["title"]}
    scope = {"mode": mode}
    if kind == "script" and mode != "document" and index is None:
        raise Conflict(msg('assist.theSelectedScriptParagraphHasBeenChangedPleaseSelect'))
    label = "全文"
    heading = ""
    if kind == "script" and index is not None:
        headings = [i for i, b in enumerate(blocks) if b["block_type"] == "scene_heading"]
        start = max((i for i in headings if i <= index), default=0)
        stop = next((i for i in headings if i > index), len(blocks))
        heading = blocks[start]["text"] if start in headings else ""
        label = f"第 {headings.index(start) + 1} 场" if start in headings else "开篇"
        context["scene"] = heading
    if read_only and mode == "document":
        context["manuscript"] = (
            state["content"]
            if kind == "chapter"
            else "\n".join(f"{b['block_type']}  {b['text']}" for b in blocks)
        )
        label = f"第 {obj.ordinal} 章 · 全章" if kind == "chapter" else "整份剧本"
    elif mode in ("selection", "cursor") or kind == "chapter":
        if kind == "chapter" and mode not in ("document", "selection", "cursor"):
            raise Conflict(msg('assist.pleaseSelectTheMainTextOfThisChapterOr'))
        text = state["content"] if kind == "chapter" else blocks[index]["text"]
        a, b = (focus.start, focus.end) if focus else (len(text), len(text))
        if mode == "document":
            a, b = 0, len(text)
        if (
            not (0 <= a <= b <= len(text))
            or (mode == "cursor" and a != b)
            or (mode == "selection" and a == b)
        ):
            raise Conflict(msg('assist.theTextSelectionHasChangedPleaseSelectItAgain'))
        if b - a > BUDGET:
            raise Conflict(msg('assist.theSelectedTextIsQuiteLongPleaseBreakIt'))
        scope.update(
            passage=True,
            start=a,
            end=b,
            block_id=blocks[index]["id"] if kind == "script" else None,
            text=text,
        )
        context.update(
            before=text[max(0, a - 3500) : a], selected=text[a:b], after=text[b : b + 2500]
        )
        if kind == "chapter":
            label = f"第 {obj.ordinal} 章"
        elif index is not None:
            context["nearby"] = [
                str(row["text"])[:550]
                for i, row in enumerate(
                    blocks[max(start, index - 2) : min(stop, index + 3)], max(start, index - 2)
                )
                if i != index
            ]
        label += {"cursor": " · 光标处", "selection": " · 选中文字", "document": " · 全章"}[mode]
    else:
        rows = blocks
        if mode == "scene":
            rows = blocks[start:stop]
        elif mode == "paragraphs":
            end = next((i for i, row in enumerate(blocks) if row["id"] == focus.through_id), None)
            if end is None or not start <= end < stop:
                raise Conflict(msg('assist.selectAParagraphWithinTheSameEvent'))
            rows = blocks[min(index, end) : max(index, end) + 1]
            label += f" · {len(rows)} 段"
        rows, note = _script_rows(rows, focused=mode != "document")
        context["blocks"] = rows
        if note:
            context["coverage"] = note
        scope["allowed"] = {row["id"] for row in rows if not row.get("excerpt_only")}
        scope["partial"] = bool(note) or mode != "document"
        if mode in ("scene", "paragraphs") and heading:
            scope["heading_id"] = blocks[start]["id"]
    context["editing_scope"] = label
    subject = (
        heading
        + " "
        + (
            context.get("selected")
            or context.get("before", "")[-500:]
            or context.get("manuscript", "")[:1000]
            or " ".join(b["text"][:200] for b in context.get("blocks", [])[:6])
        )
    )
    sources = []
    if kind == "chapter":
        chapter = obj
        previous = db.scalar(
            select(Chapter)
            .where(Chapter.novel_id == chapter.novel_id, Chapter.ordinal < chapter.ordinal)
            .order_by(Chapter.ordinal.desc())
            .limit(1)
        )
        if previous and previous.content:
            sources.append(
                {
                    "title": previous.title or f"第 {previous.ordinal} 章",
                    "kind": "上章结尾",
                    "text": previous.content[-1800:],
                }
            )
    else:
        chapter = (
            db.scalar(
                select(Chapter)
                .join(Novel)
                .where(
                    Chapter.id == obj.source_chapter_id,
                    Novel.project_id == project_id,
                    Novel.deleted_at.is_(None),
                )
            )
            if obj.source_chapter_id
            else None
        )
        if chapter:
            excerpt = source_excerpt(chapter.content, subject, limit=2600)
            if excerpt:
                sources.append(
                    {
                        "title": chapter.title or f"第 {chapter.ordinal} 章",
                        "kind": "小说原文",
                        "text": excerpt,
                    }
                )
    if chapter:
        facts = settings_context(
            db, project_id, chapter.novel_id, chapter.ordinal, max_chars=2200, subject_text=subject
        )
        if facts:
            sources.append({"title": "本章相关设定", "kind": "故事设定", "text": facts})
    if sources:
        context["reading_sources"] = sources
    return context, scope, label, sources


def read_long_manuscript(engine, context, instruction, *, on_part=None):
    """Read every passage for a whole-document question, including the ending."""
    text = context.get("manuscript", "")
    if len(text) <= BUDGET:
        return context
    if len(text) > BUDGET * 12:
        raise Conflict(msg('assist.thisFullTextReadingExceeds380000CharactersPlease'))
    notes = []
    start = 0
    while start < len(text):
        end = min(start + BUDGET, len(text))
        if end < len(text):
            boundary = text.rfind("\n", start + BUDGET // 2, end)
            if boundary != -1:
                end = boundary + 1
        if on_part:
            on_part(len(notes) + 1, start, len(text))
        note = engine.propose(
            object_desc="通读作品中的一段，保留与作者问题有关的人物、事件顺序和关键细节。",
            ops_help="在 reply 中用约 400 字整理读稿笔记。ops 为空。",
            state={"title": context["title"], "passage": text[start:end], "part": len(notes) + 1},
            history=[],
            instruction=instruction,
        )
        if not note.reply.strip():
            from app.core.errors import ProviderError

            raise ProviderError(msg('assist.theScriptNotesReturnedByTheModelIsEmpty'))
        notes.append(note.reply)
        start = end
    return {
        **{k: v for k, v in context.items() if k != "manuscript"},
        "ordered_reading_notes": notes,
    }


def resolve(ops, scope):
    if not ops:
        return [], []
    if scope.get("passage"):
        if (
            len(ops) != 1
            or ops[0].get("op") != "write_passage"
            or not isinstance(ops[0].get("text"), str)
        ):
            raise OpError("返回的改写超出了所选范围，请重试")
        new = ops[0]["text"]
        a, b, text = scope["start"], scope["end"], scope["text"]
        if not new.strip() or new == text[a:b]:
            return [], []
        if scope["block_id"]:
            result = {
                "op": "replace_block",
                "id": scope["block_id"],
                "text": text[:a] + new + text[b:],
            }
        else:
            result = {"op": "replace_range", "start": a, "end": b, "text": new}
        return [result], [
            {
                "before": text[a:b],
                "after": new,
                "prefix": text[max(0, a - 100) : a],
                "suffix": text[b : b + 100],
                "label": "选中文字" if a != b else "光标处",
                "kind": "replace" if a != b else "insert",
            }
        ]
    if scope.get("partial"):
        allowed = scope["allowed"]
        for op in ops:
            kind = op.get("op")
            ids = [op[key] for key in ("id", "after_id", "before_id") if op.get(key) is not None]
            boundary = scope.get("heading_id")
            if boundary and (
                op.get("before_id") == boundary
                or (
                    op.get("id") == boundary
                    and kind in ("delete_block", "move_block", "set_block_type")
                )
            ):
                raise OpError("此更改会改变场次边界，请在整份剧本中处理")
            if (
                kind == "set_title"
                or not ids
                or any(not isinstance(i, str) or i not in allowed for i in ids)
                or (kind == "move_block" and not (op.get("before_id") or op.get("after_id")))
            ):
                raise OpError("建议涉及选区以外的段落，已保留原稿，请重试")
    return ops, []


def describe(before, after, ops):
    rows = {row["id"]: row for row in before.get("blocks", [])}
    changes = []
    for op in ops:
        kind = op.get("op")
        if kind == "set_field":
            field = op["field"]
            old, new = before["fields"].get(field), after["fields"].get(field)
            label = {
                "title": "标题",
                "name": "名称",
                "summary": "简介",
                "body": "正文",
                "content": "内容",
                "description": "描述",
            }.get(field, field)
        elif kind == "set_title":
            old, new, label = before["title"], after["title"], "标题"
        elif kind == "set_block_type":
            names = {
                "action": "动作",
                "dialogue": "对白",
                "character": "人物",
                "scene_heading": "场景标题",
                "transition": "转场",
                "parenthetical": "括注",
                "shot": "镜头",
                "general": "正文",
            }
            previous = rows.get(op.get("id"), {}).get("block_type", "")
            old, new, label = (
                names.get(previous, previous),
                names.get(op["block_type"], op["block_type"]),
                "段落格式",
            )
        else:
            old = rows.get(op.get("id"), {}).get("text", "")
            new = old if kind == "move_block" else op.get("text", "")
            label = {
                "move_block": "调整段落顺序",
                "delete_block": "删除段落",
                "insert_block": "新增段落",
            }.get(kind, "修改段落")
        changes.append(
            {"label": label, "before": str(old or ""), "after": str(new or ""), "kind": kind}
        )
    return changes
