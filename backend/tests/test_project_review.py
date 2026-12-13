"""Administrative investigation stays separate from authoring and provider calls."""

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import select

from app.models.conversation import Conversation, ConversationMessage
from app.models.generation import Generation, GenerationJob
from app.models.harness import ProductionAttempt, ProductionRun, ProductionTask
from app.models.identity import AuditLog, Membership, Project, User
from app.models.narrative import Chapter, Novel
from app.models.storage import Blob
from tests.test_media_workflow import studio  # noqa: F401
from tests.test_platform_admin import ROOT, setup, token


def test_child_failure_and_owner_labels_are_actionable_without_raw_inputs(studio):  # noqa: F811
    client, sessions, ids, basic, normal = setup(studio)
    private = "SECRET_PROMPT"
    with sessions() as db:
        u = db.get(User, normal)
        u.display_name = "新用户"
        u.username = "u_" + "deadbeef" * 4
        run = ProductionRun(
            project_id=ids["other"],
            created_by=normal,
            request_key=uuid.uuid4(),
            goal=private,
            status="needs_attention",
            orchestrator="temporal",
        )
        db.add(run)
        db.flush()
        job = GenerationJob(
            project_id=ids["other"],
            created_by=normal,
            target_type="creation",
            target_id=uuid.uuid4(),
            status="failed",
            request_type="video",
            provider="test",
            error="network failure " + private,
            input_snapshot={"harness_origin": {"run_id": str(run.id)}},
            routing_state={
                "phase": "submission_unknown",
                "model_name": "Video 2.0",
                "channel_name": "Main",
                "attempts": [{"message": private}],
            },
        )
        db.add(job)
        db.flush()
        task = ProductionTask(
            run_id=run.id,
            key="first",
            goal=private,
            attempts=2,
            status="uncertain",
            error={
                "code": "GENERATION_SUBMISSION_UNCERTAIN",
                "job_id": str(job.id),
                "message": private,
            },
        )
        db.add(task)
        db.flush()
        db.add(
            ProductionAttempt(
                task_id=task.id,
                number=2,
                lease_token=uuid.uuid4(),
                status="failed",
                operation={
                    "phase": "tool",
                    "tool": "media.generate",
                    "arguments": {"prompt": private},
                },
            )
        )
        run_id, job_id = run.id, job.id
        db.commit()
    listing = client.get(ROOT + "/tasks?search=ordinary@example.com")
    assert private not in listing.text and len(listing.json()["items"]) == 2
    assert all(
        r["user_name"] == "创作者 DEADBEEF"
        and r["user_hint"] == "or***@example.com"
        and "受理状态不明" in r["diagnosis"]["message"]
        for r in listing.json()["items"]
    )
    assert client.get(ROOT + "/tasks?search=创作者 DEADBEEF").json()["total"] == 2
    details = client.get(ROOT + f"/tasks/production/{run_id}", headers=token(basic))
    assert details.status_code == 200 and private not in details.text
    step = details.json()["failures"][0]
    assert step["attempts"] == 2 and step["tool"] == "media.generate"
    for search in (str(run_id), "#" + str(run_id)[:8], step["id"]):
        rows = client.get(ROOT + "/tasks", params={"search": search}).json()["items"]
        assert any(row["id"] == str(run_id) for row in rows)
    assert step["generation"]["id"] == str(job_id) and step["generation"]["channel"] == "Main"
    assert details.json()["project_url"] is None
    assert client.get(ROOT + f"/tasks/generation/{job_id}").json()["run_id"] == str(run_id)


