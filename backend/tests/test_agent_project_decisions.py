"""Human decisions from a real conversation run, with intervening editor changes."""

# ruff: noqa: F811
import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import func, select

from app.core.errors import CapabilityUnsupported, Conflict, Forbidden
from app.models.conversation import ConversationMessage
from app.models.material import GeneratedMaterialState
from app.models.review import Annotation, Review, Revision
from app.models.shot import Shot
from app.models.timeline import Cut, Timeline, TimelineItem
from app.models.versioning import Baseline
from app.modules.harness import authoring
from app.modules.harness.project_decisions import AdoptMedia
from app.modules.tools.contracts import ToolContext
from tests.test_agent_authoring import Author
from tests.test_harness_context import context
from tests.test_harness_editing_tools import png, source
from tests.test_harness_runtime import command
from tests.test_media_workflow import studio  # noqa: F401


def adoption(author, image):
    with author.sessions() as db:
        shot = db.get(Shot, uuid.UUID(author.ids["shot"]))
        return {
            "target": {
                "kind": "shot",
                "id": str(shot.id),
                "expected_updated_at": shot.updated_at.isoformat(),
            },
            "generation_id": image["id"],
        }


def preview(db, author):
    msg = db.get(ConversationMessage, author.message_id)
    return msg.context["production"]["reviews"][0]["proposal"]


def failed_approval(db, author, control, error=Conflict):
    with pytest.raises(error):
        command(db, author.ids, author.run_id, "approve_tool", **control)
    db.rollback()


@pytest.mark.parametrize("change", ["updated", "trashed", "revoked"])
def test_approve_checks_both_ends_and_live_role(studio, monkeypatch, change):
    author = Author(studio, monkeypatch)
    a = source(author.sessions, author.ids, png("teal"))
    b = source(author.sessions, author.ids, png("navy"))
    author.save("project.adopt_media", **adoption(author, a))
    args = adoption(author, b)
    with author.sessions() as db:
        wrong = ToolContext(
            scope=[{"target_type": "shot", "target_id": str(uuid.uuid4())}],
            input_context={"conversation_id": str(uuid.uuid4())},
        )
        from app.models.harness import ProductionRun, ProductionTask
        from app.modules.harness.plan_contracts import task_context

        run = db.get(ProductionRun, author.run_id)
        run.context = {**run.context, "scope": wrong.scope}
        task = db.scalar(select(ProductionTask).where(ProductionTask.run_id == run.id))
        task.specification = {**task.specification, "scope": []}
        # Removing the last allowed target must not turn a delegated task into
        # a project-wide conversation.
        limited = task_context(run, task)
        assert not limited.scope
        with pytest.raises(Forbidden):
            authoring.propose(
                db, context(db, author.ids), limited, AdoptMedia(summary="采用", **args)
            )
        with pytest.raises(Forbidden):
            authoring.propose(
                db, context(db, author.ids), wrong, AdoptMedia(summary="采用", **args)
            )

    control = author.propose("project.adopt_media", **args)
    with author.sessions() as db:
        proposal = preview(db, author)
        assert proposal["previous"]["blob_hash"] == a["expected_blob_hash"]
        assert proposal["candidate"]["blob_hash"] == b["expected_blob_hash"]
        s = db.get(Shot, uuid.UUID(author.ids["shot"]))
        if change == "updated":
            s.title = "别的导演刚改过"
        elif change == "trashed":
            db.add(
                GeneratedMaterialState(
                    generation_id=uuid.UUID(b["id"]), deleted_at=datetime.now(UTC)
                )
            )
        else:
            context(db, author.ids).membership.role = "writer"
        db.commit()
    with author.sessions() as db:
        failed_approval(
            db, author, control, CapabilityUnsupported if change == "revoked" else Conflict
        )
        assert db.get(Shot, uuid.UUID(author.ids["shot"])).selected_generation_id == uuid.UUID(
            a["id"]
        )


def test_late_feedback_invalidates_review_before_one_durable_revision(studio, monkeypatch):
    author = Author(studio, monkeypatch)
    review, _ = author.save("project.request_review", shot_id=author.ids["shot"], comment="走查")
    args = {
        "review_id": review["id"],
        "expected_round_no": review["round_no"],
        "decision": "request_changes",
        "note": "把片头缩短两秒",
    }
    control = author.propose("project.decide_review", **args)
    with author.sessions() as db:
        proposal = preview(db, author)
        assert proposal["annotation_count"] == 1 and proposal["annotations"][0]["text"] == "走查"
        ident = uuid.UUID(review["id"])
        db.add(Annotation(review_id=ident, comment="刚才看到一个穿帮", timecode_ms=2450))
        db.commit()
        failed_approval(db, author, control)
        assert db.get(Review, ident).status == "pending"
        assert not db.scalar(select(Revision))
        command(db, author.ids, author.run_id, "reject_tool", **control)
        db.commit()
    (rejected,) = author.save("project.decide_review", **args)
    assert rejected["status"] == "rejected"
    with author.sessions() as db:
        (revision,) = db.scalars(select(Revision)).all()
        assert revision.note == args["note"] and revision.review_id == ident


def test_review_is_not_an_artist_permission_even_if_the_request_is_still_pending(
    studio, monkeypatch
):
    author = Author(studio, monkeypatch)
    (review,) = author.save("project.request_review", shot_id=author.ids["shot"])
    control = author.propose(
        "project.decide_review",
        review_id=review["id"],
        expected_round_no=1,
        decision="approve",
        note="通过",
    )
    with author.sessions() as db:
        context(db, author.ids).membership.role = "artist"
        db.commit()
    with author.sessions() as db:
        failed_approval(db, author, control, CapabilityUnsupported)
        assert db.get(Review, uuid.UUID(review["id"])).status == "pending"


@pytest.mark.parametrize("change", ["timeline", "shot", "revoked"])
def test_proposing_a_cut_never_freezes_a_newer_timeline_or_shot(studio, monkeypatch, change):
    author = Author(studio, monkeypatch)
    image = source(author.sessions, author.ids, png("teal"))
    (line,) = author.save(
        "project.create_timeline",
        name="海",
        clips=[{"generation_id": image["id"], "duration_ms": 4000}],
    )
    (cut,) = author.save("project.create_cut", name="粗剪", timeline_id=line["id"], kind="rough")
    with author.sessions() as db:
        # Older editors can attach a shot to a clip with an explicit take.
        key = uuid.UUID(author.ids["shot"])
        db.scalar(select(TimelineItem)).shot_id = key
        db.commit()
    control = author.propose(
        "project.finalize_cut", cut_id=cut["id"], expected_timeline_revision=line["revision"]
    )
    with author.sessions() as db:
        p = preview(db, author)
        assert p["duration_ms"] == 4000 and p["shots"] == 1 and p["tracks"]["items"] == 1
        assert db.scalar(select(func.count()).select_from(Baseline)) == 0
        if change == "timeline":
            db.get(Timeline, uuid.UUID(line["id"])).revision += 1
        elif change == "shot":
            db.get(Shot, key).current_version_id = uuid.uuid4()
        else:
            context(db, author.ids).membership.role = "artist"
        db.commit()
    with author.sessions() as db:
        failed_approval(
            db, author, control, CapabilityUnsupported if change == "revoked" else Conflict
        )
        assert not db.scalar(select(Baseline))
        assert db.get(Cut, uuid.UUID(cut["id"])).baseline_id is None
