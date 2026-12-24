"""Shared shot drafts for chapter, script and storyboard entry points."""

import re
from collections import Counter, defaultdict

from sqlalchemy import Numeric, case, cast, func, select

from app.core.errors import ProviderError
from app.core.localization import msg
from app.models.narrative import Chapter, Scene, SceneElement
from app.models.shot import Shot, ShotAssetRef
from app.modules.asset.story_sources import AssetNames, scope_for
from app.modules.narrative import script_sources


def source_excerpt(content, scene, limit=1600):
    if len(content) <= limit:
        return content
    paragraphs = [
        p[start : start + 400]
        for p in content.splitlines()
        if p.strip()
        for start in range(0, len(p), 400)
    ]
    if not paragraphs:
        return ""

    def terms(text):
        return Counter(re.findall(r"(?=([\u3400-\u9fff]{2}))|([a-zA-Z]{3,})", text.lower()))

    wanted = terms(scene)

    def score(index):
        return sum((wanted & terms(paragraphs[index])).values())

    best = max(range(len(paragraphs)), key=score)
    if not score(best):
        return ""
    return "\n".join(paragraphs[max(0, best - 1) : best + 2])[:limit]


def scene_context(db, scene, text, strategy):
    if not scene or not scene.script_position:
        return text
    from app.modules.narrative import scene_elements
    elements = scene_elements.prepare(db, scene, strategy)
    if strategy.name != "cloud_llm":
        return text
    previous = script_sources.previous_scene(db, scene)
    if previous:
        ending = (previous.body or "")[-700:]
        text = f"上场结尾（仅供接戏）\n{previous.title}\n{ending}\n\n本场剧本\n{text}"
    if elements:
        from app.models.asset import Asset

        asset_names = dict(db.execute(select(Asset.id, Asset.name).where(
            Asset.id.in_({e.asset_id for e in elements if e.asset_id}),
            Asset.project_id == scene.project_id, Asset.deleted_at.is_(None),
        )).all())
        descriptions = "\n".join(
            f"scene_element_id={e.id} | {e.name}（{e.kind}） "
            f"{asset_names.get(e.asset_id, '')} {e.direction or e.prompt}"
            for e in elements
        )
        text += f"\n本场已记录的素材（只引用本镜实际入画的项）\n{descriptions}"
    return text


def suggest(db, strategy, project_id, text, chapter_id=None, *, scene=None):
    context = scene_context(db, scene, text, strategy)
    excerpt = ""
    if strategy.name == "cloud_llm" and chapter_id:
        from app.modules.setting.service import settings_context

        chapter = db.get(Chapter, chapter_id)
        if chapter:
            excerpt = source_excerpt(chapter.content or "", text)
            facts = settings_context(
                db, project_id, chapter.novel_id, chapter.ordinal, max_chars=1000, subject_text=text
            )
            context = (
                f"本场剧本\n{context}\n对应原文章节 {chapter.ordinal}\n{excerpt}\n已知设定\n{facts}"
            )
    drafts = strategy.suggest_storyboard_shots(context)
    if strategy.name == "cloud_llm":
        if any(not shot.still_prompt.strip() or not shot.motion_prompt.strip() for shot in drafts):
            raise ProviderError(msg('shot.theSubMicReturnedByTheModelLacksDescriptions'))
        evidence = "".join((text + "\n" + excerpt).split())
        for draft in drafts:
            for subject in draft.subjects:
                if "".join(subject.evidence.split()) not in evidence:
                    subject.evidence = ""
    return drafts


def save_draft(db, shot, suggestion, names):
    scene = db.get(Scene, shot.scene_id)
    script_sources.attach(db, shot, scene, suggestion)
    bindings = SubjectBindings(db, scene, [shot.id]) if suggestion.subjects else None
    apply_draft(db, scene, shot, suggestion, names, bindings)


def apply_draft(db, scene, shot, suggestion, names, bindings):
    fields = suggestion.model_dump(
        exclude={"title", "description", "subjects", "source_quotes", "continuity_quotes"},
        exclude_none=True
    )
    board = {
        **{k: v for k, v in fields.items() if v != ""},
        **{k: v for k, v in (shot.storyboard or {}).items() if v != ""},
    }
    if suggestion.subjects:
        bind_subjects(db, scene, shot, board, suggestion.subjects, names, bindings)
    else:
        shot.storyboard = board


