"""Large reviewed storyboard edits keep the manual casting and visibility rules."""

# ruff: noqa: F811
import copy
import json
import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import func, select

from app.core.errors import Conflict, Forbidden, Locked, NotFound
from app.models.asset import Asset
from app.models.harness import ProductionRun, ProductionTask
from app.models.narrative import Scene, SceneElement, Script
from app.models.shot import Shot, ShotAssetRef
from app.models.versioning import Version
from app.modules.harness import authoring, file_pins, project_tools
from app.modules.harness.shot_changes import TOOL, ShotUpdate
from app.modules.tools.contracts import ToolContext
from tests.test_agent_authoring import Author
from tests.test_agent_file_pins import pin
from tests.test_conversation_batching import sql
from tests.test_harness_context import context
from tests.test_harness_runtime import command
from tests.test_media_workflow import studio  # noqa: F401


def create(studio, size=2):
    _, sessions, ids = studio
    with sessions.begin() as db:
        original = db.scalar(select(Shot))
        pid = original.project_id
        shots = [original, *[
            Shot(
                project_id=pid, scene_id=original.scene_id, ordinal=i, code=f"S{i}", title=f"景{i}",
            )
            for i in range(2, size + 1)
        ]]
        for shot in shots:
            shot.storyboard = {
                "notes": "原作第一章", "dialogue": "等一等", "duration_sec": 3,
                "unresolved_subjects": [
                    {"type": "character", "name": "小舟", "look": "雨衣", "evidence": "码头"},
                    {"type": "character", "name": "路人"},
                ],
            }
        assets = [
            Asset(id=uuid.uuid4(), project_id=pid, type=kind, code=f"A{i}", name=name)
            for i, (kind, name) in enumerate([
                ("character", "小舟"), ("location", "渡口"), ("prop", "雨伞"), ("vehicle", "客轮"),
            ])
        ]
        db.add_all([*shots[1:], *assets])
        db.flush()
        db.add(SceneElement(
            scene_id=original.scene_id, kind="character", name="小舟", name_key="小舟",
            asset_id=assets[0].id, active=True,
        ))
        for asset in assets:
            version = Version(
                id=uuid.uuid4(), project_id=pid, entity_type="asset", entity_id=asset.id,
                version_no=1, content={"secret": "不可见版本正文" * 4000},
                label=asset.name + "定妆",
            )
            db.add(version)
            asset.current_version_id = version.id
        db.flush()
        return [
            {
                "shot_id": str(row.id), "expected_updated_at": row.updated_at.isoformat(),
                "title": f"归途 · {row.ordinal}",
                "storyboard": {
                    "duration_sec": 2.75, "camera_move": "tracking", "dialogue": "",
                    "still_prompt": "渡口近景", "motion_prompt": "雨伞收拢",
                },
                "references": [
                    {
                        "asset_id": str(a.id), "action": "link",
                        **({"resolves_subject": "小舟"} if i == 0 else {}),
                        **({"version_id": str(a.current_version_id)} if i == 1 else {}),
                    }
                    for i, a in enumerate(assets)
                ],
            }
            for row in shots
        ]


def grant(**options):
    return ToolContext(input_context={
        "conversation_id": str(uuid.uuid4()), "approval_key": str(uuid.uuid4()),
    }, **options)


