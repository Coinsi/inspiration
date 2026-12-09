"""Writing assistant scopes, real task receipts, unchanged text and novel import formats."""

# ruff: noqa: F811
import io
import json
import uuid
from zipfile import ZipFile

import pytest
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from app.adapters.assist.cloud_llm import CloudLLMAssist
from app.core.errors import CapabilityUnsupported
from app.modules.assist import service as assist
from app.modules.narrative import tool_tasks
from app.modules.narrative.service import parse_novel
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def book_archive(entries):
    buf = io.BytesIO()
    with ZipFile(buf, "w") as archive:
        for name, xml in entries.items():
            archive.writestr(name, xml)
    return buf.getvalue()


def word_book():
    return book_archive(
        {
            "word/document.xml": """<w:document xmlns:w="urn:word"><w:body>
      <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>潮汐</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>码头</w:t></w:r></w:p>
      <w:p><w:r><w:t>第一封信。</w:t></w:r></w:p><w:p><w:r><w:t>第二章 风</w:t></w:r></w:p>
      <w:p><w:r><w:t>第二封信。</w:t></w:r></w:p></w:body></w:document>"""
        }
    )


def epub_book():
    return book_archive(
        {
            "META-INF/container.xml": (
                '<container><rootfiles><rootfile full-path="O/book.opf"/></rootfiles></container>'
            ),
            "O/book.opf": """<package><metadata><title>潮汐</title></metadata><manifest>
         <item id="s" href="a.xhtml" media-type="application/xhtml+xml"/>
         <item id="f" href="z.xhtml" media-type="application/xhtml+xml"/></manifest>
         <spine><itemref idref="f"/><itemref idref="s"/></spine></package>""",
            "O/a.xhtml": "<html><body><h1>返航</h1><p>第二封信。</p></body></html>",
            "O/z.xhtml": "<html><body><h1>启航</h1><p>第一封信。</p></body></html>",
        }
    )


def pdf_book(text=True):
    writer = PdfWriter()
    page = writer.add_blank_page(width=250, height=200)
    if text:
        font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }
        )
        page[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})}
        )
        stream = DecodedStreamObject()
        stream.set_data(b"BT /F1 12 Tf 20 100 Td (Chapter 1) Tj 0 -18 Td (A letter at dawn.) Tj ET")
        page[NameObject("/Contents")] = writer._add_object(stream)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


@pytest.mark.parametrize(
    "name,data,expected",
    [
        (
            "letters.txt",
            "\n序章\n第一封信。\n第二章 风\n第二封信。".encode("utf-16"),
            ["第一封信。", "第二封信。"],
        ),
        (
            "letters.md",
            "\n# 潮汐\n\n## 码头\n第一封信。\n## 返航\n第二封信。".encode(),
            ["第一封信。", "第二封信。"],
        ),
        ("letters.docx", word_book(), ["第一封信。", "第二封信。"]),
        ("letters.epub", epub_book(), ["第一封信。", "第二封信。"]),
        ("letters.pdf", pdf_book(), ["A letter at dawn."]),
    ],
)
def test_book_chapters_in_reading_order(name, data, expected):
    _, doc = parse_novel(name, "application/octet-stream", data)
    assert [c.content for c in doc.chapters] == expected
    assert [c.ordinal for c in doc.chapters] == list(range(1, len(expected) + 1))


@pytest.mark.parametrize(
    "name,data", [("scan.pdf", pdf_book(False)), ("broken.docx", b"broken"), ("empty.txt", b"  \n")]
)
def test_unreadable_book_has_a_user_facing_reason(name, data):
    with pytest.raises(CapabilityUnsupported):
        parse_novel(name, "application/octet-stream", data)


def test_import_preview_matches_confirmation_without_creating_a_book(studio):
    c, _, ids = studio
    root = f"/api/v1/projects/{ids['project']}/novels"
    files = {"file": ("book.epub", epub_book(), "application/epub+zip")}
    preview = c.post(root + "/import/preview", files=files)
    assert preview.status_code == 200, preview.text
    assert preview.json()["count"] == 2
    assert [row["title"] for row in preview.json()["chapters"]] == ["启航", "返航"]
    assert c.get(root).json() == []
    book = c.post(root + "/import", files=files).json()
    assert book["title"] == "潮汐" and book["source_format"] == "epub"
    assert [
        r["title"] for r in c.get(root + "/" + book["id"] + "/directory").json()["chapters"]
    ] == ["启航", "返航"]