class SubjectBindings:
    """Shared reads for one scene, including aliases established by earlier shots."""

    def __init__(self, db, scene, shot_ids, *, members=None, empty=False):
        from app.modules.narrative.scene_elements import roster, visible_lines

        self.members = []
        self.stage = []
        if scene.script_position is not None:
            self.members = roster(db, scene.id) if members is None else members
            self.stage = ["".join(line.split()) for line in visible_lines(scene)]
        self.linked = defaultdict(dict)
        if shot_ids:
            for ref in db.scalars(
                select(ShotAssetRef).where(ShotAssetRef.shot_id.in_(shot_ids))
                .order_by(ShotAssetRef.ordinal, ShotAssetRef.id)
            ):
                self.linked[ref.shot_id][ref.asset_id] = ref
        self.aliases = defaultdict(set)
        self.aliases_loaded = empty

    def remember(self, usage, asset_id):
        from app.modules.asset.story_sources import spelling_key

        for alias in (usage or {}).get("subject_names", []):
            self.aliases[spelling_key(alias)].add((usage.get("scene_element_id"), asset_id))

    def matches(self, db, scene, subject):
        from app.modules.asset.story_sources import spelling_key

        if not self.aliases_loaded:
            for usage, aid in db.execute(
                select(ShotAssetRef.usage, ShotAssetRef.asset_id)
                .join(Shot, Shot.id == ShotAssetRef.shot_id)
                .where(Shot.scene_id == scene.id, Shot.deleted_at.is_(None))
            ):
                self.remember(usage, aid)
            self.aliases_loaded = True
        prior = self.aliases.get(spelling_key(subject.name), ())
        return [
            m for m in self.members
            if m.kind == subject.type and (str(m.id), m.asset_id) in prior
        ]


def bind_subjects(db, scene, shot, board, subjects, names, bindings):
    from app.modules.asset.story_sources import match_scene_use

    members = bindings.members
    stage = bindings.stage
    previous_subjects = board.get("unresolved_subjects", [])
    pending = []
    processed = set()
    linked = bindings.linked[shot.id]
    for subject in subjects:
        key = (subject.type, subject.name)
        if key in processed:
            continue
        processed.add(key)
        asset = names.visible_subject(subject.type, subject.name, subject.evidence)
        element = match_scene_use(members, subject.type, subject.name, asset.id if asset else None)
        if not element and members:
            candidates = names.find(subject.type, subject.name)
            if len(candidates) == 1:
                element = match_scene_use(members, subject.type, subject.name, candidates[0].id)
        if not element and not asset and not subject.scene_element_id and members:
            prior = bindings.matches(db, scene, subject)
            if len(prior) == 1:
                element = prior[0]
        if subject.scene_element_id:
            identified = next((m for m in members if str(m.id) == subject.scene_element_id
                               and m.kind == subject.type), None)
            # Disagreement with a known identity needs review, never a silent rebind.
            if identified and ((asset and identified.asset_id != asset.id)
                               or (element and element.id != identified.id)):
                identified = None
            element = identified
            asset = None
        if scene.script_position is not None:
            quote = "".join(subject.evidence.split())
            grounded = quote and any(quote in line for line in stage)
            # Screenplay headings and speaker labels can predate asset creation.
            # An unbound automatic placeholder must not mask a later, unique,
            # grounded match. Never undo a manual unlink or alter the scene.
            if (
                element and not element.asset_id and not element.manual_binding
                and asset and grounded and not subject.scene_element_id
                and not element.reference_hash and not element.direction
            ):
                element = None
            # A missing quote does not invalidate a confirmed member of this scene.
            if element:
                asset = names.by_id.get(element.asset_id)
            elif not grounded or subject.scene_element_id:
                asset = None
            if not grounded:
                subject.evidence = ""
            if asset and asset.deleted_at:
                asset = None
        if not asset:
            local = subject.model_dump(exclude_none=True)
            if element:
                local["scene_element_id"] = str(element.id)
            if not subject.scene_element_id or element:
                local["render_as_text"] = True
            pending.append(local)
            continue
        if str(asset.id) in board.get("suppressed_asset_ids", []):
            continue
        ref = linked.get(asset.id)
        if ref is None:
            ref = ShotAssetRef(
                shot_id=shot.id, asset_id=asset.id, role=subject.type, ordinal=len(linked),
                usage={**subject.model_dump(exclude={"name", "type", "scene_element_id"}),
                       **({"scene_element_id": str(element.id)} if element else {})},
            )
            linked[asset.id] = ref
            db.add(ref)
        usage = ref.usage or {}
        if element and usage.get("scene_element_id") == str(element.id):
            aliases = list(usage.get("subject_names", []))
            if subject.name not in aliases:
                ref.usage = {**usage, "subject_names": [*aliases, subject.name]}
    if members:
        for ref in linked.values():
            bindings.remember(ref.usage, ref.asset_id)
    if pending or previous_subjects:
        board["unresolved_subjects"] = [
            item for item in previous_subjects
            if (item.get("type"), item.get("name")) not in processed
        ] + pending
    shot.storyboard = board


