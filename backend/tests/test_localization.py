"""Public locale selection, legacy editions and translated drafts use the real API."""

from copy import deepcopy

from app.core.localization import command_intent, preferred_language
from app.modules.website.router import defaults, edition
from tests.test_blog import action, create
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_website import administrator, publish, save


def test_region_quality_fallback_and_localized_commands():
    assert preferred_language("fr, en-GB;q=0.9, zh;q=0.5") == "en"
    assert preferred_language("en;q=0, xx;q=2, zh-Hant") == "zh"
    assert preferred_language("unknown;q=nope") == "zh"
    assert command_intent("Pause task!") == command_intent("暂停一下。") == "pause"
    assert command_intent("Could we pause later?") is None


def test_media_progress_interpolates_localized_kinds_and_preserves_receipt_ids():
    from app.modules.conversation.media_progress import localized_progress

    for kind, zh in (("audio", "音频"), ("image", "图片"), ("video", "视频")):
        receipt = {"stage": "generating", "kind": kind, "job_id": "my-receipt"}
        for locale, term in (("en", kind), ("zh", zh)):
            row = localized_progress(receipt, locale)
            assert term in row["title"]
            assert row["job_id"] == "my-receipt"
            assert row["kind"] == kind


def test_legacy_content_keeps_editorial_copy():
    legacy = defaults()
    legacy.pop("translations")
    assert edition(legacy, "en")["title"] != legacy["title"]
    legacy["title"] = "A custom editorial title"
    assert edition(legacy, "en")["title"] == legacy["title"]


def test_login_errors_negotiate_without_changing_the_error_code(studio):  # noqa: F811
    client, _, _ = studio
    data = {"email": "missing@example.com", "password": "fixture-password"}
    responses = [
        client.post("/api/v1/auth/login", json=data, headers={"Accept-Language": locale})
        for locale in ("zh-CN", "en-GB")
    ]
    assert [r.status_code for r in responses] == [401, 401]
    zh, en = [r.json()["error"] for r in responses]
    assert zh["code"] == en["code"] == "UNAUTHORIZED"
    assert zh["message_key"] == en["message_key"]
    assert zh["message"] != en["message"] and "password" in en["message"].lower()
    assert responses[1].headers["Content-Language"] == "en-US"
    assert "Accept-Language" in responses[1].headers["Vary"]


def test_website_and_article_translations_follow_publication(studio):  # noqa: F811
    client = administrator(studio)
    headers = {"Accept-Language": "en-GB"}
    admin = client.get("/api/v1/admin/website").json()
    draft = deepcopy(admin["draft"])
    draft["translations"]["en"]["title"] = "English edition after publication"
    saved = save(client, draft, admin["version"])
    site = "/api/v1/website"
    assert (
        client.get(site, headers=headers).json()["content"]["title"]
        != draft["translations"]["en"]["title"]
    )
    publish(client, saved["version"])
    assert (
        client.get(site, headers=headers).json()["content"]["title"]
        == draft["translations"]["en"]["title"]
    )
    assert client.get(site).json()["content"]["title"] == draft["title"]
    article = {
        "title": "Behind the lighthouse",
        "body": "A longer English account of the opening scene.",
        "excerpt": "Notes from the set",
        "author": "Studio",
    }
    post = create(client, translations={"en": article})
    assert client.get("/api/v1/blog/first-note", headers=headers).status_code == 404
    action(client, post, "publish")
    assert (
        client.get("/api/v1/blog/first-note", headers=headers).json()["title"] == article["title"]
    )
    assert (
        client.get("/api/v1/blog", params={"q": "lighthouse"}, headers=headers).json()["total"] == 1
    )
    assert client.get("/api/v1/blog", params={"q": "lighthouse"}).json()["total"] == 0


def test_successful_responses_localize_builtins_and_keep_identifiers(studio):  # noqa: F811
    from concurrent.futures import ThreadPoolExecutor

    client = administrator(studio)
    project = studio[2]["project"]
    path = f"/api/v1/projects/{project}/skills/templates"
    langs = ["en-US", "zh-CN", "en-GB", "zh-TW"]
    with ThreadPoolExecutor(max_workers=4) as requests:
        pages = list(
            requests.map(lambda lang: client.get(path, headers={"Accept-Language": lang}), langs)
        )
    assert [r.status_code for r in pages] == [200] * 4
    assert [r.headers["Content-Language"] for r in pages] == ["en-US", "zh-CN", "en-US", "zh-CN"]
    assert all("Accept-Language" in r.headers["Vary"] for r in pages)
    templates = [r.json()[0] for r in pages]
    assert [t["name"] for t in templates] == ["Shot continuity check", "镜头连续性检查"] * 2
    assert all(t["required_tools"] == templates[0]["required_tools"] for t in templates)

    tool_path = f"/api/v1/projects/{project}/agent/tools"

    def model_tool(lang):
        catalog = client.get(tool_path, headers={"Accept-Language": lang})
        assert catalog.status_code == 200
        return next(tool for tool in catalog.json() if tool["name"] == "media.models")

    zh_tool, en_tool = model_tool("zh"), model_tool("en")
    assert zh_tool["arguments"] == en_tool["arguments"]
    assert "可用文字" in zh_tool["description"]
    assert "video models" in en_tool["description"]

    def providers(lang):
        response = client.get(
            "/api/v1/admin/billing/provider-types", headers={"Accept-Language": lang}
        )
        assert response.status_code == 200
        return {item["kind"]: item for item in response.json()}

    zh, en = providers("zh"), providers("en")
    assert zh.keys() == en.keys()
    assert zh["stripe"]["fields"][0]["key"] == en["stripe"]["fields"][0]["key"] == "secret_key"
    assert zh["stripe"]["fields"][0]["label"] == "API 密钥"
    assert en["stripe"]["fields"][0]["label"] == "Secret API key"


def test_saved_system_reply_localizes_across_reads_and_preserves_the_authors_words(studio):  # noqa: F811
    from uuid import uuid4

    from app.core.localization import label_ref
    from app.models.conversation import Conversation, ConversationMessage
    from app.modules.conversation.reply_copy import assemble

    client, sessions, ids = studio
    conversation_id = uuid4()
    author = "请保留这个作品名"
    text, spans = assemble([author, "\n\n", label_ref("conversation.confirmPlan")])
    with sessions.begin() as db:
        db.add(
            Conversation(
                id=conversation_id, project_id=ids["project"], created_by=ids["user"], title=author
            )
        )
        db.flush()
        db.add(
            ConversationMessage(
                conversation_id=conversation_id,
                role="assistant",
                ordinal=1,
                status="completed",
                request_key=uuid4(),
                content=text,
                context={"system_copy": spans},
            )
        )
    route = f"/api/v1/projects/{ids['project']}/conversations/{conversation_id}"
    outputs = [
        client.get(route, headers={"Accept-Language": lang}) for lang in ("en", "zh", "en-GB")
    ]
    assert all(r.status_code == 200 for r in outputs)
    messages = [r.json()["messages"][0] for r in outputs]
    assert (
        messages[0]["content"]
        == messages[2]["content"]
        == author + "\n\nReply to confirm or describe the changes you want."
    )
    assert messages[1]["content"] == text
    assert "system_copy" not in messages[0]["context"]
