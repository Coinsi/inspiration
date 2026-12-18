"""Resolve frozen skill documents against this step's live tool directory."""

from app.modules.harness import discovery

READERS = {"skill.load", "skill.read_file"}
MAX_OPTIONAL = 2
INLINE = 2400


def _metadata(skill):
    return {key: skill[key] for key in ("id", "revision", "name")}


def _summary(text):
    return text if len(text) <= 520 else text[:300] + "…" + text[-216:]


def _read_status(state, skill_id):
    # Reading an attachment does not mean the model saw the skill body.
    hits = [s for s in state.get("skill_reads", []) if s["id"] == skill_id]
    if not hits:
        return "read"  # Older matched_skills were recorded on skill.load.
    body = [s for s in hits if s["path"] == "SKILL.md"]
    if not body:
        return "file"
    return "read" if any(not s.get("partial") for s in body) else "excerpt"


def resolve(context, entries, state, goal):
    """Modify only the ephemeral ToolContext, never the run's version pins.

    Explicit skills can still supply style or specs when a tool is unavailable.
    Optional skills need every declared dependency and a live reading path.
    """
    if not context.skill_snapshot:
        return [], []
    loaded = {s["id"] for s in state.get("matched_skills", [])}
    eligible = {name for name, (_, reason) in entries.items() if reason is None}
    readers = READERS & eligible
    score = discovery.ranker(goal[:512])
    ranked, trace, usable = [], [], []
    for position, skill in enumerate(context.skill_snapshot, 1):
        meta = _metadata(skill)
        optional = bool(skill.get("optional"))
        required = list(dict.fromkeys(skill.get("required_tools") or []))
        unavailable = [name for name in required if name not in eligible]
        info = {**meta, "optional": optional, "required_tools": required}
        record = {**meta, "origin": "optional" if optional else "selected", "position": position}
        if unavailable:
            info["unavailable_tools"] = unavailable
            record["unavailable_tools"] = unavailable
        # A narrower child grant must also constrain inline instructions.
        if not readers or (optional and unavailable):
            trace.append({**record, "status": "no_reader" if not readers else "missing_tools"})
            continue
        if optional and len(loaded) >= MAX_OPTIONAL and meta["id"] not in loaded:
            trace.append({**record, "status": "match_limit"})
            continue
        description = skill.get("description") or ""
        info["description"] = _summary(description)
        if skill.get("category"):
            info["category"] = skill["category"]
        instructions = skill.get("instructions") or ""
        if optional:
            # Descriptions and requirements only. Do not disclose the bodies of
            # all enabled skills to a provider on every unrelated chat turn.
            info["loaded"] = meta["id"] in loaded
            record["status"] = _read_status(state, meta["id"]) if info["loaded"] else "candidate"
        else:
            info["instructions"] = instructions[:INLINE]
            if len(instructions) > INLINE:
                info["next_offset"] = INLINE
                info["total"] = len(instructions)
            if files := skill.get("files"):
                info["files"] = [f["path"] for f in files if f.get("encoding") == "utf-8"][:8]
                info["file_count"] = len(files)
            record["status"] = "excerpt" if info.get("next_offset") else "included"
        usable.append(skill)
        trace.append(record)
        weight = score(meta["name"], " ".join([description, *required])) if optional else 0
        ranked.append((weight, info))
    context.skill_snapshot = usable
    if not usable:
        for name in READERS:
            entries.pop(name, None)
    ranked.sort(key=lambda pair: -pair[0])
    return [info for _, info in ranked], trace


def observe(state, context, receipt, arguments):
    if receipt["status"] != "succeeded":
        return
    skill = next((s for s in context.skill_snapshot if s["id"] == str(arguments.get("id"))), None)
    if not skill:
        return
    data = receipt["data"]
    text = data.get("content", data.get("instructions", ""))
    if not text.strip():
        return  # An empty range is not evidence and cannot use up an automatic match.
    meta = _metadata(skill)
    if skill.get("optional") and meta not in state.get("matched_skills", []):
        state["matched_skills"] = [*state.get("matched_skills", []), meta]
    read = {
        **meta, "path": data.get("path", "SKILL.md"), "offset": arguments.get("offset", 0),
        "length": len(text),
        "partial": bool(arguments.get("offset") or data.get("next_offset") is not None),
    }
    if read not in state.get("skill_reads", []):
        state["skill_reads"] = [*state.get("skill_reads", []), read][-24:]
    return {
        **meta, "origin": "optional" if skill.get("optional") else "selected",
        "position": next((
            s.get("position") for s in state.get("skill_routing", []) if s.get("id") == meta["id"]
        ), None),
        "status": "file" if read["path"] != "SKILL.md" else (
            "excerpt" if read["partial"] else "read"
        ),
    }


def diagnostics(rows):
    """The operations console needs version and outcome, never creative content."""
    keys = ("id", "origin", "revision", "position", "status", "unavailable_tools")
    return [{k: row[k] for k in keys if k in row} for row in rows[:8]]


def compact(data):
    # The caller must be able to continue at the exact offset, even if the
    # next chunk starts in the middle of a sentence or uses non-ASCII text.
    instructions = data.get("instructions", "")
    if len(instructions) > 4800:
        data.update(instructions=instructions[:4800], next_offset=4800, total=len(instructions))
    # Import metadata (including repository URLs) is not execution guidance.
    for field in ("source", "source_metadata"):
        data.pop(field, None)