def next_shot_numbers(rows, scene_code):
    """Keep display order and public codes independent after a reorder or removal."""
    prefix = f"{scene_code}-SH"
    last_ordinal = last_code = 0
    for ordinal, code in rows:
        last_ordinal = max(last_ordinal, ordinal)
        suffix = code.removeprefix(prefix)
        if code.startswith(prefix) and suffix.isascii() and suffix.isdigit():
            last_code = max(last_code, int(suffix))
    return last_ordinal + 1, max(last_code, last_ordinal) + 1


def _next_numbers(db, project_id, scene_ids):
    """Return one row per scene. Deleted shots still reserve both ordinal and code."""
    if not scene_ids:
        return {}
    prefix = Scene.code + "-SH"
    suffix = func.substr(Shot.code, func.length(prefix) + 1)
    exact = func.starts_with(Shot.code, prefix) & suffix.regexp_match("^[0-9]+$")
    # Legacy codes may have arbitrarily long numeric suffixes. Do not
    # narrow them to a signed integer or interpret a prefix as a pattern.
    largest = func.max(case((exact, cast(suffix, Numeric))))
    rows = db.execute(
        select(Shot.scene_id, func.max(Shot.ordinal), largest)
        .join(Scene, Scene.id == Shot.scene_id)
        .where(Shot.project_id == project_id, Shot.scene_id.in_(scene_ids))
        .group_by(Shot.scene_id)
    )
    return {
        sid: (max(ordinal, 0) + 1, max(ordinal, int(number or 0)) + 1)
        for sid, ordinal, number in rows
    }


def next_scene_shot_numbers(db, scene):
    return _next_numbers(db, scene.project_id, [scene.id]).get(scene.id, (1, 1))


def create_drafts(db, ctx, scene, suggestions):
    """Append to a possibly populated scene, retaining previously known aliases."""
    from app.models.identity import Project

    db.scalar(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
    drafts = list(suggestions)
    previous = (
        script_sources.previous_scene(db, scene)
        if any(d.continuity_quotes for d in drafts) else None
    )
    return _write_drafts(db, ctx, [(scene, drafts, previous)], empty=False)


def fill_empty_scenes(db, ctx, groups, previous):
    """Fill a locked script plan whose target scenes have no active shots."""
    by_position = {s.script_position: s for s in previous if s.script_position}
    stages = [
        (s, drafts, by_position.get(s.script_position - 1) if s.script_position else None)
        for s, drafts in groups
    ]
    _write_drafts(db, ctx, stages, empty=True)


def _write_drafts(db, ctx, stages, *, empty):
    starts = _next_numbers(db, ctx.project.id, [s.id for s, _, _ in stages])
    sets = []
    all_shots = []
    subject_scenes = set()
    kinds_by_scope = defaultdict(set)
    for scene, drafts, previous in stages:
        ordinal, code_number = starts.get(scene.id, (1, 1))
        shots = [
            Shot(
                project_id=ctx.project.id,
                scene_id=scene.id,
                ordinal=ordinal + i,
                code=f"{scene.code}-SH{code_number + i:03d}",
                title=draft.title or f"镜头 {ordinal + i}",
                description=draft.description,
                created_by=ctx.user.id,
            )
            for i, draft in enumerate(drafts)
        ]
        if any(d.subjects for d in drafts):
            subject_scenes.add(scene.id)
            kinds_by_scope[scene.script_id, scene.adapted_from_chapter_id].update(
                subject.type for draft in drafts for subject in draft.subjects
            )
        sets.append((scene, shots, drafts, previous))
        all_shots.extend(shots)
    db.add_all(all_shots)
    db.flush()
    members = defaultdict(list)
    scripted = {s.id for s, _, _ in stages if s.script_position and s.id in subject_scenes}
    if scripted:
        for row in db.scalars(
            select(SceneElement)
            .where(SceneElement.scene_id.in_(scripted), SceneElement.active.is_(True))
            .order_by(SceneElement.scene_id, SceneElement.kind, SceneElement.name)
        ):
            members[row.scene_id].append(row)
    catalogs = {}
    for scene, shots, drafts, previous in sets:
        names = bindings = None
        if scene.id in subject_scenes:
            scope = scene.script_id, scene.adapted_from_chapter_id
            if scope not in catalogs:
                catalogs[scope] = AssetNames(
                    db, ctx.project.id, scope_for(db, *scope), kinds=kinds_by_scope[scope]
                )
            names = catalogs[scope]
            bindings = SubjectBindings(db, scene, [], members=members[scene.id], empty=empty)
        for shot, draft in zip(shots, drafts, strict=True):
            script_sources.attach_new(db, shot, scene, draft, previous)
            apply_draft(db, scene, shot, draft, names, bindings)
    db.flush()
    return all_shots
