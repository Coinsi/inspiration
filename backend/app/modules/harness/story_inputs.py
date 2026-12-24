"""Bind an approved shot to its visible cast, looks and verified working still.

The model supplies prompts, never blob identifiers. Build inputs in bulk at quote
time. Re-resolve them under the same project at acceptance and before dispatch.
Only a compact signature and the upstream receipts travel with the task.
"""

import uuid
from datetime import datetime

from sqlalchemy import select

from app.core.errors import Conflict
from app.core.localization import msg
from app.models.generation import Generation
from app.models.narrative import Scene
from app.models.shot import Shot
from app.models.storage import Blob
from app.modules.shot.inputs import resolved_many
from app.modules.tools.registry import fingerprint


def _changed():
    return Conflict(msg("harness.storyChanged"))


def _working(inputs, shot, studio, video, revisions):
    """An adopted look, pinned reference or local direction wins over a draft."""
    designs = studio.get("designs", {})
    selected = {}
    for item in inputs:
        ident = item["asset_id"]
        if (
            ident in designs and item["ref_mode"] != "pinned"
            and not item["look"] and not any(item["hashes"])
        ):
            source = designs[ident]
            if source.get("expected_updated_at") and (
                revisions[ident] != datetime.fromisoformat(source["expected_updated_at"])
            ):
                raise _changed()
            selected[ident] = source
    result = {"designs": selected}
    if video and (frame := studio.get("frames", {}).get(str(shot.id))):
        result["frames"] = {str(shot.id): frame}
    return result


def _images(db, project_id, candidates):
    if not candidates:
        return {}
    return {
        str(row.id): row for row in db.execute(select(
            Generation.id, Generation.target_type, Generation.target_id, Generation.output_blob_hash
        ).where(
            Generation.project_id == project_id, Generation.id.in_(candidates),
            Generation.output_type == "image", Generation.output_blob_hash.is_not(None),
        ))
    }


def _candidate(images, kind, ident, receipt):
    row = images.get(receipt["generation_id"])
    if (
        not row or row.target_type != kind or str(row.target_id) != ident
        or row.output_blob_hash != receipt["blob_hash"]
    ):
        raise _changed()
    return row


def _recipe(shot, scene, inputs, working, images, video):
    ident = str(shot.id)
    frame = None
    if receipt := working.get("frames", {}).get(ident):
        frame = _candidate(images, "shot", ident, receipt)
    elif video and shot.selected_generation_id:
        frame = images.get(str(shot.selected_generation_id))
    pictures = []
    if frame:
        pictures.append({
            "blob_hash": frame.output_blob_hash, "generation_id": str(frame.id),
            "name": shot.title or shot.code, "frame": True,
        })
    for item in inputs:
        aid = item["asset_id"]
        if receipt := working["designs"].get(aid):
            design = _candidate(images, "asset", aid, receipt)
            pictures.append({
                "blob_hash": design.output_blob_hash, "generation_id": str(design.id),
                "name": item["name"], "subject": aid,
            })
        elif image := next((h for h in item["hashes"] if h), None):
            pictures.append({
                "blob_hash": image, "shot_asset_id": aid, "name": item["name"], "subject": aid,
            })
    return {
        "shot_id": ident, "scene_id": str(shot.scene_id), "title": shot.title or shot.code,
        "shot_revision": shot.updated_at.isoformat(), "scene_revision": scene.isoformat(),
        "subjects": inputs, "pictures": pictures, "working": working, "video": video,
    }


def attach(db, ctx, requests, targets, studio=None):
    """Targets are server file pins in request order. No per-shot queries."""
    from app.modules.harness.project_tools import RESOURCES, _visible

    pairs = [
        (data, pin) for data, pin in zip(requests, targets, strict=True)
        if pin["kind"] == "shot" and data.request_type in ("image", "video")
    ]
    if not pairs:
        return
    ids = {uuid.UUID(pin["id"]) for _, pin in pairs}
    query = (
        _visible(ctx.project.id, RESOURCES["shot"])
        .with_only_columns(Shot, Scene.updated_at)
        .where(Shot.id.in_(ids)).execution_options(populate_existing=True)
    )
    shots = {str(s.id): (s, scene) for s, scene in db.execute(query)}
    if len(shots) != len(ids):
        raise _changed()
    revisions = {}
    grouped = resolved_many(
        db, ctx.project.id, [s for s, _ in shots.values()], revisions=revisions,
    )
    studio = studio or {}
    scenes = {s["id"]: s["expected_updated_at"] for s in studio.get("scenes", [])}
    required = {r["target"]["id"]: r.get("asset_ids", []) for r in studio.get("boards", [])}
    selected, generations = [], set()
    for data, pin in pairs:
        shot, scene = shots[pin["id"]]
        if shot.updated_at != datetime.fromisoformat(pin["expected_updated_at"]):
            raise _changed()
        inputs = grouped[shot.id]
        video = data.request_type == "video"
        if stamp := scenes.get(str(shot.scene_id)):
            if scene != datetime.fromisoformat(stamp):
                raise _changed()
        if not set(required.get(pin["id"], [])) <= {item["asset_id"] for item in inputs}:
            raise Conflict(msg("harness.unboundCast"))
        working = _working(inputs, shot, studio, video, revisions)
        for group in working.values():
            generations.update(uuid.UUID(v["generation_id"]) for v in group.values())
        if video and shot.selected_generation_id:
            generations.add(shot.selected_generation_id)
        selected.append((data, shot, scene, inputs, working, video))
    images = _images(db, ctx.project.id, generations)
    recipes = []
    for data, shot, scene, inputs, working, video in selected:
        recipe = _recipe(shot, scene, inputs, working, images, video)
        data._continuity = recipe
        recipes.append(recipe)
    hashes = {p["blob_hash"] for recipe in recipes for p in recipe["pictures"]}
    if hashes:
        blobs = {
            b.hash: b for b in db.execute(
                select(Blob.hash, Blob.mime, Blob.size_bytes, Blob.width, Blob.height)
                .where(Blob.hash.in_(hashes), Blob.mime.like("image/%"), Blob.size_bytes > 0)
            )
        }
        for recipe in recipes:
            for picture in recipe["pictures"]:
                if not (blob := blobs.get(picture["blob_hash"])):
                    raise _changed()
                picture.update(
                    mime=blob.mime, width=blob.width, height=blob.height, size_bytes=blob.size_bytes
                )
            frame = recipe["working"].get("frames", {}).get(recipe["shot_id"])
            if frame and frame.get("source_digest"):
                # Rebuild the exact still recipe. A later edit to the scene, a
                # look or a bound asset must not be paired with the old frame.
                original = {
                    **recipe, "video": False, "working": {"designs": recipe["working"]["designs"]},
                    "pictures": [p for p in recipe["pictures"] if not p.get("frame")],
                }
                if fingerprint(original) != frame["source_digest"]:
                    raise _changed()


def pin(data):
    recipe = data._continuity
    return {
        "id": recipe["shot_id"], "kind": "shot", "expected_updated_at": recipe["shot_revision"],
        "working": recipe["working"], "video": recipe["video"], "digest": fingerprint(recipe),
    }


def restore(db, ctx, saved, data=None):
    from types import SimpleNamespace

    if data is None:
        data = SimpleNamespace(request_type="video" if saved["video"] else "image")
    attach(db, ctx, [data], [saved], saved["working"])
    if not data._continuity or pin(data) != saved:
        raise _changed()
