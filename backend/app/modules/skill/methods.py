"""Public creative methods and the version frozen into each project run."""

import uuid

from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import label_ref, msg, render_labels

METHODS = {
    "shot-continuity": {
        "name": label_ref("skill.shotContinuity"),
        "description": label_ref("methods.shotContinuity.description"),
        "input": label_ref("methods.shotContinuity.input"),
        "output": label_ref("methods.shotContinuity.output"),
        "target": "shot",
        "minimum": 2,
        "revision": 1,
        "goal": label_ref("methods.shotContinuity.goal"),
        "instructions": (label_ref("skill.firstReadEachShotWithinTheAuthorizedScopeList")),
        "required_tools": ["object.read", "object.propose_edit"],
        "example": {
            "title": label_ref("methods.shotContinuity.example.title"),
            "context": label_ref("methods.shotContinuity.example.context"),
            "rows": [
                [
                    label_ref("methods.shotContinuity.example.rows11"),
                    label_ref("methods.shotContinuity.example.rows12"),
                ],
                [
                    label_ref("methods.shotContinuity.example.rows21"),
                    label_ref("methods.shotContinuity.example.rows22"),
                ],
            ],
            "result": label_ref("methods.shotContinuity.example.result"),
            "edit_row": 1,
            "before": label_ref("methods.shotContinuity.example.rows22"),
            "after": label_ref("methods.shotContinuity.example.after"),
        },
    },
    "footage-search": {
        "name": label_ref("skill.findAssetEvidence"),
        "description": label_ref("methods.footageSearch.description"),
        "input": label_ref("methods.footageSearch.input"),
        "output": label_ref("methods.footageSearch.output"),
        "target": None,
        "minimum": 0,
        "revision": 1,
        "goal": label_ref("methods.footageSearch.goal"),
        "instructions": (label_ref("methods.footageSearch.instructions")),
        "required_tools": ["library.search"],
        "example": {
            "title": label_ref("methods.footageSearch.example.title"),
            "context": label_ref("methods.footageSearch.example.context"),
            "rows": [
                [
                    label_ref("methods.footageSearch.example.rows11"),
                    label_ref("methods.footageSearch.example.rows12"),
                ],
                [
                    label_ref("methods.footageSearch.example.rows21"),
                    label_ref("methods.footageSearch.example.rows22"),
                ],
            ],
            "result": label_ref("methods.footageSearch.example.result"),
            "before": "",
            "after": "",
        },
    },
    "character-brief": {
        "name": label_ref("skill.refineCharacter"),
        "description": label_ref("methods.characterBrief.description"),
        "input": label_ref("methods.characterBrief.input"),
        "output": label_ref("methods.characterBrief.output"),
        "target": "asset",
        "minimum": 1,
        "revision": 1,
        "goal": label_ref("methods.characterBrief.goal"),
        "instructions": (label_ref("skill.firstReadTheCurrentNamesAndIntroductionsOfThe")),
        "required_tools": ["object.read", "object.propose_edit"],
        "example": {
            "title": label_ref("methods.characterBrief.example.title"),
            "context": label_ref("methods.characterBrief.example.context"),
            "rows": [
                [
                    label_ref("methods.characterBrief.example.rows11"),
                    label_ref("methods.characterBrief.example.rows12"),
                ],
                [
                    label_ref("methods.characterBrief.example.rows21"),
                    label_ref("methods.characterBrief.example.rows22"),
                ],
            ],
            "result": label_ref("methods.characterBrief.example.result"),
            "edit_row": 0,
            "before": label_ref("methods.characterBrief.example.rows12"),
            "after": label_ref("methods.characterBrief.example.after"),
        },
    },
}


def get_method(slug):
    if slug not in METHODS:
        raise NotFound(msg("methods.notFound"))
    return METHODS[slug]


def template(method):
    return {
        **{k: method[k] for k in ("name", "description", "instructions", "required_tools")},
        "source": label_ref("methods.templateSource", revision=method["revision"]),
    }


def run_snapshot(ref, scope):
    method = get_method(ref.id)
    if ref.revision != method["revision"]:
        raise Conflict(msg("methods.updated"))
    targets = {t.target_id for t in scope}
    if (
        len(targets) != len(scope)
        or len(targets) < method["minimum"]
        or any(t.target_type != method["target"] for t in scope)
    ):
        raise CapabilityUnsupported(msg("methods.requireInput", input=method["input"]))
    return {
        **render_labels(template(method)),
        "method_id": ref.id,
        "id": str(uuid.uuid5(uuid.NAMESPACE_URL, f"inspiration:creative-method:{ref.id}")),
        "revision": ref.revision,
    }
