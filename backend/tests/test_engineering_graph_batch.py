"""Repeated clips and shared leaves must not cost one round trip per use."""

# ruff: noqa: F811
import uuid
from contextlib import contextmanager
from datetime import UTC, datetime

import pytest
from sqlalchemy import event, func, select

from app.core.errors import Conflict, Forbidden, NotFound
from app.models.engineering import EngineeringDocumentRevision, EngineeringResource
from app.models.generation import Generation, GenerationJob
from app.models.library import LibraryMedia, MediaVersion
from app.models.shot import Shot
from app.modules.engineering import documents, schemas, service
from app.modules.harness.job_authorization import _engineering_sources
from tests.test_engineering import setup
from tests.test_harness_context import context
from tests.test_media_workflow import studio  # noqa: F401


@contextmanager
def queries(db, totals, key):
    sql = []

    def record(_conn, _cursor, statement, *_):
        sql.append(statement)

    connection = db.connection()
    event.listen(connection, "before_cursor_execute", record)
    try:
        yield sql
    finally:
        event.remove(connection, "before_cursor_execute", record)
        totals[key] = len(sql)


def seed(studio, count):
    _, sessions, ids, _, wid, source = setup(studio)
    with sessions.begin() as db:
        job = GenerationJob(
            project_id=uuid.UUID(ids["project"]), target_id=uuid.UUID(ids["shot"]),
            provider="mock", status="succeeded",
        )
        db.add(job)
        db.flush()
        commands, clips = [], []
        for i in range(count):
            if i % 2:
                kind = "generation"
                item = Generation(
                    id=uuid.uuid4(), project_id=job.project_id, job_id=job.id,
                    target_id=job.target_id, target_type="shot", provider="mock",
                    output_blob_hash="a" * 64, output_type="image",
                )
                clips.append({"generation_id": str(item.id), "blob_hash": item.output_blob_hash})
            else:
                kind = "library"
                item = MediaVersion(
                    id=uuid.uuid4(), media_id=uuid.UUID(source["media"]), ordinal=i + 2,
                    filename=f"岛屿 {i}.png", fingerprint=f"{i:064x}", size_bytes=12,
                    uploaded_bytes=12, status="ready", original_hash="a" * 64, media_type="image",
                )
            db.add(item)
            for j in range(2):
                commands.append(schemas.Add(
                    operation="resource.add", usage_id=uuid.uuid4(), source_kind=kind,
                    source_id=item.id, name=f"片段 {i} 版本 {j}",
                ))
        draft = schemas.Propose(base_revision=0, commands=commands, request_key=uuid.uuid4())
    return sessions, ids, uuid.UUID(wid), source, draft, clips


def render(work_id, change, clips):
    return {
        "engineering_work_id": str(work_id), "engineering_change_id": str(change["id"]),
        "operation": "render", "clips": clips, "options": {"visuals": clips * 2},
    }


def test_shared_resources_and_timeline_checks_are_batched(studio):
    sessions, ids, wid, _, draft, clips = seed(studio, 48)
    totals = {}
    with sessions.begin() as db:
        ctx = context(db, ids)
        with queries(db, totals, "propose"):
            change = service.propose(db, ctx, wid, draft)
        assert len(change["snapshot"]["resources"]) == 96
        assert db.scalar(select(func.count()).select_from(EngineeringResource)) == 48
        with queries(db, totals, "index") as sql:
            listing = documents.index(db, wid)
        assert len(listing) == 49 and "payload" not in sql[0] and "inputs" not in sql[0]
        pins = [row["revisions"][0] for row in listing if row["kind"] == "resource"]
        assert len(pins) == 48
        assert all(pin["media"]["blob_hash"] == "a" * 64 for pin in pins)
        assert all(pin["media"]["media_type"] == "image" for pin in pins)
        ref = change["snapshot"]["manifest_ref"]
        with queries(db, totals, "graph"):
            graph = documents.closure(db, wid, ref)
        assert len(graph) == 49 and graph[-1]["kind"] == "work.manifest"
        assert all(node["kind"] == "resource" for node in graph[:-1])
        with queries(db, totals, "authorize"):
            _engineering_sources(db, ctx, render(wid, change, clips))
        with queries(db, totals, "accept"):
            result = service.accept(
                db, ctx, wid, change["id"], schemas.Accept(fingerprint=change["fingerprint"])
            )
        assert result["status"] == "accepted"
        print("96 usages, 48 sources, 72 render items", totals)
        assert totals["index"] == 1
        assert totals["graph"] == 2
        assert totals["authorize"] <= 7
        assert totals["propose"] <= 25
        assert totals["accept"] <= 16


