"""Validated graph documents and immutable execution inputs; no asset copies."""

import copy
import hashlib
import json
import uuid
from collections import defaultdict, deque

from sqlalchemy import func, select, true

from app.core import audit
from app.core.errors import CapabilityUnsupported, Conflict, Forbidden, NotFound
from app.core.localization import msg
from app.models.asset import Asset
from app.models.canvas import Canvas, CanvasRevision, CanvasRun
from app.models.generation import Generation, GenerationJob
from app.models.shot import Shot
from app.modules.canvas.schemas import Document
from app.modules.generation import jobs
from app.modules.generation.schemas import ProviderConfigOut
from app.modules.generation.service import list_providers


def create_canvas(db, ctx, name, *, document=None):
    doc = document if document is not None else Document().model_dump()
    canvas = Canvas(
        project_id=ctx.project.id,
        name=name,
        revision=0,
        document=doc,
        created_by=ctx.user.id,
    )
    db.add(canvas)
    db.flush()
    db.add(CanvasRevision(
        canvas_id=canvas.id,
        revision=0,
        document={"name": canvas.name, **doc},
        created_by=ctx.user.id,
    ))
    return canvas


def get_canvas(db, project_id, canvas_id, lock=False):
    q = select(Canvas).where(Canvas.id == canvas_id, Canvas.project_id == project_id)
    if lock:
        q = q.with_for_update().execution_options(populate_existing=True)
    c = db.scalar(q)
    if not c:
        raise NotFound(msg('canvas.theCanvasDoesNotExist'))
    return c


def out(c):
    return {
        "id": c.id,
        "name": c.name,
        "revision": c.revision,
        "document": c.document,
        "updated_at": c.updated_at,
    }


def graph_order(document):
    nodes = {n["id"]: n for n in document["nodes"]}
    if len(nodes) != len(document["nodes"]):
        raise CapabilityUnsupported(msg('canvas.duplicateNodeNumbers'))
    seen = set()
    connections = set()
    degree = {k: 0 for k in nodes}
    children = {k: [] for k in nodes}
    for n in nodes.values():
        parent = n.get("parentId")
        if parent and (
            parent not in nodes
            or nodes[parent]["data"]["kind"] != "group"
            or parent == n["id"]
            or nodes[parent].get("parentId")
        ):
            raise CapabilityUnsupported(
                msg("canvas.groupingIsNotSupportedNestedGroupsAreNotCurrently")
            )
    for e in document["edges"]:
        a, b = e["source"], e["target"]
        key = (a, b, e["targetHandle"])
        if e["id"] in seen or key in connections:
            raise CapabilityUnsupported(msg('canvas.connectionDuplication'))
        seen.add(e["id"])
        connections.add(key)
        if a not in nodes or b not in nodes or a == b:
            raise CapabilityUnsupported(msg('canvas.theConnectionEndpointsAreInvalid'))
        source = nodes[a]["data"]
        target = nodes[b]["data"]
        if source["kind"] == "group" or target["kind"] != "generate":
            raise CapabilityUnsupported(msg('canvas.enterToConnectToTheGenerationNodeOnly'))
        expected = "prompt" if e["sourceHandle"] == "text" else "reference"
        if e["targetHandle"] != expected:
            raise CapabilityUnsupported(msg('canvas.theTextAndImagePortTypesDoNotMatch'))
        if e["sourceHandle"] == "image" and (
            source["kind"] == "text"
            or (source["kind"] == "generate" and source["generate"]["request_type"] != "image")
        ):
            raise CapabilityUnsupported(msg('canvas.thisNodeDoesNotOutputReferenceImages'))
        degree[b] += 1
        children[a].append(b)
    ready = deque(k for k, v in degree.items() if v == 0)
    result = []
    while ready:
        k = ready.popleft()
        result.append(k)
        for child in children[k]:
            degree[child] -= 1
            if degree[child] == 0:
                ready.append(child)
    if len(result) != len(nodes):
        raise CapabilityUnsupported(
            msg("canvas.thereAreCircularDependenciesPleaseRemoveTheConnectionsThat")
        )
    return result


