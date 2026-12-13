"""Private memory through the API, production decisions and the explicit review path."""

# ruff: noqa: F811
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from pydantic import ValidationError
from sqlalchemy import func, select

from app.core.security import create_access_token
from app.models.harness import AgentMemory, MemoryRequest, ProductionRun, ProductionTask
from app.models.identity import Membership, User
from app.modules.harness import kernel, memory, runtime, schemas, service
from tests.test_harness_context import context
from tests.test_harness_conversation import conversation, start
from tests.test_media_workflow import post_ok, studio  # noqa: F401


def command(**values):
    return {
        "action": "save",
        "request_key": str(uuid.uuid4()),
        "title": "主角",
        "content": "雨夜外套是墨绿色，银色扣子。",
        **values,
    }


def test_api_revisions_idempotency_ownership_and_forget(studio):
    client, sessions, ids = studio
    project = f"/api/v1/projects/{ids['project']}"
    url = f"{project}/production/memories"
    data = command()
    success = post_ok(client, url, data)
    assert post_ok(client, url, data) == success
    assert client.post(url, json={**data, "content": "另一条"}).status_code == 409
    assert client.post(url, json=command()).status_code == 409
    (saved,) = client.get(url).json()
    assert saved["revision"] == 1
    edited = command(id=saved["id"], expected_revision=1, content="新颜色", pinned=True)
    second = post_ok(client, url, edited)
    assert second["revision"] == 2
    assert post_ok(client, url, edited) == second
    assert client.post(url, json={**edited, "request_key": str(uuid.uuid4())}).status_code == 409
    with sessions() as db:
        other = User(
            username="second",
            email="second@example.com",
            password_hash="unused",
            display_name="Other",
        )
        db.add(other)
        db.flush()
        db.add(Membership(project_id=uuid.UUID(ids["project"]), user_id=other.id, role="admin"))
        db.commit()
        alternate = {"Authorization": "Bearer " + create_access_token(str(other.id))}
    assert client.get(url, headers=alternate).json() == []
    forget = {
        "action": "forget",
        "request_key": str(uuid.uuid4()),
        "id": saved["id"],
        "expected_revision": 2,
    }
    assert client.post(url, json=forget, headers=alternate).status_code == 404
    assert client.get(url.replace(ids["project"], str(ids["other"]))).status_code in {403, 404}
    assert post_ok(client, url, forget) == post_ok(client, url, forget)
    assert post_ok(client, url, data) == success
    assert client.get(url).json() == []
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(AgentMemory)) == 0
        assert db.scalar(select(func.count()).select_from(MemoryRequest)) == 3


def test_concurrent_replay_once_and_no_propagation_outside_work(studio):
    client, sessions, ids = studio
    project = f"/api/v1/projects/{ids['project']}"
    work = post_ok(client, project + "/works", {"title": "分镜一"})
    save = memory.Save(**command(work_id=work["id"]))

    def write(_):
        with sessions() as db:
            result = memory.mutate(db, context(db, ids), save)
            db.commit()
            return result["id"]

    with ThreadPoolExecutor(max_workers=4) as workers:
        assert len(set(workers.map(write, range(4)))) == 1
    url = project + "/production/memories"
    assert not client.get(url).json()
    assert len(client.get(url, params={"work_id": work["id"]}).json()) == 1
    with sessions() as db:
        item = conversation(db, ids)
        item.work_id = uuid.UUID(work["id"])
        _, run, _ = start(db, ids, item, agent_options={"profile": "extended"})
        assert run.policy["max_active_seconds"] == 7 * 86400
        assert run.policy["budget_points"] == 0 and "generate" not in run.policy["effects"]
        ticket = service.claim(db, run.id)
        packet = runtime.prepare(db, ticket)["packet"]
        assert packet["personal_memory"][0]["content"] == save.content
        disabled_chat = conversation(db, ids)
        disabled_chat.work_id = item.work_id
        _, disabled, _ = start(db, ids, disabled_chat, agent_options={"use_memory": False})
        assert not memory.recall(db, context(db, ids), disabled, "主角")
        assert (
            "personal_memory" not in runtime.prepare(db, service.claim(db, disabled.id))["packet"]
        )


def test_stale_decision_is_discarded_before_effect(studio):
    _, sessions, ids = studio
    with sessions() as db:
        ctx = context(db, ids)
        saved = memory.mutate(db, ctx, memory.Save(**command()))
        _, run, _ = start(db, ids, conversation(db, ids))
        ticket = service.claim(db, run.id)
        assert runtime.prepare(db, ticket)["packet"]["personal_memory"]
        db.commit()
        memory.mutate(
            db,
            ctx,
            memory.Forget(
                action="forget", request_key=uuid.uuid4(), id=saved["id"], expected_revision=1
            ),
        )
        db.commit()
        runtime.apply_action(db, ticket, schemas.FinishAction(kind="finish", message="过期"))
        db.commit()
        task = db.get(ProductionTask, uuid.UUID(ticket["task_id"]))
        assert task.status == "queued" and not task.result
        assert "personal_memory" not in runtime.prepare(db, service.claim(db, run.id))["packet"]


