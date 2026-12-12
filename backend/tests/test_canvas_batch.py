"""Query bounds for the largest supported canvas and its versioned skills."""

# ruff: noqa: F811
import uuid

import pytest
from sqlalchemy import event

from app.core.errors import Conflict, NotFound
from app.models.asset import Asset
from app.models.shot import Shot
from app.models.skill import CreativeSkill, CreativeSkillVersion
from app.modules.canvas.service import inspect_document
from app.modules.skill.schemas import SkillUse
from app.modules.skill.service import version_batches
from tests.test_canvas import node
from tests.test_media_workflow import studio  # noqa: F401


def test_large_document_and_immutable_skill_pins_use_bounded_queries(studio):
    _, sessions, ids = studio
    project = uuid.UUID(ids["project"])
    with sessions() as db:
        scene = db.get(Shot, uuid.UUID(ids["shot"])).scene_id
        assets = [
            Asset(project_id=project, code=f"A-{i}", name=f"人物{i}", type="character")
            for i in range(250)
        ]
        shots = [
            Shot(project_id=project, scene_id=scene, ordinal=i + 2, code=f"T-{i}", title=f"镜头{i}")
            for i in range(250)
        ]
        skill = CreativeSkill(
            project_id=project, name="Test", revision=2, document={}, created_by=ids["user"]
        )
        db.add_all([*assets, *shots, skill])
        db.flush()
        db.add_all(
            CreativeSkillVersion(
                skill_id=skill.id,
                revision=i,
                created_by=ids["user"],
                document={"instructions": str(i)},
            )
            for i in [1, 2]
        )
        db.flush()
        nodes = [node(f"asset{i}", "asset", str(asset.id)) for i, asset in enumerate(assets)] + [
            node(f"shot{i}", "shot", str(shot.id)) for i, shot in enumerate(shots)
        ]
        choices = [[SkillUse(id=skill.id, revision=1 + i % 2)] for i in range(len(nodes))]
        db.expunge_all()
        queries = []
        event.listen(db.connection(), "before_cursor_execute", lambda *a: queries.append(a[2]))
        _, resolved, _, order = inspect_document(db, project, {"nodes": nodes}, True)
        assert len(resolved) == len(order) == 500
        assert len(queries) == 2
        assert "人物249" in resolved["asset249"]["text"]
        assert "镜头249" in resolved["shot249"]["text"]
        snapshots = version_batches(db, project, choices)
        assert len(queries) == 3
        assert snapshots[0][0]["instructions"] == "1"
        assert snapshots[-1][0]["instructions"] == "2"
        with pytest.raises(Conflict):
            version_batches(db, project, [[*choices[0], *choices[1]]])
        with pytest.raises(NotFound):
            version_batches(db, ids["other"], choices)
        with pytest.raises(NotFound):
            inspect_document(db, ids["other"], {"nodes": nodes}, True)