def load_sources(db, project_id, ids):
    if not ids:
        return {}
    return {
        row.id: row for row in db.execute(
            select(Generation.id, Generation.output_type, Generation.output_blob_hash,
                   Generation.target_type, Generation.target_id)
            .where(
                Generation.project_id == project_id,
                Generation.output_blob_hash.is_not(None),
                Generation.id.in_(ids),
            )
        ) if row.output_blob_hash
    }


def resolve_many(db, project_id, nodes, strict=False):
    """Resolve all material targets/sources in at most three narrow queries."""
    ids = defaultdict(set)
    generations = set()
    for node in nodes:
        d = node["data"]
        if d["kind"] in ("text", "group") or not d.get("target_id"):
            continue
        kind = d["target_type"] if d["kind"] == "generate" else d["kind"]
        ids[kind].add(uuid.UUID(d["target_id"]))
        if d.get("generation_id"):
            generations.add(uuid.UUID(d["generation_id"]))
    targets = {}
    for kind, model, fields in [
        ("asset", Asset, (Asset.name, Asset.summary, Asset.representative_blob_hash)),
        ("shot", Shot, (Shot.title, Shot.description, Shot.selected_generation_id)),
    ]:
        if not ids[kind]:
            continue
        for row in db.execute(
            select(model.id, model.current_version_id, *fields).where(
                model.project_id == project_id, model.id.in_(ids[kind]), model.deleted_at.is_(None)
            )
        ):
            targets[kind, row.id] = row
            if kind == "shot" and row.selected_generation_id:
                generations.add(row.selected_generation_id)
    available = load_sources(db, project_id, generations)
    resolved = {}
    sources = {}
    for node in nodes:
        resolved[node["id"]] = _resolve(node, strict, targets, available, sources)
    return resolved, sources


def resolve(db, project_id, node, strict=False):
    return resolve_many(db, project_id, [node], strict)[0][node["id"]]


def _resolve(node, strict, targets, available, sources):
    d = node["data"]
    kind = d["kind"]
    result = {"text": d["text"], "blob_hash": None, "generation_id": None}
    if kind in ("text", "group"):
        return result
    target_id = d.get("target_id")
    if not target_id:
        if strict:
            raise CapabilityUnsupported(
                msg("canvas.nodeValueHasNotYetSelectedAnyCharactersOr", value=d["label"])
            )
        return result
    target_type = kind if kind in ("shot", "asset") else d["target_type"]
    target = targets.get((target_type, uuid.UUID(target_id)))
    if not target:
        raise NotFound(msg('generation.theTargetDoesNotExist'))
    result["text"] = "\n".join(
        filter(
            None,
            [
                d["text"],
                getattr(target, "name", None) or getattr(target, "title", None),
                getattr(target, "summary", None) or getattr(target, "description", None),
            ],
        )
    )
    result["version_id"] = str(target.current_version_id) if target.current_version_id else None
    generation_id = d.get("generation_id") or (
        str(target.selected_generation_id)
        if getattr(target, "selected_generation_id", None)
        else None
    )
    if generation_id:
        g = available.get(uuid.UUID(generation_id))
        if not g:
            raise NotFound(msg('generation.theMaterialIsNotFound'))
        sources[node["id"]] = g
        if g.target_type != target_type or g.target_id != target.id:
            raise CapabilityUnsupported(msg('canvas.thisCandidateDoesNotBelongToTheItemReferenced'))
        if g.output_type == "image":
            result.update(blob_hash=g.output_blob_hash, generation_id=str(g.id))
    elif kind == "asset":
        result["blob_hash"] = target.representative_blob_hash
    return result


def validate(db, project_id, document, strict=False):
    return inspect_document(db, project_id, document, strict)[0]


def inspect_document(db, project_id, document, strict=False, *, forbid_extra=False):
    data = Document.model_validate(
        document, extra="forbid" if forbid_extra else None
    ).model_dump(mode="json")
    if len(json.dumps(data, ensure_ascii=False)) > 4_000_000:
        raise CapabilityUnsupported(msg('canvas.theCanvasContentIsTooLargeSplitItIntoMultiple'))
    order = graph_order(data)
    connections = {(edge["source"], edge["target"]) for edge in data["edges"]}
    for n in data["nodes"]:
        aliases = set()
        for mention in n["data"].get("mentions", []):
            if (
                mention["alias"] in aliases
                or (mention["node_id"], n["id"]) not in connections
            ):
                raise CapabilityUnsupported(
                    msg("canvas.theIntelligentCitationMustCorrespondToAUniqueName")
                )
            aliases.add(mention["alias"])
    resolved, sources = resolve_many(db, project_id, data["nodes"], strict)
    return data, resolved, sources, order