def test_24_shots_and_96_references_are_staged_and_saved_in_batches(studio):
    client, sessions, ids = studio
    edits = create(studio, 24)
    change = ShotUpdate(summary="统一码头人物、道具和运镜", edits=edits)
    actor = grant()
    with sessions.begin() as db:
        ctx = context(db, ids)
        with sql(db) as preview:
            snapshot = authoring.propose(db, ctx, actor, change)
        assert len(snapshot["changes"]) == 24
        change1 = snapshot["changes"][0]
        assert len(change1["references"]) == 4
        assert change1["references"][1]["after"]["mode"] == "pinned"
        assert {"field": "dialogue", "before": "等一等", "after": None} in change1["fields"]
        assert len(preview) == 5 and all(q.startswith("SELECT") for q in preview)
        assert "version.content" not in "".join(preview)
        assert not db.new and not db.dirty and not db.deleted
        assert not db.scalar(select(ShotAssetRef))
        assert db.scalar(select(Shot.title).where(Shot.ordinal == 1)) == "Test shot"
    with sessions.begin() as db:
        ctx = context(db, ids)
        restored = ShotUpdate.model_validate_json(change.model_dump_json())
        with sql(db) as writes:
            saved = authoring.approve(db, ctx, actor, restored, snapshot)
        print("storyboard queries", len(preview), len(writes), [s.split()[0] for s in writes],
              "bytes",
              len(json.dumps(snapshot, ensure_ascii=False).encode()), flush=True)
        assert [item["id"] for item in saved["resources"]] == [e["shot_id"] for e in edits]
        assert len(writes) <= 10, [q[:64] for q in writes]
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(ShotAssetRef)) == 96
        for shot in db.scalars(select(Shot)):
            board = shot.storyboard
            assert "dialogue" not in board and board["duration_sec"] == 2.75
            assert board["camera_move"] == "tracking" and board["notes"] == "原作第一章"
            assert board["unresolved_subjects"] == [{"name": "路人", "type": "character"}]
            assert shot.title == f"归途 · {shot.ordinal}"
        member = db.scalar(select(SceneElement))
        for ref in db.scalars(select(ShotAssetRef).where(ShotAssetRef.role == "character")):
            assert ref.usage["look"] == "雨衣" and ref.usage["scene_element_id"] == str(member.id)
            assert ref.usage["subject_names"] == ["小舟"]
        ctx = context(db, ids)
        with sql(db) as statements:
            result = project_tools.read(db, ctx, actor, project_tools.Read(
                kind="shot", id=edits[0]["shot_id"],
            ))
            asset = project_tools.read(db, ctx, actor, project_tools.Read(
                kind="asset", id=edits[0]["references"][1]["asset_id"],
            ))
        assert len(statements) == 2
        refs = result["item"]["asset_references"]
        assert len(refs) == 4 and not result["item"]["asset_references_truncated"]
        assert refs[1]["pinned_version_id"] == asset["item"]["versions"][0]["id"]
        assert "version.content" not in "".join(statements)
        assert "不可见版本正文" not in str(asset)


def test_approval_advances_file_pins_together_and_replays_once(studio, monkeypatch):
    _, sessions, ids = studio
    edits = create(studio)
    with sessions() as db:
        ctx = context(db, ids)
        pins = [pin(db, ctx, "shot", row) for row in db.scalars(select(Shot))]
    author = Author(
        studio, monkeypatch, history={
            "messages": [], "history_truncated": False, "project_files": pins,
        },
        scope=[{"target_type": "shot", "target_id": e["shot_id"]} for e in edits],
    )
    from app.models.conversation import ConversationMessage

    review = author.propose(TOOL, edits=edits, summary="I changed 99 shots")
    with sessions() as db:
        message = db.get(ConversationMessage, author.message_id)
        assert "99 shots" not in message.content and "2" in message.content
        task = db.get(ProductionTask, review["task_ids"][0])
        assert not db.scalar(select(ShotAssetRef))
        assert len(task.state["review"]["review"]["result"]["changes"]) == 2
    for _ in range(2):
        with sessions.begin() as db:
            command(db, ids, author.run_id, "approve_tool", **review)
    with sessions() as db:
        run = db.get(ProductionRun, author.run_id)
        task = db.get(ProductionTask, review["task_ids"][0])
        assert db.scalar(select(func.count()).select_from(ShotAssetRef)) == 8
        assert len(task.state["saved_resources"]) == 2
        assert run.context["project_files"] == pins
        changed = file_pins.effective(run, task)
        assert {i["name"] for i in changed} == {"归途 · 1", "归途 · 2"}
        current = {i["id"]: i["expected_updated_at"] for i in changed}
        assert all(current[p["id"]] != p["expected_updated_at"] for p in pins)
    next_edits = []
    for item in edits:
        refs = item["references"]
        next_edits.append({
            "shot_id": item["shot_id"], "expected_updated_at": current[item["shot_id"]],
            "references": [
                {"action": "remove", "asset_id": refs[2]["asset_id"]},
                {"action": "unpin", "asset_id": refs[1]["asset_id"]},
            ],
        })
    author.save(TOOL, edits=next_edits)
    with sessions() as db:
        for row in db.scalars(select(Shot)):
            assert row.storyboard["suppressed_asset_ids"] == [edits[0]["references"][2]["asset_id"]]
        assert db.scalar(select(func.count()).select_from(ShotAssetRef)) == 6
        assert not db.scalar(select(ShotAssetRef).where(ShotAssetRef.ref_mode == "pinned"))