def test_graph_and_preview_reject_changed_or_revoked_nested_sources(studio):
    sessions, ids, wid, source, draft, clips = seed(studio, 4)
    with sessions.begin() as db:
        ctx = context(db, ids)
        change = service.propose(db, ctx, wid, draft)
        ref = change["snapshot"]["manifest_ref"]
        snapshot = render(wid, change, clips)
        with pytest.raises(NotFound):
            documents.closure(db, uuid.uuid4(), ref)
        # The same generation is already valid in another track and in the manifest.
        with pytest.raises(Conflict):
            tampered = render(wid, change, [*clips, {**clips[0], "blob_hash": "c" * 64}])
            _engineering_sources(db, ctx, tampered)
        shot = db.get(Shot, uuid.UUID(ids["shot"]))
        media = db.get(LibraryMedia, uuid.UUID(source["media"]))
        for row in (shot, media):
            row.deleted_at = datetime.now(UTC)
            db.flush()
            with pytest.raises((Forbidden, NotFound)):
                _engineering_sources(db, ctx, snapshot)
            row.deleted_at = None
            db.flush()
        graph = documents.closure(db, wid, ref)
        key = (uuid.UUID(graph[0]["id"]), graph[0]["revision"])
        leaf = db.get(EngineeringDocumentRevision, key)
        leaf.payload = {**leaf.payload, "blob_hash": "c" * 64}
        db.flush()
        with pytest.raises(Conflict):
            _engineering_sources(db, ctx, snapshot)


def test_shared_native_layers_keep_exact_read_contract_with_bounded_queries(studio):
    from app.modules.engineering import packages
    from tests.test_media_workflow import post_ok

    sessions, ids, wid, _, draft, _ = seed(studio, 8)
    destination = uuid.UUID(post_ok(
        studio[0], f"/api/v1/projects/{ids['project']}/works", {"title": "多图层恢复"}
    )["id"])
    totals = {}
    with sessions.begin() as db:
        ctx = context(db, ids)

        def accept(change):
            return service.accept(
                db, ctx, wid, change["id"], schemas.Accept(fingerprint=change["fingerprint"])
            )

        initial = accept(service.propose(db, ctx, wid, draft))
        source = next(iter(initial["snapshot"]["resource_roots"].values()))
        commands = [
            schemas.PutNativeDocument(
                operation="document.put", document_id=uuid.uuid4(), expected_revision=0,
                kind="image.document", title=f"画面 {i}",
                inputs={"hero": {"accepts": "resource", "target": source}},
                payload={
                    "canvas": {"width": 1920, "height": 1080},
                    "layers": [{"id": str(uuid.uuid4()), "name": "角色", "source": "hero"}],
                },
            )
            for i in range(64)
        ]
        with queries(db, totals, "create"):
            change = service.propose(db, ctx, wid, schemas.Propose(
                request_key=uuid.uuid4(), base_revision=1, commands=commands,
            ))
        assert len(change["read_preconditions"]) == 1
        assert change["read_preconditions"][0]["id"] == source["id"]
        accept(change)
        declared = []
        for command in commands:
            command.expected_revision = 1
            command.payload["canvas"]["width"] = 1080
            declared.append(schemas.ReadPrecondition(
                kind="document", id=command.document_id, revision=1,
            ))
        with queries(db, totals, "update"):
            saved = service.propose(db, ctx, wid, schemas.Propose(
                request_key=uuid.uuid4(), base_revision=2,
                commands=commands, read_preconditions=declared,
            ))
        reads = {r["id"]: r for r in saved["read_preconditions"]}
        assert len(reads) == 65
        assert reads[source["id"]]["origins"] == [
            "declared_dependency", "edited_document", "input_dependency"
        ]
        for item in commands:
            read = reads[str(item.document_id)]
            assert read["declared_revisions"] == [1]
            assert read["fixed_references"] == read["value"]
            assert read["value"][0]["revision"] == 1
        with queries(db, totals, "accept"):
            assert accept(saved)["committed_revision"] == 3
        package = packages.export(db, wid, saved["snapshot"])
        with queries(db, totals, "import"):
            imported = service.propose(db, ctx, destination, schemas.Propose(
                request_key=uuid.uuid4(), base_revision=0, commands=[schemas.ImportPackage(
                    operation="package.import", package=package,
                )],
            ))
        assert len(imported["snapshot"]["native_roots"]) == 64
        roundtrip = packages.export(db, destination, imported["snapshot"])
        images = [doc for doc in roundtrip["documents"] if doc["kind"] == "image.document"]
        assert len(images) == 64
        assert all(row["payload"]["canvas"]["width"] == 1080 for row in images)
        assert len({row["inputs"]["hero"]["target"]["id"] for row in images}) == 1
        print("64 documents sharing a resource", totals)
        assert totals["import"] <= 45
        assert totals["create"] <= 34
        assert totals["update"] <= 38
        assert totals["accept"] <= 19