def save(db, ctx, canvas_id, data):
    c = get_canvas(db, ctx.project.id, canvas_id, True)
    if c.revision != data.revision:
        raise Conflict(msg('canvas.theCanvasHasBeenModifiedInAnotherWindowReloadIt'))
    doc = validate(db, ctx.project.id, data.document.model_dump(mode="json"))
    return save_validated(db, ctx, c, data, doc)


def save_validated(db, ctx, c, data, doc):
    """The caller locked the current canvas and validated the whole graph."""
    if c.revision != data.revision:
        raise Conflict(msg("canvas.theCanvasHasBeenModifiedInAnotherWindowReloadIt"))
    if c.document == doc and c.name == data.name:
        return out(c)
    c.document = doc
    c.name = data.name
    c.revision += 1
    db.add(
        CanvasRevision(
            canvas_id=c.id,
            revision=c.revision,
            document={"name": c.name, **doc},
            created_by=ctx.user.id,
        )
    )
    audit.record(
        db,
        action="canvas.save",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="canvas",
        target_id=c.id,
        detail={"revision": c.revision},
    )
    db.flush()
    return out(c)


def _canvas_default_providers(db, ctx):
    defaults = {}
    available = set()
    for entry in list_providers(db, ctx.project.id, ctx.user.id):
        model = ProviderConfigOut.model_validate(entry)
        if (
            not model.enabled or model.kind != "generation"
            or model.config.get("hidden_from_catalog") or model.provider_name == "mock"
        ):
            continue
        modality = model.config.get("modality")
        # Older connections can carry their supported modalities in capabilities only.
        kinds = [modality] if modality else model.capabilities.get("modalities")
        if not kinds:
            kinds = ["image"] if model.provider_name == "gpt_image" else ["image", "video"]
        available.update(kinds)
        if model.config.get("is_default"):
            for kind in kinds:
                defaults.setdefault(kind, model.provider_name)
    for kind in ("image", "video"):
        if kind not in available:
            defaults[kind] = "mock"
    return defaults


def start_run(db, ctx, canvas_id, data):
    c = get_canvas(db, ctx.project.id, canvas_id, True)
    prior = db.scalar(
        select(CanvasRun).where(
            CanvasRun.canvas_id == c.id, CanvasRun.request_key == data.request_key
        )
    )
    if prior:
        if (
            prior.created_by != ctx.user.id
            or prior.revision != data.revision
            or prior.snapshot.get("target_node_id") != data.target_node_id
            or prior.snapshot.get("reuse_unchanged", False) != data.reuse_unchanged
        ):
            raise Conflict(msg('canvas.thisRuntimeRequestHasBeenUsedForOtherVersions'))
        return run_out(prior)
    run = prepare_run(db, ctx, c, data)
    record_run(db, ctx, run)
    return run_out(run)


