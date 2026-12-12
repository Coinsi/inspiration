"""Full chat tool cost includes scope resolution, readable media and editable pins."""

# ruff: noqa: F811
import copy
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

import pytest
from sqlalchemy import func, select

from app.models.generation import Generation
from app.models.timeline import Timeline
from app.modules.timeline.library_sources import attach_versions
from app.modules.tools.invocation import invoke
from app.storage import cas
from tests.test_engineering_graph_batch import queries
from tests.test_harness_editing_tools import context, ctx, png, sound, source, tools, work  # noqa: F401
from tests.test_media_workflow import post_ok, studio  # noqa: F401


@pytest.mark.parametrize("mode", ["image", "sequence"])
def test_compose_batches_sources_and_rechecks_every_use(studio, monkeypatch, mode):
    _, sessions, ids = studio
    wid = work(studio)
    # Different version IDs can share a blob. The source and target checks
    # must still be made for each. Reading the bytes only needs to happen once.
    refs = [
        source(sessions, ids, png((90, 100, i % 4, 255)), library=bool(i % 2))
        for i in range(24)
    ]
    if mode == "image":
        recipe = dict(
            mode=mode, width=64, height=64,
            layers=[{"source": ref, "mask": refs[0]} for ref in refs],
        )
    else:
        recipe = dict(mode=mode, clips=[
            {"source": ref, "duration_ms": 1000} for ref in refs * 2
        ])
    args = dict(work_id=wid, base_revision=0, title="回到港口", recipe=recipe)
    task = context(wid)
    opened = Counter()
    original = cas.open_range

    def counted(blob, *bounds, **kw):
        opened[blob.hash] += 1
        return original(blob, *bounds, **kw)

    monkeypatch.setattr(cas, "open_range", counted)
    totals = {}
    with sessions.begin() as db:
        actor = ctx(db, ids)
        with queries(db, totals, "propose"):
            result = invoke(db, actor, task, "engineering.compose", args)
        assert result.status == "succeeded", result.model_dump()
        candidate = result.data["change_id"]
    first = sum(opened.values())
    with sessions.begin() as db:
        actor = ctx(db, ids)
        with queries(db, totals, "retry"):
            result = invoke(db, actor, task, "engineering.compose", args)
        assert result.status == "succeeded", result.model_dump()
        assert result.data["change_id"] == candidate
        assert db.scalar(select(func.count()).select_from(Generation)) == (
            24 if mode == "sequence" else 12
        )
    print(f"{mode} 24 sources 48 uses, {first} file probes, SQL {totals}")
    assert first == 4 and all(v == 2 for v in opened.values())
    assert totals["propose"] <= 56 and totals["retry"] <= 26

    with sessions.begin() as db:
        conflict = copy.deepcopy(args)
        last = conflict["recipe"]["layers" if mode == "image" else "clips"][-1]
        last["source"] = {**refs[0], "expected_blob_hash": refs[1]["expected_blob_hash"]}
        result = invoke(db, ctx(db, ids), context(wid), "engineering.compose", conflict)
        assert result.status == "failed"


def test_duplicate_audio_trim_and_conflicting_masks_are_not_cached_as_valid(studio, monkeypatch):
    _, sessions, ids = studio
    wid = work(studio)
    audio = source(sessions, ids, sound(), "audio", library=True, duration_ms=2000)
    picture = source(sessions, ids, png("red"), library=True)
    recipe = dict(
        mode="sequence",
        clips=[{"source": picture, "duration_ms": 2000}],
        audio=[
            {"source": audio, "duration_ms": 1000},
            {"source": audio, "start_ms": 1000, "source_start_ms": 1001, "duration_ms": 1000},
        ],
    )
    args = dict(work_id=wid, base_revision=0, title="同一段音频使用两次", recipe=recipe)
    with sessions.begin() as db:
        actor = ctx(db, ids)
        result = invoke(db, actor, context(wid), "engineering.compose", args)
        assert result.status == "failed"
        assert not db.scalar(select(func.count()).select_from(Timeline))
        assert not db.scalar(select(func.count()).select_from(Generation))
        monkeypatch.setattr(cas, "open_range", lambda *_: pytest.fail("Over-limit file read"))
        args["recipe"] = dict(
            mode="audio",
            tracks=[{"clips": [{"source": audio, "duration_ms": 250}] * 33}] * 2,
        )
        assert invoke(db, actor, context(wid), "engineering.compose", args).status == "failed"


def test_reverse_order_concurrent_library_imports_reuse_each_version(studio):
    client, sessions, ids = studio
    timeline = post_ok(client, f"/api/v1/projects/{ids['project']}/timelines", {"name": "双人剪辑"})
    versions = [source(sessions, ids, png(color), library=True) for color in ("black", "white")]

    def attach(items):
        with sessions.begin() as db:
            actor = ctx(db, ids)
            expected = {uuid.UUID(r["id"]): r["expected_blob_hash"] for r in items}
            return attach_versions(db, actor, uuid.UUID(timeline["id"]), expected)

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, other = pool.map(attach, [versions, list(reversed(versions))])
    assert first == other and len(first) == 2
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(Generation)) == 2