def test_latest_previews_exclude_failed_retries_and_other_works(studio):
    from datetime import timedelta

    from app.models.engineering import EngineeringChange
    from app.modules.engineering import review

    sessions, ids, wid, _, draft, _ = seed(studio, 2)
    totals = {}
    with sessions.begin() as db:
        ctx = context(db, ids)
        candidate = service.propose(db, ctx, wid, draft)
        change = db.get(EngineeringChange, candidate["id"])
        start = datetime.now(UTC)
        roots = {str(i): {"id": str(uuid.uuid4()), "revision": 1} for i in range(32)}

        def job(key, status, offset, work_id=wid):
            row = GenerationJob(
                id=uuid.uuid4(), project_id=ctx.project.id, target_type="work",
                target_id=work_id, provider="local", status=status,
                created_at=start + timedelta(seconds=offset),
                input_snapshot={
                    "engineering_change_id": str(change.id), "engineering_work_id": str(work_id),
                    "engineering_output_id": key, "engineering_plan": {"private": "x" * 3000},
                },
            )
            db.add(row)
            return row

        # A row with no output and a primary timeline with a null output key
        # must both remain visible, without borrowing an older job's result.
        empty = job("empty", "succeeded", 0)
        primary = job(None, "running", 1)
        initial = {key: job(key, "succeeded", 0) for key in roots}
        latest = job("0", "failed", 1)
        job("1", "pending", 2)
        job("2", "failed", 3, uuid.uuid4())
        db.flush()
        change.preview_job_id = latest.id
        for key, row in initial.items():
            db.add(Generation(
                project_id=ctx.project.id, job_id=row.id, target_type="work", target_id=wid,
                provider="local", output_blob_hash="a" * 64, output_type="image",
                input_refs={"engineering_plan": {"root": roots[key], "executor": "preview_v1"}},
            ))
        # Adoption rows can be older than a genuine output. A later variant
        # must not replace the first output of the actual preview either.
        for offset, refs in ((-1, {"adoption_source_id": str(uuid.uuid4())}), (120, {})):
            db.add(Generation(
                project_id=ctx.project.id, job_id=initial["2"].id, target_type="work",
                target_id=wid, provider="local", output_blob_hash="a" * 64, output_type="image",
                input_refs=refs, created_at=start + timedelta(seconds=offset),
            ))
        db.flush()
        with queries(db, totals, "read"):
            result = review.details(db, ctx, change)
        assert result["preview"]["status"] == "failed"
        previews = {item["output_id"]: item for item in result["previews"]}
        assert len(previews) == 34 and "private" not in str(previews)
        assert previews[None]["job_id"] == str(primary.id)
        assert previews["empty"]["job_id"] == str(empty.id)
        assert previews["empty"]["blob_hash"] is None
        assert previews["1"]["status"] == "pending"
        assert previews["2"]["status"] == "succeeded"
        assert not previews["0"]["blob_hash"]
        with queries(db, totals, "pin"):
            snapshot = {"native_roots": roots}
            review.pin_native_artifacts(snapshot, review.latest_previews(db, ctx, change))
        assert set(snapshot["native_artifacts"]) == set(roots) - {"0", "1"}
        assert snapshot["native_artifacts"]["2"]["executor"] == "preview_v1"
        assert totals == {"read": 1, "pin": 1}


def test_pack_and_import_media_and_fixed_leaves_in_batches(studio):
    from app.modules.engineering import archives
    from app.modules.generation import media_engine
    from app.storage import cas
    from tests.test_media_workflow import post_ok

    client, _, _ = studio
    sessions, ids, wid, _, draft, _ = seed(studio, 24)

    def new_work(title):
        return uuid.UUID(post_ok(
            client, f"/api/v1/projects/{ids['project']}/works", {"title": title}
        )["id"])

    copy_id, restored_id = new_work("从引用导入"), new_work("从归档恢复")
    expected = set()
    with sessions.begin() as db:
        ctx = context(db, ids)
        for number, command in enumerate(draft.commands[::2]):
            blob = cas.put_bytes(db, media_engine.mock_image(number), "image/png")
            expected.add(blob.hash)
            if command.source_kind == "library":
                db.get(MediaVersion, command.source_id).original_hash = blob.hash
            else:
                db.get(Generation, command.source_id).output_blob_hash = blob.hash
        db.flush()
        snapshot = service.propose(db, ctx, wid, draft)["snapshot"]
    assert len(expected) == 24
    totals = {}
    with sessions() as db, queries(db, totals, "export"):
        path = archives.build(db, wid, snapshot)
    try:
        envelope = archives.inspect(path)
        assert {m["hash"] for m in envelope["media"]} == expected
        with sessions.begin() as db:
            ctx = context(db, ids)
            request = schemas.Propose(
                request_key=uuid.uuid4(), base_revision=0, commands=[schemas.ImportPackage(
                    operation="package.import", package=envelope["package"],
                )],
            )
            with queries(db, totals, "import"):
                result = service.propose(db, ctx, copy_id, request)
            assert {r["blob_hash"] for r in result["snapshot"]["resources"]} == expected
            key = uuid.uuid4()
            with queries(db, totals, "restore"):
                restored = archives.restore(db, ctx, restored_id, path, key)
            assert {r["blob_hash"] for r in restored["snapshot"]["resources"]} == expected
            assert restored["id"] == archives.restore(db, ctx, restored_id, path, key)["id"]
            assert db.scalar(select(func.count()).select_from(GenerationJob).where(
                GenerationJob.target_id == restored_id, GenerationJob.provider == "archive",
            )) == 24
        print("24 media archive and import statements", totals)
        assert totals["export"] <= 3
        assert totals["import"] <= 35
        assert totals["restore"] <= 45
    finally:
        path.unlink(missing_ok=True)