def prepare_run(db, ctx, c, data):
    """Freeze the same inputs for a direct batch or a read-only chat proposal."""
    if c.revision != data.revision:
        raise Conflict(msg('canvas.saveAndReloadTheLatestCanvasBeforeRunningIt'))
    active = db.scalar(
        select(CanvasRun.id).where(
            CanvasRun.canvas_id == c.id,
            CanvasRun.status.in_(["running", "paused", "agent_running"]),
        )
    )
    if active:
        raise Conflict(msg('canvas.thisCanvasHasUnfinishedBatchesPleaseContinueOrCancel'))
    document = c.document
    if data.target_node_id:
        # Only the target and its upstream dependencies execute. Group containers
        # are retained for document validity, without pulling in sibling nodes.
        nodes = {n["id"]: n for n in document["nodes"]}
        target = nodes.get(data.target_node_id)
        if not target or target["data"]["kind"] != "generate":
            raise CapabilityUnsupported(
                msg("canvas.pleaseSelectTheGenerationNodeInTheCurrentCanvas")
            )
        included = {data.target_node_id}
        pending = [data.target_node_id]
        while pending:
            current = pending.pop()
            for edge in document["edges"]:
                if edge["target"] == current and edge["source"] not in included:
                    included.add(edge["source"])
                    pending.append(edge["source"])
        included.update(
            nodes[key]["parentId"] for key in list(included) if nodes[key].get("parentId")
        )
        document = {
            **document,
            "nodes": [n for n in document["nodes"] if n["id"] in included],
            "edges": [
                e for e in document["edges"] if e["source"] in included and e["target"] in included
            ],
        }
    doc, frozen, _, ordered = inspect_document(db, ctx.project.id, document, True)
    if not any(n["data"]["kind"] == "generate" for n in doc["nodes"]):
        raise CapabilityUnsupported(msg('canvas.addAGenerationNodeFirst'))
    by_id = {n["id"]: n for n in doc["nodes"]}
    incoming = defaultdict(list)
    for e in doc["edges"]:
        incoming[e["target"]].append(e)
        source = by_id[e["source"]]
        if (
            e["sourceHandle"] == "image"
            and source["data"]["kind"] != "generate"
            and not frozen[e["source"]]["blob_hash"]
        ):
            raise CapabilityUnsupported(msg('canvas.theReferenceNodeHasNoImagesPleaseSelectAn'))
    from app.modules.identity.preferences import read as read_preferences
    from app.modules.skill.schemas import SkillUse
    from app.modules.skill.service import compose_documents, version_batches
    defaults = None
    choices = {}
    project_guidance = read_preferences(ctx.project).generation_guidance
    for node in doc["nodes"]:
        if node["data"]["kind"] == "generate":
            generation = node["data"]["generate"]
            if not generation["provider"]:
                # Freeze the actual default before deciding which outputs can be reused.
                if defaults is None:
                    defaults = _canvas_default_providers(db, ctx)
                generation["provider"] = defaults.get(generation["request_type"])
                if not generation["provider"]:
                    raise CapabilityUnsupported(
                        msg("canvas.selectAModelForTheCanvasNodeOrConfigure")
                    )
            choices[node["id"]] = [SkillUse(**s) for s in generation.get("skills", [])]
    batches = version_batches(db, ctx.project.id, choices.values(), actor_id=ctx.user.id)
    skill_snapshots = dict(zip(choices, batches, strict=True))
    for items in skill_snapshots.values():
        compose_documents(items, "")
    fingerprints, ancestors = {}, {}
    for key in ordered:
        parents = [e["source"] for e in incoming[key]]
        ancestors[key] = set(parents).union(*(ancestors[p] for p in parents))
        node = by_id[key]
        payload = {
            "data": node["data"],
            "resolved": frozen[key],
            "skills": skill_snapshots.get(key, []),
            "project_guidance": project_guidance,
            "inputs": [
                [e["sourceHandle"], e["targetHandle"], fingerprints[e["source"]]]
                for e in incoming[key]
            ],
        }
        fingerprints[key] = hashlib.sha256(
            json.dumps(payload, sort_keys=True, ensure_ascii=False).encode()
        ).hexdigest()
    steps = {n["id"]: {"status": "waiting", "attempt": 0} for n in doc["nodes"]}
    if data.reuse_unchanged:
        previous_runs = db.execute(
            select(
                CanvasRun.id,
                CanvasRun.steps,
                CanvasRun.snapshot["fingerprints"].label("fingerprints"),
            ).where(CanvasRun.canvas_id == c.id)
            .order_by(CanvasRun.created_at.desc(), CanvasRun.id).limit(20)
        ).all()
        candidate_ids = set()
        for old in previous_runs:
            for key, step in old.steps.items():
                if (
                    key in by_id and by_id[key]["data"]["kind"] == "generate"
                    and step.get("status") == "succeeded"
                    and (old.fingerprints or {}).get(key) == fingerprints[key]
                ):
                    try:
                        candidate_ids.add(uuid.UUID(step["output"]["generation_id"]))
                    except (KeyError, ValueError, TypeError, AttributeError):
                        continue
        reusable = load_sources(db, ctx.project.id, candidate_ids)
        for key in ordered:
            node = by_id[key]
            if node["data"]["kind"] != "generate" or key == data.target_node_id:
                continue
            for old in previous_runs:
                step = old.steps.get(key, {})
                if (
                    step.get("status") != "succeeded"
                    or (old.fingerprints or {}).get(key) != fingerprints[key]
                ):
                    continue
                # Prompt equality is insufficient after a stochastic upstream rerun.
                # A downstream cache hit must have consumed the exact outputs we reuse now.
                generated_ancestors = [
                    a for a in ancestors[key] if by_id[a]["data"]["kind"] == "generate"
                ]
                if any(
                    not steps[a].get("reused")
                    or steps[a].get("output", {}).get("generation_id")
                    != old.steps.get(a, {}).get("output", {}).get("generation_id")
                    for a in generated_ancestors
                ):
                    continue
                try:
                    result = reusable[uuid.UUID(step["output"]["generation_id"])]
                    if (
                        str(result.target_id) != node["data"]["target_id"]
                        or result.target_type != node["data"]["target_type"]
                    ):
                        continue
                except (KeyError, ValueError, TypeError, AttributeError):
                    continue
                steps[key] = {**copy.deepcopy(step), "reused": True, "reused_from": str(old.id)}
                break
    return CanvasRun(
        project_id=ctx.project.id,
        canvas_id=c.id,
        revision=c.revision,
        request_key=data.request_key,
        created_by=ctx.user.id,
        status="running",
        snapshot={
            **doc,
            "resolved": frozen,
            "skill_snapshots": skill_snapshots,
            "project_guidance": project_guidance,
            "target_node_id": data.target_node_id,
            "fingerprints": fingerprints,
            "reuse_unchanged": data.reuse_unchanged,
        },
        steps=steps,
    )


