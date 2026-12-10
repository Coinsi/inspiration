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


def test_admin_service_and_task_labels_follow_request_language(studio):  # noqa: F811
    from uuid import UUID

    from app.models.library import LibraryMedia, MediaVersion

    client = administrator(studio)
    with studio[1]() as db:
        media = LibraryMedia(project_id=UUID(studio[2]["project"]), name="Review footage")
        db.add(media)
        db.flush()
        db.add(
            MediaVersion(
                media_id=media.id, ordinal=1, filename="frame.png", fingerprint="a" * 64,
                size_bytes=10, status="uploading", media_type="image",
            )
        )
        db.commit()

    for lang, service, task, owner in [
        ("en", "Media indexing", "Media upload", "No recorded owner"),
        ("zh", "素材索引", "上传素材", "未记录发起人"),
    ]:
        headers = {"Accept-Language": lang}
        system = client.get("/api/v1/admin/system", headers=headers)
        assert system.status_code == 200
        assert service in {row["name"] for row in system.json()["services"]}
        tasks = client.get("/api/v1/admin/tasks?kind=upload", headers=headers)
        assert tasks.status_code == 200
        [row] = tasks.json()["items"]
        assert (row["kind"], row["title"], row["user_name"]) == ("upload", task, owner)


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
                error="执行未完成，请检查任务记录和服务状态",
                context={
                    "system_copy": spans,
                    "system_error": {"message_key": "worker.EXECUTION_ERROR.incomplete"},
                },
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
    assert (
        messages[0]["error"]
        == messages[2]["error"]
        == "Execution did not finish. Check the task record and service status."
    )
    assert messages[1]["error"] == "执行未完成，请检查任务记录和服务状态"
    assert (
        "system_copy" not in messages[0]["context"] and "system_error" not in messages[0]["context"]
    )


def test_production_errors_render_on_read_without_changing_recovery_or_provider_text(studio):  # noqa: F811
    from app.core.localization import msg
    from app.models.harness import ProductionRun, ProductionTask
    from app.modules.harness.error_copy import error_fields
    from app.modules.harness.service import event
    from tests.test_harness_media_tools import setup_run

    client, sessions, ids = studio
    rid, (tid,) = setup_run(sessions, ids)
    provider_message = "上游回执 · keep verbatim"
    with sessions.begin() as db:
        run = db.get(ProductionRun, rid)
        task = db.get(ProductionTask, tid)
        run.error = {"code": "LEASE_EXPIRED", "message": "结果在执行租约到期后返回，需要核对"}
        task.error = {
            "code": "ACTION_LIMIT",
            **error_fields(msg("worker.ACTION_LIMIT.reached")),
            "retryable": False,
        }
        event(db, run, "task.limit", {"task_id": str(tid), **task.error})
        event(
            db, run, "task.provider_error", {"code": "PROVIDER_ERROR", "message": provider_message}
        )
    path = f"/api/v1/projects/{ids['project']}/production/runs/{rid}"
    headers = {"Accept-Language": "en-US"}
    reply = client.get(path, headers=headers)
    assert reply.status_code == 200
    result = reply.json()
    assert "lease expired" in result["error"]["message"]
    error = result["tasks"][0]["error"]
    assert error["message"] == "This step has reached its action limit."
    assert error["code"] == "ACTION_LIMIT" and error["retryable"] is False
    events = client.get(path + "/events", headers=headers).json()
    assert [e["payload"]["message"] for e in events] == [error["message"], provider_message]
    assert client.get(path).json()["tasks"][0]["error"]["message"] == "步骤已达到执行上限"


def test_model_route_preview_localizes_estimate_and_reference_errors(studio):  # noqa: F811
    from tests.test_harness_model_tools import configured

    client, _, _ = studio
    root, _, model, _ = configured(studio)
    path = root + f"/creative-models/{model['id']}/simulate"
    payload = {"request_type": "image", "prompt": "原始作品名称"}
    headers = {"Accept-Language": "en-GB"}
    en = client.post(path, json=payload, headers=headers)
    zh = client.post(path, json=payload)
    assert en.status_code == zh.status_code == 200
    english, chinese = en.json(), zh.json()
    assert english["candidates"] == chinese["candidates"]
    assert english["estimate"]["points"] == chinese["estimate"]["points"]
    assert "provider" in english["estimate"]["detail"]["message"].lower()
    assert "积分" in chinese["estimate"]["detail"]["message"]
    invalid = {**payload, "provider_params": {"size": "not-an-option"}}
    response = client.post(path, json=invalid, headers=headers)
    assert response.status_code == 422
    error = response.json()["error"]
    assert error["message"] == "Unsupported parameter: size=not-an-option."
    assert error["detail"]["routes"][0]["reason"] == error["message"]


def test_generation_failure_retains_language_and_external_diagnostics():
    from types import SimpleNamespace

    from app.core.localization import label_ref, msg
    from app.modules.generation.error_copy import job_error_reference, set_job_error

    job = SimpleNamespace(routing_state={"phase": "dispatching"}, error=None)
    set_job_error(
        job,
        msg(
            "generation.requiredAudioProtocol",
            model="Example",
            kind=label_ref("generation.mediaMusic"),
        ),
    )
    assert job_error_reference(job).render("en") == "Example requires the Music protocol."
    assert job.routing_state["phase"] == "dispatching"
    set_job_error(job, "原始诊断 / Original diagnostic")
    assert job_error_reference(job) == job.error == "原始诊断 / Original diagnostic"
    assert "system_error" not in job.routing_state