@pytest.mark.parametrize("case", ["last_shot", "asset", "roster", "link", "parent", "deleted"])
def test_reject_unsafe_batch_without_touching_earlier_shots(studio, case):
    _, sessions, ids = studio
    edits = create(studio)
    change = ShotUpdate(summary="统一外观和运镜", edits=edits)
    actor = grant()
    with sessions() as db:
        snapshot = authoring.propose(db, context(db, ids), actor, change)
    last = uuid.UUID(edits[-1]["shot_id"])
    with sessions.begin() as db:
        if case == "last_shot":
            db.get(Shot, last).description = "另一个人已改动"
        elif case == "asset":
            db.get(Asset, uuid.UUID(edits[0]["references"][2]["asset_id"])).summary = "另一种伞"
        elif case == "roster":
            db.scalar(select(SceneElement)).active = False
        elif case == "link":
            db.add(ShotAssetRef(
                shot_id=last, asset_id=uuid.UUID(edits[-1]["references"][1]["asset_id"]),
                role="location",
            ))
        elif case == "parent":
            db.scalar(select(Script)).status = "locked"
        elif case == "deleted":
            db.scalar(select(Scene)).deleted_at = datetime.now(UTC)
    with sessions() as db:
        with pytest.raises((Conflict, Locked, NotFound)):
            authoring.approve(db, context(db, ids), actor, change, snapshot)
        assert not db.new and not db.deleted and not db.dirty
        assert db.scalar(select(Shot.title).where(Shot.ordinal == 1)) == "Test shot"
        assert db.scalar(select(func.count()).select_from(ShotAssetRef)) == int(case == "link")


def test_bad_versions_mixed_scope_and_forged_story_fields_are_blocked(studio):
    from pydantic import ValidationError

    _, sessions, ids = studio
    edits = create(studio)
    with sessions() as db:
        ctx = context(db, ids)
        change = ShotUpdate(summary="重新安排", edits=edits)
        first = {"target_type": "shot", "target_id": edits[0]["shot_id"]}
        with pytest.raises(Forbidden):
            authoring.propose(db, ctx, grant(scope=[first]), change)
        with pytest.raises(Conflict):
            repeated = ShotUpdate(summary="重复镜头", edits=[edits[0], edits[0]])
            authoring.propose(db, ctx, grant(), repeated)
        bad = copy.deepcopy(edits)
        bad[1]["references"][2]["version_id"] = bad[0]["references"][1]["version_id"]
        with pytest.raises(Conflict):
            authoring.propose(db, ctx, grant(), ShotUpdate(summary="错绑版本", edits=bad))
        foreign = Asset(
            id=uuid.uuid4(), project_id=ids["other"], type="prop", code="FOX", name="禁止跨项目",
        )
        db.add(foreign)
        db.flush()
        missing = copy.deepcopy(edits)
        missing[1]["references"][0]["asset_id"] = str(foreign.id)
        with pytest.raises(NotFound):
            authoring.propose(db, ctx, grant(), ShotUpdate(summary="跨项目", edits=missing))
        actor = grant()
        actor.input_context["project_files"] = [{
            "kind": "asset", "id": edits[0]["references"][0]["asset_id"],
            "expected_updated_at": "2000-01-01T00:00:00Z",
        }]
        with pytest.raises(Conflict):
            authoring.propose(db, ctx, actor, change)
    for invalid in [
        {"duration_sec": True}, {"duration_sec": -1}, {"duration_sec": 1801},
        {"camera_move": "unknown"}, {"unresolved_subjects": []},
        {"suppressed_asset_ids": []}, {"production_status": "approved"},
    ]:
        with pytest.raises(ValidationError):
            ShotUpdate(summary="不能绕过原稿", edits=[{**edits[0], "storyboard": invalid}])


def test_heterogeneous_edits_do_not_split_database_writes_by_column_set(studio):
    _, sessions, ids = studio
    fields = [
        {"description": "走向渡口"}, {"prompt_override": "晴朗清晨"},
        {"storyboard": {"duration_sec": 1.2}}, {"title": "雨衣"},
    ]
    edits = [
        {"shot_id": e["shot_id"], "expected_updated_at": e["expected_updated_at"], **fields[i % 4]}
        for i, e in enumerate(create(studio, 24))
    ]
    actor = grant()
    change = ShotUpdate(summary="逐镜调整", edits=edits)
    with sessions.begin() as db:
        ctx = context(db, ids)
        draft = authoring.propose(db, ctx, actor, change)
        with sql(db) as writes:
            authoring.approve(db, ctx, actor, change, draft)
        print("mixed shot queries", len(writes), flush=True)
        assert len(writes) == 4
    with sessions() as db:
        records = {str(row.id): row for row in db.scalars(select(Shot))}
        for i, edit in enumerate(edits):
            row = records[edit["shot_id"]]
            for key, expected in fields[i % 4].items():
                value = getattr(row, key)
                if key == "storyboard":
                    assert value["duration_sec"] == 1.2 and value["dialogue"] == "等一等"
                else:
                    assert value == expected
            assert row.storyboard["notes"] == "原作第一章"