def record_run(db, ctx, run):
    db.add(run)
    db.flush()
    audit.record(
        db,
        action="canvas.run",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="canvas",
        target_id=run.canvas_id,
        detail={"run_id": str(run.id), "revision": run.revision},
    )


def run_page(db, ctx, canvas_id, offset, known=()):
    """One authorized query. Do not fetch the document or immutable run snapshots."""
    stamp = func.md5(func.concat(
        CanvasRun.id, ":", func.extract("epoch", CanvasRun.updated_at), ":", str(ctx.user.id)
    ))
    page = (
        select(
            CanvasRun.id.label("batch"), CanvasRun.created_at.label("started"),
            stamp.label("stamp"),
        )
        .where(CanvasRun.canvas_id == Canvas.id, CanvasRun.project_id == ctx.project.id)
        .order_by(CanvasRun.created_at.desc(), CanvasRun.id)
        .offset(offset).limit(20).correlate(Canvas).lateral()
    )
    changed = CanvasRun.id == page.c.batch
    if known:
        changed &= page.c.stamp.not_in(known)
    query = (
        select(
            page.c.batch, page.c.stamp,
            CanvasRun.id, CanvasRun.canvas_id, CanvasRun.revision, CanvasRun.status,
            CanvasRun.steps, CanvasRun.created_by, CanvasRun.error,
            CanvasRun.created_at, CanvasRun.updated_at,
            func.jsonb_build_object(
                "agent_run_id", CanvasRun.snapshot["agent_run_id"].astext,
                "conversation_id", CanvasRun.snapshot["conversation_id"].astext,
                "target_node_id", CanvasRun.snapshot["target_node_id"].astext,
            ).label("snapshot"),
        )
        .select_from(Canvas).outerjoin(page, true()).outerjoin(CanvasRun, changed)
        .where(Canvas.id == canvas_id, Canvas.project_id == ctx.project.id)
        .order_by(page.c.started.desc(), page.c.batch)
    )
    rows = db.execute(query).all()
    if not rows:
        raise NotFound(msg("canvas.theCanvasDoesNotExist"))
    return [
        {"stamp": row.stamp, **run_out(row, ctx.user.id)}
        if row.id else {"id": row.batch, "stamp": row.stamp, "unchanged": True}
        for row in rows if row.batch
    ]