def test_review_requires_super_reason_and_one_project_and_expires(studio):  # noqa: F811
    client, sessions, ids, basic, normal = setup(studio)
    pid = ids["other"]
    with sessions() as db:
        novel = Novel(project_id=pid, title="测试作品", code="NV-A")
        other = Novel(project_id=ids["project"], title="不可见", code="NV-B")
        conversation = Conversation(project_id=pid, title="创作记录", created_by=normal)
        db.add_all([novel, other, conversation])
        db.flush()
        chapter = Chapter(novel_id=novel.id, ordinal=1, title="开头", content="正文" * 4000)
        db.add_all(
            [
                chapter,
                ConversationMessage(
                    conversation_id=conversation.id,
                    ordinal=1,
                    role="user",
                    request_key=uuid.uuid4(),
                    content="用户请求",
                    context={"key": "private-metadata"},
                ),
            ]
        )
        db.flush()
        nid, cid, chat_id, other_id = novel.id, chapter.id, conversation.id, other.id
        db.commit()
    url = ROOT + f"/projects/{pid}/reviews"
    for uid in (basic, normal):
        assert client.get(ROOT + "/projects", headers=token(uid)).status_code == 403
        assert client.post(url, headers=token(uid), json={"reason": "任务申诉"}).status_code == 403
    assert client.post(url, json={"reason": "   "}).status_code == 422
    assert client.get(ROOT + "/projects", params={"project_id": str(pid)}).json()["items"][0][
        "id"
    ] == str(pid)
    grant = client.post(url, json={"reason": "任务申诉"})
    assert grant.status_code == 200, grant.text
    review = grant.json()["review_id"]
    base = url + "/" + review + "/items"
    assert client.get(base + "?kind=novel", headers=token(basic)).status_code == 403
    assert (
        client.get(base.replace(str(pid), str(ids["project"])) + "?kind=novel").status_code == 403
    )
    assert client.get(base + f"/novel/{other_id}").status_code == 404
    assert client.get(base + f"?kind=chapter&parent_id={nid}").json()["items"][0]["name"] == "开头"
    page = client.get(base + f"/chapter/{cid}")
    assert page.json()["next_offset"] == 6000 and "no-store" in page.headers["cache-control"]
    assert client.get(base + f"/chapter/{cid}?offset=6000").json()["content"] == "正文" * 1000
    chat = client.get(base + f"/conversation/{chat_id}")
    assert "用户请求" in chat.text and "private-metadata" not in chat.text
    assert client.put(base + f"/chapter/{cid}", json={"content": "bad"}).status_code == 405
    log = client.get(ROOT + "/audit?action=admin.project").json()
    assert log["total"] == 4 and "用户请求" not in str(log)
    assert sum(row["read_id"] == str(cid) for row in log["items"]) == 2
    message = chat.json()["messages"][0]["id"]
    extra = url + "/" + review + f"/messages/{chat_id}/{message}"
    assert client.get(extra + "?offset=2").json()["content"] == "请求"
    assert client.get(extra.replace(str(chat_id), str(other_id))).status_code == 404
    other_review = url + "/" + client.post(url, json={"reason": "独立审查"}).json()["review_id"]
    assert client.post(other_review + "/close", headers=token(basic)).status_code == 403
    assert client.post(other_review + "/close").json()["closed"] is True
    assert client.get(other_review + "/items?kind=novel").status_code == 403
    assert client.get(base + "?kind=novel").status_code == 200
    with sessions() as db:
        assert not db.scalar(
            select(Membership.id).where(
                Membership.project_id == pid, Membership.user_id == ids["user"]
            )
        )
        db.get(AuditLog, uuid.UUID(review)).created_at = datetime.now(UTC) - timedelta(minutes=16)
        db.commit()
    assert client.get(base + "?kind=novel").status_code == 403
    new = client.post(url, json={"reason": "复查"}).json()["review_id"]
    with sessions() as db:
        db.get(Project, pid).deleted_at = datetime.now(UTC)
        db.commit()
    assert client.get(url + "/" + new + "/items?kind=novel").status_code == 403


def test_review_media_only_serves_bound_outputs(studio, monkeypatch):  # noqa: F811
    import io
    from contextlib import closing

    from app.storage import cas

    client, sessions, ids, _, normal = setup(studio)
    pid = ids["other"]
    with sessions() as db:
        blob = Blob(hash="b" * 64, storage_uri="internal", mime="image/png", size_bytes=6)
        job = GenerationJob(
            project_id=pid,
            target_type="creation",
            target_id=uuid.uuid4(),
            provider="test",
            created_by=normal,
            status="succeeded",
        )
        db.add_all([job, blob])
        db.flush()
        output = Generation(
            project_id=pid,
            job_id=job.id,
            target_id=job.target_id,
            provider="test",
            output_blob_hash=blob.hash,
            prompt_snapshot="预览说明",
        )
        db.add(output)
        db.flush()
        gid = output.id
        db.commit()
    monkeypatch.setattr(
        cas, "open_range", lambda b, s, length: closing(io.BytesIO(b"abcdef"[s : s + length]))
    )
    base = ROOT + f"/projects/{pid}/reviews"
    base += "/" + client.post(base, json={"reason": "核对生成"}).json()["review_id"]
    assert client.get(base + "/items?kind=generation").json()["items"][0]["id"] == str(gid)
    assert client.get(base + "/items/generation/" + str(gid)).json()["content"] == "预览说明"
    media = base + "/media/generation/" + str(gid)
    result = client.get(media, headers={"Range": "bytes=2-3"})
    assert result.status_code == 206 and result.content == b"cd"
    assert "no-store" in result.headers["cache-control"] and "etag" not in result.headers
    with sessions() as db:
        db.get(Generation, gid).project_id = ids["project"]
        db.commit()
    assert client.get(media).status_code == 404