def test_agent_cannot_persist_its_own_preference(studio, monkeypatch):
    _, sessions, ids = studio
    seen = []

    def decide(config, packet, media):
        seen.append(packet.get("personal_memory"))
        if not packet["steps"]:
            return {
                "kind": "tool",
                "tool": "capabilities.discover",
                "arguments": {"names": ["memory.propose"]},
            }
        if len(packet["steps"]) == 1:
            return {
                "kind": "tool",
                "tool": "memory.propose",
                "arguments": {"title": "色彩", "content": "优先使用低饱和色"},
            }
        return {"kind": "finish", "message": "收到确认。"}

    monkeypatch.setitem(kernel._KERNELS, "mock", decide)
    with sessions() as db:
        chat = conversation(db, ids)
        message, run, _ = start(db, ids, chat, content="记住我的色彩偏好")
        db.commit()
        rid = run.id
        for _ in range(2):
            ticket = service.claim(db, rid)
            db.commit()
            runtime.execute(ticket, sessions)
        db.expire_all()
        assert run.status == "needs_attention", run.error
        assert not memory.listing(db, context(db, ids))
        (review,) = message.context["production"]["reviews"]
        assert review["arguments"]["content"] == "优先使用低饱和色"
        assert not service.claim(db, rid)
        _, continued, _ = start(
            db,
            ids,
            chat,
            ordinal=4,
            content="保存偏好",
            production={
                "action": "approve_tool",
                "run_id": rid,
                "expected_revision": run.revision,
                "task_ids": [review["task_id"]],
                "review_id": review["review_id"],
            },
        )
        assert continued.id == rid
        db.commit()
        ticket = service.claim(db, rid)
        db.commit()
        runtime.execute(ticket, sessions)
        db.expire_all()
        assert db.get(ProductionRun, rid).status == "succeeded"
        assert len(memory.listing(db, context(db, ids))) == 1
        assert seen[-1][0]["title"] == "色彩"
        another = conversation(db, ids)
        _, next_run, _ = start(db, ids, another)
        assert (
            memory.recall(db, context(db, ids), next_run, "色彩")[0]["content"]
            == "优先使用低饱和色"
        )


def test_credentials_and_empty_notes_are_rejected():
    for content in ("   ", "api_key: test-vault-secret", "password=test1234"):
        with pytest.raises(ValidationError):
            memory.Save(**command(content=content))


def test_recall_tracks_late_names_and_quoted_details_in_one_scoped_select(studio):
    from types import SimpleNamespace

    from app.modules.tools.contracts import ToolContext
    from tests.test_production_scaling import queries

    client, sessions, ids = studio
    url = f"/api/v1/projects/{ids['project']}/works"
    private = uuid.UUID(post_ok(client, url, {"title": "另一部片子"})["id"])
    text = "请先按照这个项目原来的拍摄要求继续整理已完成的部分，"
    with sessions() as db:
        ctx = context(db, ids)
        run = SimpleNamespace(
            conversation_id=uuid.uuid4(), context={"use_memory": True},
            project_id=ctx.project.id, created_by=ctx.user.id, work_id=None,
        )

        def remember(title, content, **overrides):
            values = {"project_id": ctx.project.id, "created_by": ctx.user.id, **overrides}
            row = AgentMemory(title=title, content=content, **values)
            db.add(row)
            return row

        focus = remember("归港音效", "远处有两声汽笛，混响逐渐减弱。")
        detail = remember("舞美", "北堤茶棚的遮阳篷是蓝布。")
        pinned = remember("全项目要求", "只用环境光", pinned=True)
        fixed = remember("排练版本", "保留脚步")
        remember("归港音效", "别人的北堤茶棚", created_by=uuid.uuid4(), pinned=True)
        remember("归港音效", "其他作品的北堤茶棚", work_id=private, pinned=True)
        for index in range(95):
            remember(f"镜头 {index}", text)
        db.flush()
        # Only the end of the brief names the subject. Ninety-five notes match
        # the same opening words, including many incidental Chinese bigrams.
        brief = text * 220 + "用归港音效，记得我对「北堤茶棚」的要求。"
        assert 5000 < len(brief) <= 8000
        with queries(db) as statements:
            found = memory.recall(db, ctx, run, brief, selected=[str(fixed.id)])
        names = [row["title"] for row in found]
        print("Long brief", len(brief), "chars", len(statements), "SELECTs. Top", names[:4])
        assert len(statements) == 1 and len(found) == memory.MAX_RECALL
        assert names[:2] == [pinned.title, fixed.title]
        assert [n["id"] for n in found[2:4]] == [str(focus.id), str(detail.id)]
        assert not any("别人" in n["content"] or "其他作品" in n["content"] for n in found)
        tool = ToolContext(input_context={"conversation_id": str(run.conversation_id),
                                          "use_memory": True})
        with queries(db) as searches:
            result = memory.search(db, ctx, tool, memory.Search(query=text + "问「北堤茶棚」"))
        assert result["matches"][0] == str(detail.id) and len(searches) == 1
        assert "content" not in searches[0].split("FROM")[0]
        assert "蓝布" not in str(result)


def test_long_memory_queries_keep_both_ends_and_fixed_expression_bounds():
    terms = memory._terms("First " + " ".join(f"term{i}" for i in range(800)) + " Last")
    assert terms[0] == "first" and terms[-1] == "last" and len(terms) == 12
    assert memory._phrases('「宁静」《北堤》“音色” "night train" 「宁静」') == [
        "宁静", "北堤", "音色", "night train",
    ]
    assert memory._phrases("「abc\ndef」") == []