def run_out(run, user_id=None):
    return {
        "id": run.id,
        "canvas_id": run.canvas_id,
        "revision": run.revision,
        "status": {
            "agent_running": "running", "agent_inactive": "paused"
        }.get(run.status, run.status),
        "inactive": run.status == "agent_inactive",
        "managed_in_chat": bool(run.snapshot.get("agent_run_id")),
        "conversation_id": (
            run.snapshot.get("conversation_id") if user_id == run.created_by else None
        ),
        "steps": run.steps,
        "target_node_id": run.snapshot.get("target_node_id"),
        "error": run.error,
        "created_at": run.created_at,
        "updated_at": run.updated_at,
    }


def control(db, ctx, canvas_id, run_id, action):
    get_canvas(db, ctx.project.id, canvas_id, True)
    r = db.scalar(
        select(CanvasRun)
        .where(CanvasRun.id == run_id, CanvasRun.canvas_id == canvas_id)
        .with_for_update()
    )
    if not r:
        raise NotFound(msg('canvas.theBatchDoesNotExist'))
    if r.snapshot.get("agent_run_id"):
        raise Conflict(msg("canvas.manageInChat"))
    allowed = {
        "pause": ("running",),
        "resume": ("paused",),
        "cancel": ("running", "paused", "failed"),
        "retry": ("failed",),
    }
    if r.status not in allowed[action]:
        raise Conflict(msg('canvas.batchStatusHasChangedPleaseRefreshThePageBefore'))
    if action in {"resume", "retry"} and ctx.user.id != r.created_by:
        raise Forbidden(msg("canvas.runOwnerOnly"))
    if action == "retry":
        from app.modules.generation.model_routing import retry_allowed

        other = db.scalar(
            select(CanvasRun.id).where(
                CanvasRun.canvas_id == canvas_id,
                CanvasRun.status.in_(["running", "paused", "agent_running"]),
            )
        )
        if other:
            raise Conflict(msg('canvas.thereAreAlreadyActiveBatchesPleaseCompleteOrCancelThem'))
        steps = copy.deepcopy(r.steps)
        failed = [s for s in steps.values() if s["status"] == "failed"]
        linked = {uuid.UUID(s["job_id"]) for s in failed if s.get("job_id")}
        if linked:
            existing = db.scalars(
                select(GenerationJob).where(
                    GenerationJob.id.in_(linked),
                    GenerationJob.project_id == r.project_id,
                    GenerationJob.created_by == r.created_by,
                )
            ).all()
            for job in existing:
                if job.status not in {"failed", "canceled"} or not retry_allowed(job):
                    raise Conflict(
                        msg("generation.theSubmissionStatusOfTheUpstreamIsUncertainAutomatic")
                    )
            if len(existing) != len(linked):
                raise NotFound(msg("generation.taskNotFound"))
        for step in failed:
            if step.get("job_id"):
                step["previous_jobs"] = [*step.get("previous_jobs", []), step["job_id"]]
                step["retry_job_id"] = step["job_id"]
            step.update(status="waiting", job_id=None, error=None)
        r.steps = steps
        r.error = None
    if action == "cancel":
        active = [
            uuid.UUID(step["job_id"]) for step in r.steps.values()
            if step["status"] != "succeeded" and step.get("job_id")
        ]
        if active:
            pending = db.scalars(
                select(GenerationJob)
                .where(
                    GenerationJob.id.in_(active),
                    GenerationJob.project_id == r.project_id,
                    GenerationJob.created_by == r.created_by,
                    GenerationJob.status.in_(jobs.ACTIVE),
                )
                .order_by(GenerationJob.id)
                .with_for_update()
                .execution_options(populate_existing=True)
            ).all()
            for job in pending:
                jobs.cancel_locked(db, ctx, None, job)
    r.waiting_job_ids = r.next_inspection_at = None
    r.status = {"pause": "paused", "resume": "running", "cancel": "canceled", "retry": "running"}[
        action
    ]
    audit.record(
        db,
        action=f"canvas.{action}",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type="canvas_run",
        target_id=r.id,
    )
    db.flush()
    return run_out(r)
