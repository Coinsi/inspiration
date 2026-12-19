"""Review the exact provider inputs for a scene before queuing any work."""

from dataclasses import dataclass

from sqlalchemy import select

from app.core.errors import AppError, Conflict, NotFound
from app.core.localization import msg
from app.models.narrative import Scene
from app.models.shot import Shot
from app.modules.billing import wallet
from app.modules.generation import billing, schemas, service
from app.modules.narrative.tool_tasks import fingerprint


def selected_shots(db, ctx, scene_id, ids):
    scene = db.get(Scene, scene_id)
    if not scene or scene.project_id != ctx.project.id or scene.deleted_at:
        raise NotFound(msg("generation.theSceneDoesNotExist"))
    rows = db.scalars(
        select(Shot).where(
            Shot.id.in_(ids),
            Shot.project_id == ctx.project.id,
            Shot.scene_id == scene_id,
            Shot.deleted_at.is_(None),
        )
    )
    shots = {shot.id: shot for shot in rows}
    if shots.keys() != set(ids):
        raise NotFound(msg("generation.theSelectedShotHasChangedPleaseRefreshTheList"))
    return [shots[sid] for sid in ids]


def _references(plan):
    refs = plan.job.input_snapshot.get("references", [])
    caps = plan.caps
    exclusive = (
        caps
        and caps.exclusive_frame_references
        and any(ref["role"] in ("first_frame", "last_frame") for ref in refs)
    )
    names = {}
    skipped = []
    for asset in plan.inputs:
        name = asset["name"]
        image = next(iter(asset["hashes"]), None)
        if image and any(ref["blob_hash"] == image for ref in refs):
            names.setdefault(image, []).append(name)
            continue
        reason = "limit"
        if not image:
            reason = "missing"
        elif exclusive:
            reason = "exclusive"
        elif not caps or "reference" not in caps.features:
            reason = "unsupported"
        skipped.append({"name": name, "reason": reason})
    # Only expose hashes already approved for this project. Never send provider
    # snapshots, channel identifiers, private settings or storage paths.
    used = [
        {
            "blob_hash": ref["blob_hash"],
            "role": ref["role"],
            "names": names.get(ref["blob_hash"], []),
        }
        for ref in refs
    ]
    return used, skipped


@dataclass
class ReviewedBatch:
    response: dict
    plans: dict


def review(db, ctx, scene_id, data, shots):
    """No generation, quota writes or wallet reservations during review."""
    plans = {}
    items = []
    keys = []
    estimated = reserved = 0
    payment = wallet.payment_required(db)
    for shot in shots:
        item = {"shot_id": shot.id, "title": shot.title or shot.code, "ordinal": shot.ordinal}
        items.append(item)
        try:
            request = schemas.GenerateIn(provider=data.provider, request_type=data.media_type)
            plan = service.plan_submission(db, ctx, "shot", shot.id, request, reuse_shot=True)
            job = plan.job
            units = 0 if plan.reused else wallet.points_to_units(job.estimated_cost)
            charge = not plan.reused and payment and billing.platform_funded(db, job)
            hold = billing.quoted_units(job) if charge else 0
        except AppError as error:
            item["error"] = error.message
            continue
        estimated += units
        reserved += hold
        used, skipped = _references(plan)
        item.update(
            estimated_points=wallet.units_to_points(units),
            reserved_points=wallet.units_to_points(hold),
            reused=plan.reused,
            status=job.status if plan.reused else None,
            references=used,
            skipped=skipped,
            prompt=job.input_snapshot["prompt"],
        )
        plans[shot.id] = (plan, hold)
        keys.append((job.shot_input_key, job.id if plan.reused else None))
    ok = len(plans) == len(shots)
    # Request identity and each resolved input key bind the preview to the
    # caller, action, eligible model revisions, references and style guidance.
    key = (
        fingerprint(
            [
                ctx.project.id,
                ctx.user.id,
                scene_id,
                data.request_key,
                data.provider,
                data.media_type,
                keys,
                items,
            ]
        )
        if ok
        else None
    )
    return ReviewedBatch(
        {
            "quote_key": key,
            "items": items,
            "estimated_points": wallet.units_to_points(estimated) if ok else None,
            "reserved_points": wallet.units_to_points(reserved) if ok else None,
        },
        plans,
    )


def persist(db, ctx, item, reviewed):
    plan, hold = reviewed.plans[item.shot_id]
    job = service.persist_submission(db, ctx, plan, defer_dispatch=True)
    if not plan.reused:
        actual = (job.input_snapshot.get(billing.KEY) or {}).get("reserved_units", 0)
        if hold != actual:
            raise Conflict(msg("harness.quoteChanged"))
    return job