def model_pipeline(monkeypatch, sessions, reply):
    """Exercise the production JSON prompt/decoder with a deterministic transport."""
    from app.adapters.assist import cloud_llm

    calls = []

    def chat(system, user, *args, **kwargs):
        context = json.loads(
            user.split("【正文、范围与参考资料(JSON)】\n", 1)[1].split("\n\n【最近对话】", 1)[0]
        )
        calls.append(context)
        result = reply(context) if callable(reply) else reply
        return json.dumps(result, ensure_ascii=False)

    monkeypatch.setattr(tool_tasks, "SessionLocal", sessions)
    monkeypatch.setattr(assist, "_engine", lambda *args: CloudLLMAssist(model="writing-test"))
    monkeypatch.setattr(cloud_llm, "_chat", chat)
    return calls


def create_record(client, path, payload):
    response = client.post(path, json=payload)
    assert response.status_code == 201, response.text
    return response.json()


def conversation(c, root, kind, target):
    result = post_ok(c, root + "/assist/chats", {"target_type": kind, "target_id": target})
    return root + "/assist/chats/" + result["id"]


def task(c, root, url, focus, *, read_only=False):
    data = {
        "operation": "assist_message",
        "target_id": url.rsplit("/", 1)[1],
        "request_key": str(uuid.uuid4()),
        "content": "请协助改稿",
        "focus": focus,
        "read_only": read_only,
    }
    receipt = c.post(root + "/creative-tool-tasks", json=data)
    assert receipt.status_code == 202, receipt.text
    assert tool_tasks.run_once()
    return c.get(url).json()["messages"][-1]


def test_chapter_edit_preview_apply_safe_undo_and_history(studio, monkeypatch):
    c, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    book = create_record(c, root + "/novels", {"title": "夜航"})
    first = c.get(root + f"/novels/{book['id']}/directory").json()["chapters"][0]
    first_url = root + "/chapters/" + first["id"]
    original = c.get(first_url).json()
    save = c.put(
        first_url,
        json={
            "title": "启航",
            "content": "她约定在码头见面。",
            "expected_revision": original["content_revision"],
        },
    )
    assert save.status_code == 200
    stale = c.put(
        first_url,
        json={
            "title": "启航",
            "content": "旧页",
            "expected_revision": original["content_revision"],
        },
    )
    assert stale.status_code == 409
    next_ch = create_record(c, root + f"/novels/{book['id']}/chapters", {"title": "返航"})
    url = root + "/chapters/" + next_ch["id"]
    text = "🌙风声轻。她归来。"
    rev = c.put(
        url,
        json={"title": "返航", "content": text, "expected_revision": next_ch["content_revision"]},
    ).json()["content_revision"]
    calls = model_pipeline(
        monkeypatch,
        sessions,
        {
            "reply": "试着让风声落在船边。",
            "summary": "写出风声",
            "ops": [{"op": "write_passage", "text": "晚风拂过船舷。"}],
        },
    )
    chat = conversation(c, root, "chapter", next_ch["id"])
    focus = {"mode": "selection", "start": 1, "end": 5, "revision": rev}
    msg = task(c, root, chat, focus)
    assert calls[0]["selected"] == "风声轻。" and calls[0]["before"] == "🌙"
    assert msg["sources"][0]["text"] == "她约定在码头见面。"
    assert msg["proposal"]["changes"][0]["before"] == "风声轻。"
    assert msg["proposal"]["changes"][0]["prefix"] == "🌙"
    assert c.get(url).json()["content"] == text
    action = chat + "/messages/" + msg["id"]
    assert c.post(action + "/apply").status_code == 200
    assert c.get(url).json()["content"] == "🌙晚风拂过船舷。她归来。"
    assert c.post(action + "/apply").status_code == 409
    assert c.post(action + "/undo").status_code == 200
    assert c.get(url).json()["content"] == text
    assert c.post(action + "/undo").status_code == 409
    brief = c.get(
        root + f"/assist/chats?target_type=chapter&target_id={next_ch['id']}&brief=true"
    ).json()[0]
    assert brief["title"] == "请协助改稿" and not brief["messages"]
    compact = c.get(chat + "?compact=true").json()
    assert compact["state"] is None and compact["messages"][-1]["proposal"]["undone_at"]
    msg = task(c, root, chat, {**focus, "mode": "cursor", "start": len(text), "end": len(text)})
    action = chat + "/messages/" + msg["id"]
    assert c.post(action + "/apply").status_code == 200
    current = c.get(url).json()
    assert (
        c.put(
            url,
            json={
                "title": "返航",
                "content": "作者后来写的。",
                "expected_revision": current["content_revision"],
            },
        ).status_code
        == 200
    )
    assert c.post(action + "/undo").status_code == 409
    assert c.get(url).json()["content"] == "作者后来写的。"
    r = c.post(chat + "/messages", json={"content": "继续", "focus": focus})
    assert r.status_code == 409


