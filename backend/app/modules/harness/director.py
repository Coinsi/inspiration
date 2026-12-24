"""Durable hand-offs between authoring, design, boards and the final production.

Only project saves and validated generation receipts can populate this ledger.
The coordinator may read a compact view, but it cannot choose a different
source, claim a finished render or grant itself permission to start a job.
"""

from datetime import datetime

from app.core.errors import Conflict
from app.core.localization import msg

BOOK = "story.create_novel"
CHAPTER = "story.append_chapter"
SCRIPT = "story.create_script"
ASSET = "project.create_asset"
BOARD = "story.append_shots"
IMAGES = "media.target_plan"
MEDIA = "media.plan"
# Fit even long prompts in the registry's checked argument limit. The worker
# can prepare fewer entries per model call without changing approval scope.
BATCH_SIZE = 16
MAX_CLIPS = 100  # project.create_timeline


def valid(stages, storyboard):
    """Image stages create working designs before boards or stills after them."""
    designs = frames = False
    for index, name in enumerate(stages):
        if name != IMAGES:
            continue
        before, after = stages[:index], stages[index + 1:]
        if storyboard or BOARD in before:
            if frames or after:
                return False
            frames = True
        elif ASSET in before and BOARD in after and not designs:
            designs = True
        else:
            return False
    return True


def targets(outline):
    if outline.get("shots"):
        return outline["shots"]
    return [item["target"] for item in _slice(outline, outline.get("studio", {}).get("assets", []))]


def _slice(outline, items):
    if group := outline.get("window"):
        return items[group["start"] - 1:group["end"]]
    return items


def _window(result, entries, completed):
    total = len(entries)
    if total <= BATCH_SIZE:
        return entries
    if not 0 <= completed < total:
        raise Conflict(msg("harness.designReceipt"))
    result["window"] = {
        "start": completed + 1, "end": min(total, completed + BATCH_SIZE), "total": total,
    }
    result["progress"] = {"window": result["window"]}
    return _slice(result, entries)


def check_capacity(run, outline, action):
    """Reject an unfinishable proposal before saving boards or spending on stills."""
    from app.modules.harness.runtime import DecisionCorrection

    stages = outline["tools"][outline["index"]:]
    if MEDIA not in stages:
        return
    if action.tool == BOARD:
        proposed = action.arguments.get("shots")
        if not isinstance(proposed, list):
            return  # handled by the tool schema
        stage_total = len(outline.get("studio", {}).get("boards", [])) + len(proposed)
        needed = (1 + stages.count(IMAGES)) * stage_total
        if stage_total > (MAX_CLIPS if outline.get("edit") else 64):
            raise DecisionCorrection(msg("harness.shotCapacity"))
    elif action.tool in {IMAGES, MEDIA} and outline.get("shots"):
        group = outline.get("window")
        stage_total = group["total"] if group else len(outline["shots"])
        needed = stage_total + (stage_total if action.tool == IMAGES else 0)
        if group:
            needed -= group["start"] - 1
    else:
        return
    available = run.policy["max_tasks"] - run.context.get("graph_size", 1)
    if needed > available:
        raise DecisionCorrection(
            msg("harness.workflowCapacity", needed=needed, left=max(available, 0))
        )


def _matches(item, pin):
    target = item.get("target", {})
    generation = item.get("generation", {})
    try:
        return (
            target["kind"] == pin["kind"] and target["id"] == pin["id"]
            and datetime.fromisoformat(target["expected_updated_at"])
            == datetime.fromisoformat(pin["expected_updated_at"])
            and generation.get("request_type", "image") == "image"
            and generation.get("count", 1) == 1
        )
    except (AttributeError, KeyError, TypeError, ValueError):
        return False


