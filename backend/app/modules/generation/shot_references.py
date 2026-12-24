"""Compose trusted storyboard inputs the same way during pricing and generation."""

from app.adapters.contracts import ReferenceImage
from app.core.errors import CapabilityUnsupported
from app.core.localization import msg
from app.modules.shot.inputs import dependencies


def fit_prompt(prompt, subjects):
    if not subjects:
        return prompt
    # Keep the user's words intact and share remaining space across the cast.
    heading = "\n\n镜头设定\n"
    available = (6000 - len(prompt) - len(heading)) // len(subjects) - 1
    if available < 24:
        raise CapabilityUnsupported(msg("harness.storyPrompt"))
    return prompt + heading + "\n".join(
        "，".join(item["parts"])[:available] for item in subjects
    )


def apply(data, gen, caps, refs):
    recipe = data._continuity
    gen.prompt_override = fit_prompt(gen.prompt_override, recipe["subjects"])
    seen = {r.blob_hash for r in refs}
    explicit_frame = next((r for r in refs if r.role == "first_frame"), None)
    frame = next((p for p in recipe["pictures"] if p.get("frame")), None)
    if (
        explicit_frame and frame and explicit_frame.blob_hash != frame["blob_hash"]
        and recipe["working"].get("frames")
    ):
        raise CapabilityUnsupported(msg("harness.frameMismatch"))
    frame_mode = any(r.role in ("first_frame", "last_frame") for r in refs)
    additions, labels = [], []
    for picture in recipe["pictures"]:
        digest = picture["blob_hash"]
        if digest in seen or (picture.get("frame") and explicit_frame):
            continue
        if frame and not picture.get("frame") and frame["blob_hash"] in seen:
            # Prefer the complete still over additional portraits when the
            # provider cannot accept both. Never drop a user-supplied file.
            if (
                len(refs) >= caps.max_reference_files
                or sum(r.kind == "image" for r in refs) >= caps.max_reference_images
                or (caps.max_reference_only_images is not None and sum(
                    r.kind == "image" and r.role == "reference" for r in refs
                ) >= caps.max_reference_only_images)
            ):
                continue
        role = "reference"
        if picture.get("frame") and "first_frame" in caps.features and not (
            caps.exclusive_frame_references and refs and not frame_mode
        ):
            role = "first_frame"
            frame_mode = True
        elif frame_mode and caps.exclusive_frame_references:
            # The approved still already depicts the cast. Never silently change
            # the provider mode by mixing first frames and regular references.
            continue
        elif frame_mode and not ({"reference", "img2img"} & caps.features):
            continue
        seen.add(digest)
        source = "generation_id" if "generation_id" in picture else "shot_asset_id"
        additions.append({source: picture[source], "role": role})
        labels.append({"role": role, "name": picture["name"]})
        refs.append(ReferenceImage(
            blob_hash=digest, role=role, mime=picture["mime"], width=picture["width"],
            height=picture["height"], size_bytes=picture["size_bytes"],
        ))
    data._shot_sources = additions
    data._shot_labels = labels


def sources(data):
    return [*(r.model_dump(mode="json") for r in data.references), *data._shot_sources]


def summary(data):
    recipe = data._continuity
    return {
        "id": recipe["shot_id"], "name": recipe["title"],
        "subjects": [item["name"] for item in recipe["subjects"]],
        "inputs": data._shot_labels,
    }


def lineage(data, refs):
    recipe = data._continuity
    result = dependencies(recipe["subjects"], refs, True)
    used = {ref.blob_hash for ref in refs}
    for item in result:
        item["reference_hashes"] = list(dict.fromkeys([
            *item["reference_hashes"],
            *(p["blob_hash"] for p in recipe["pictures"]
              if p.get("subject") == item["asset_id"] and p["blob_hash"] in used),
        ]))
    return result