def test_last_script_scene_and_format_scope(studio, monkeypatch):
    from app.models.narrative import Script

    c, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    book = create_record(c, root + "/novels", {"title": "夜航"})
    chapter = c.get(root + f"/novels/{book['id']}/directory").json()["chapters"][0]
    url = root + "/chapters/" + chapter["id"]
    c.put(
        url,
        json={
            "title": "归来",
            "content": "潮水退去，码头只留下一封信。",
            "expected_revision": c.get(url).json()["content_revision"],
        },
    )
    script = post_ok(c, root + "/scripts", {"title": "归航"})
    sid = script["id"]
    with sessions.begin() as db:
        db.get(Script, sid).source_chapter_id = uuid.UUID(chapter["id"])
    path = root + f"/scripts/{sid}"
    rows = [
        {"block_type": "scene_heading", "text": "内景 白日"},
        {"block_type": "action", "text": "等待。" * 11000},
        {"block_type": "scene_heading", "text": "外景 码头 夜"},
        {"block_type": "action", "text": "最后一封信。"},
    ]
    response = c.put(path + "/blocks", json={"blocks": rows})
    assert response.status_code == 200, response.text
    saved = response.json()
    first, _, heading, last = saved["content_blocks"]
    result = {
        "reply": "段落已整理成建议。",
        "ops": [{"op": "set_block_type", "id": last["id"], "block_type": "dialogue"}],
    }
    calls = model_pipeline(monkeypatch, sessions, result)
    chat = conversation(c, root, "script", sid)
    focus = {"mode": "scene", "block_id": last["id"], "revision": saved["content_revision"]}
    m = task(c, root, chat, focus)
    assert [b["id"] for b in calls[0]["blocks"]] == [heading["id"], last["id"]]
    assert m["scope_label"] == "第 2 场" and m["sources"][0]["kind"] == "小说原文"
    a = chat + "/messages/" + m["id"]
    assert c.post(a + "/apply").status_code == 200
    assert c.get(path).json()["content_blocks"][-1]["block_type"] == "dialogue"
    assert c.post(a + "/undo").status_code == 200
    result["ops"] = [{"op": "delete_block", "id": first["id"]}]
    outside = c.post(chat + "/messages", json={"content": "试一试", "focus": focus}).json()[
        "message"
    ]
    assert not outside["proposal"]["ops"] and outside["proposal"]["needs_clarification"]
    assert c.get(path).json()["content_blocks"] == saved["content_blocks"]


def test_full_chapter_summary_reads_the_ending_and_never_writes(studio, monkeypatch):
    c, sessions, ids = studio
    root = f"/api/v1/projects/{ids['project']}"
    book = create_record(c, root + "/novels", {"title": "长夜"})
    chapter = c.get(root + f"/novels/{book['id']}/directory").json()["chapters"][0]
    url = root + "/chapters/" + chapter["id"]
    text = ("第一幕。\n" * 8000) + "最终来信。"
    rev = c.put(
        url,
        json={
            "title": "码头",
            "content": text,
            "expected_revision": c.get(url).json()["content_revision"],
        },
    ).json()["content_revision"]
    calls = model_pipeline(
        monkeypatch,
        sessions,
        lambda ctx: {
            "reply": ctx.get("passage", "读完了")[-20:],
            "ops": [{"op": "write_passage", "text": "无关修改"}],
        },
    )
    chat = conversation(c, root, "chapter", chapter["id"])
    msg = task(c, root, chat, {"mode": "document", "revision": rev}, read_only=True)
    assert "".join(x["passage"] for x in calls if "passage" in x) == text
    assert calls[-1]["ordered_reading_notes"][-1].endswith("最终来信。")
    assert not msg["proposal"]["ops"] and c.get(url).json()["content"] == text