def guard(outline, action):
    from app.modules.harness.runtime import DecisionCorrection

    if action.tool == IMAGES:
        rows = action.arguments.get("items")
        pins = targets(outline)
        if (
            not pins or not isinstance(rows, list) or len(pins) != len(rows)
            or any(not isinstance(row, dict) or not _matches(row, pin)
                   for row, pin in zip(rows, pins, strict=True))
        ):
            raise DecisionCorrection(msg("harness.designTargets"))
    if action.tool == BOARD and outline.get("studio", {}).get("assets"):
        # An intentional empty cast (e.g. a sky insert) must be distinguishable
        # from omitting subject analysis across the entire storyboard.
        shots = action.arguments.get("shots")
        if not isinstance(shots, list) or any(
            not isinstance(row, dict) or not isinstance(row.get("subjects"), list) for row in shots
        ):
            raise DecisionCorrection(msg("harness.shotSubjects"))


def _files(db, ctx, resources, kind):
    from app.modules.harness.outline import _files as resolve

    rows = [r for r in resources if r["kind"] == kind]
    if not rows:
        raise Conflict(msg("harness.invalidOutline"))
    if all(r.get("expected_updated_at") for r in rows):
        return [
            {field: r[field] for field in ("kind", "id", "expected_updated_at")}
            for r in rows
        ]
    return resolve(db, ctx, kind, [r["id"] for r in rows])


def _excerpt(text, size):
    text = text.strip()
    if len(text) <= size:
        return text
    return text[:size // 2] + "…" + text[-(size // 2):]


def _scene_note(row, pin):
    blocks = row["blocks"]
    people = list(dict.fromkeys(
        b["text"][:48] for b in blocks if b["block_type"] == "character"
    ))
    return {
        "source": pin, "heading": row["heading"][:100], "characters": people[:12],
        "excerpt": _excerpt("\n".join(b["text"] for b in blocks), 300),
    }


def check_sources(db, ctx, previous):
    """Verify earlier source versions not covered by a tool's own preview."""
    from app.modules.harness.outline import _files as resolve
    from app.modules.harness.outline import current

    studio = previous.get("studio", {})
    stage = current(previous)
    if stage == SCRIPT:
        pins = studio.get("chapters", [])
    elif stage in (ASSET, BOARD) and studio.get("script_notes"):
        pins = studio["scenes"]
    else:
        return
    if pins and pins != resolve(db, ctx, pins[0]["kind"], [p["id"] for p in pins], lock=True):
        raise Conflict(msg("harness.storyChanged"))


def record(db, ctx, previous, review, resources):
    """Copy-on-write: a SQLAlchemy JSONB cursor must survive a fresh worker."""
    studio = dict(previous.get("studio", {}))
    name, args = review["tool"], review["arguments"]
    if name == BOOK:
        studio["novel_id"] = next(r["id"] for r in resources if r["kind"] == "novel")
        studio["chapters"] = []
        studio["chapter_notes"] = []
    if name in (BOOK, CHAPTER):
        chapter, = _files(db, ctx, resources, "chapter")
        note = {
            "source": chapter, "title": (args.get("opening_title") or args["title"])[:120],
            "excerpt": _excerpt(args.get("opening_text") or args["content"], 380),
        }
        studio.update(
            novel_id=studio.get("novel_id") or args["novel_id"],
            chapters=[*studio.get("chapters", []), chapter],
            chapter_notes=[*studio.get("chapter_notes", []), note],
        )
    elif name == SCRIPT:
        scenes = _files(db, ctx, resources, "scene")
        if len(scenes) != len(args["scenes"]):
            raise Conflict(msg("harness.invalidOutline"))
        studio.update(
            scenes=scenes, scene_index=0,
            script_notes=[
                _scene_note(row, pin) for row, pin in zip(args["scenes"], scenes, strict=True)
            ],
        )
    elif name == ASSET:
        asset, = _files(db, ctx, resources, "asset")
        studio["assets"] = [*studio.get("assets", []), {
            "target": asset, "type": args["type"], "name": args["name"],
            "description": args["description"][:600],
        }]
    elif name == BOARD:
        files = _files(db, ctx, resources, "shot")
        requested = args["shots"]
        if len(files) != len(requested):
            raise Conflict(msg("harness.invalidOutline"))
        assets = {(a["type"], a["name"]): a["target"]["id"] for a in studio.get("assets", [])}
        rows = [
            {
                "target": pin, "title": row["title"][:100], "description": row["description"][:600],
                "asset_ids": [
                    assets[key] for s in row.get("subjects", [])
                    if (key := (s["type"], s["name"])) in assets
                ],
                "seconds": row.get("duration_sec"),
                "subjects": [s["name"] for s in row.get("subjects", [])],
            }
            for pin, row in zip(files, requested, strict=True)
        ]
        studio["boards"] = [*studio.get("boards", []), *rows]
        if studio.get("all_scenes"):
            studio["scene_index"] = studio.get("scene_index", 0) + 1
    return studio


def advance(previous, studio, *, repeat=False):
    from app.modules.harness.outline import current

    result = {
        "tools": previous["tools"], "index": previous["index"] + (0 if repeat else 1),
        **({"edit": previous["edit"]} if previous.get("edit") else {}),
    }
    target = current(result)
    if not target:
        return result
    if studio:
        result["studio"] = studio
    if target == SCRIPT and studio.get("chapters"):
        result.update(sources=studio["chapters"][-1:], argument="source_chapter_id")
    elif target == BOARD and (scenes := studio.get("scenes")):
        if studio.get("all_scenes"):
            pos = studio.get("scene_index", 0)
            scenes = scenes[pos:pos + 1]
            if not scenes:
                raise Conflict(msg("harness.invalidOutline"))
            result["progress"] = {"scene": pos + 1, "scene_count": len(studio["scenes"])}
        result.update(sources=scenes, argument="scene_id")
    elif target in (IMAGES, MEDIA) and (boards := studio.get("boards")):
        if target == IMAGES or previous.get("edit"):
            completed = studio.get("frames" if target == IMAGES else "clips", {})
            boards = _window(result, boards, len(completed))
        result["shots"] = [row["target"] for row in boards]
        result["descriptions"] = [
            {"title": r["title"], "description": r["description"],
             **({"subjects": r["subjects"]} if r.get("subjects") else {})}
            for r in boards
        ]
        if any(r["seconds"] for r in boards):
            result["shot_seconds"] = [r["seconds"] for r in boards]
    elif target == IMAGES and studio.get("assets"):
        _window(result, studio["assets"], len(studio.get("designs", {})))
    elif previous.get("storyboard") and target == MEDIA:
        result.update({
            k: previous[k] for k in ("storyboard", "shots", "descriptions", "shot_seconds")
            if k in previous
        })
    return result


def confirmed(db, ctx, previous, review, resources, *, repeat_asset=False):
    from app.modules.harness.outline import _files as resolve
    from app.modules.harness.outline import current

    db.flush()
    check_sources(db, ctx, previous)
    studio = record(db, ctx, previous, review, resources)
    repeat = (
        review["tool"] == BOARD and studio.get("all_scenes")
        and studio["scene_index"] < len(studio.get("scenes", []))
    )
    if review["tool"] == ASSET and repeat_asset:
        repeat = previous["tools"][previous["index"] + 1:previous["index"] + 2] != [ASSET]
    result = advance(previous, studio, repeat=repeat)
    if repeat and review["tool"] == ASSET:
        result["progress"] = {"asset_count": len(studio["assets"])}
    if current(result) == CHAPTER and studio.get("novel_id"):
        result.update(sources=resolve(db, ctx, "novel", [studio["novel_id"]]), argument="novel_id")
    return result


def describe(outline, result):
    studio = outline.get("studio", {})
    target = result["current"]
    if group := outline.get("window"):
        result["window"] = group
    if target in {CHAPTER, SCRIPT, ASSET} and (notes := studio.get("chapter_notes")):
        if target != ASSET or not studio.get("script_notes"):
            # Keep a navigable index, with enough of the last chapters to
            # continue writing even after older tool receipts have expired.
            result["chapters"] = [
                {**r, "excerpt": _excerpt(r["excerpt"], 96 if i < len(notes) - 4 else 380)}
                for i, r in enumerate(notes)
            ]
    if target == ASSET and studio.get("script_notes"):
        result["script"] = studio["script_notes"]
    if studio.get("assets") and target in (ASSET, BOARD, IMAGES, MEDIA):
        subjects = studio["assets"]
        if target == IMAGES and not outline.get("shots"):
            subjects = _slice(outline, subjects)
        size = 600 if target == IMAGES and not outline.get("shots") else max(
            88, min(480, 4800 // len(studio["assets"]))
        )
        result["cast"] = [
            {"name": item["name"], "type": item["type"],
             "description": _excerpt(item["description"], size),
             "has_design": item["target"]["id"] in studio.get("designs", {})}
            for item in subjects
        ]
    if target == IMAGES:
        result["image_targets"] = targets(outline)
    if target == BOARD and studio.get("all_scenes"):
        result.update(scene_number=studio["scene_index"] + 1, scenes=len(studio["scenes"]))
        if studio.get("boards"):
            result["previous_shot"] = studio["boards"][-1]["description"]
    if target == MEDIA and studio.get("frames"):
        result["verified_frames"] = len(studio["frames"])


def _verified_image(child):
    receipt = child.result or {}
    data = receipt.get("data") or {}
    rows = data.get("outputs") or []
    if (
        child.status != "succeeded" or receipt.get("status") != "succeeded"
        or receipt.get("tool") != "media.job_observe" or not data.get("technical_validated")
        or len(rows) != 1
    ):
        return None
    row = rows[0]
    ref, check = row.get("reference") or {}, row.get("technical_validation") or {}
    digest = row.get("blob_hash")
    if (
        row.get("kind") != "image" or ref.get("kind") != "generation"
        or not ref.get("id") or ref["id"] != row.get("id")
        or not digest or ref.get("expected_blob_hash") != digest
        or check.get("blob_hash") != digest or check.get("status") != "passed"
        or check.get("media_type") != "image"
    ):
        return None
    return {"generation_id": row["id"], "blob_hash": digest, "task_id": str(child.id)}


def join_images(state, children):
    previous = state["outline"]
    pins = targets(previous)
    if (
        not pins or len(pins) != len(children)
        or [str(child.id) for child in children] != state["children"]
    ):
        raise Conflict(msg("harness.designReceipt"))
    verified = {}
    for pin, child in zip(pins, children, strict=True):
        binding = child.specification.get("target_binding") or {}
        target = binding.get("target") or {}
        receipt = _verified_image(child)
        if not receipt or not _matches({"target": target}, pin):
            raise Conflict(msg("harness.designReceipt"))
        receipt["expected_updated_at"] = pin["expected_updated_at"]
        if pin["kind"] == "shot":
            if not (source := binding.get("story")) or source["id"] != pin["id"]:
                raise Conflict(msg("harness.designReceipt"))
            receipt["source_digest"] = source["digest"]
        verified[pin["id"]] = receipt
    kind = "frames" if previous.get("shots") else "designs"
    studio = dict(previous.get("studio", {}))
    if verified.keys() & studio.get(kind, {}).keys():
        raise Conflict(msg("harness.designReceipt"))
    studio[kind] = {**studio.get(kind, {}), **verified}
    group = previous.get("window")
    if group and len(studio[kind]) != group["end"]:
        raise Conflict(msg("harness.designReceipt"))
    repeat = bool(group and group["end"] < group["total"])
    return next_batch(state, advance(previous, studio, repeat=repeat))


def next_batch(state, outline):
    from app.modules.harness.outline import names, schedule_read

    # Keep child evidence on its own task. Avoid pushing the previous batch's
    # outputs and model catalogue into every subsequent model request.
    result = {
        **{k: v for k, v in state.items() if k not in {
            "children", "child_results", "plan_grant",
        }},
        "outline": outline, "loaded_tools": names(outline),
        "steps": [s for s in state.get("steps", []) if s["receipt"]["tool"] != "media.models"],
    }
    schedule_read(result, outline)
    return result


def dependencies(task):
    spec = task.specification
    pin = (spec.get("target_binding") or {}).get("story") or (
        spec.get("contract", {}).get("preflight") or {}
    ).get("story")
    if not pin:
        return []
    return list(dict.fromkeys(
        item["task_id"] for group in pin["working"].values() for item in group.values()
    ))
