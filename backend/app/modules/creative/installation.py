"""Create a normal project asset. A local edit always wins over a catalogue update."""

from sqlalchemy import select

from app.core import audit
from app.core.errors import Conflict
from app.core.localization import msg
from app.core.permissions import require
from app.models.creative import Installation
from app.models.prompt import Prompt, PromptFragment
from app.models.skill import CreativeSkill
from app.modules.creative import queries, service
from app.modules.creative.catalog_v1 import digest
from app.modules.prompt import schemas as prompts
from app.modules.prompt import service as prompt_service
from app.modules.skill import schemas as skills
from app.modules.skill import service as skill_service

TYPES = {"skill": CreativeSkill, "fragment": PromptFragment, "prompt": Prompt}


def _local(db, ctx, kind, local_id, *, lock=False):
    table = TYPES[kind]
    stmt = select(table).where(table.project_id == ctx.project.id, table.id == local_id)
    row = db.scalar(stmt.with_for_update() if lock else stmt)
    if not row or (row.archived if kind == "skill" else row.deleted_at):
        return None
    return row


def _fingerprint(kind, row):
    if kind == "skill":
        return digest(row.document)
    schema = prompts.PromptIn if kind == "prompt" else prompts.FragmentIn
    return digest({field: getattr(row, field) for field in schema.model_fields})


def info(db, ctx, ident, revision):
    queries.fetch(db, ctx.user, ident, revision)
    ref = db.get(Installation, (ctx.project.id, ident))
    return {"revision": ref.revision if ref else None, "local_id": ref.local_id if ref else None}


def install(db, ctx, ident, data):
    resource = service.locked(db, ident)
    kind = resource.kind
    require(ctx.role, "skill.edit" if kind == "skill" else "prompt.edit")
    _, edition, *_ = queries.fetch(db, ctx.user, ident, data.revision)
    document = {k: v for k, v in edition.document.items() if k != "sample_video"}
    binding = db.get(Installation, (ctx.project.id, ident))
    if binding:
        old = _local(db, ctx, kind, binding.local_id, lock=True)
        if old and binding.revision == data.revision:
            return {"revision": data.revision, "local_id": binding.local_id}
        if data.upgrade_from != binding.revision or data.revision < binding.revision:
            raise service.changed()
        if old and _fingerprint(kind, old) != binding.digest:
            raise Conflict(msg("creative.localEdit"))
    else:
        if data.upgrade_from:
            raise service.changed()
        old = None
        binding = Installation(project_id=ctx.project.id, resource_id=ident)
    if kind == "skill":
        if old:
            skill_service.save_locked(db, ctx, old, skills.Save(**document, revision=old.revision))
            row = old
        else:
            skill = skill_service.create(db, ctx, skills.SkillIn(**document))
            row = db.get(CreativeSkill, skill["id"])
    elif kind == "fragment":
        row = (
            prompt_service.save_fragment(
                db, old, prompts.FragmentUpdate(**document, expected_updated_at=old.updated_at)
            )
            if old
            else prompt_service.create_fragment(db, ctx, prompts.FragmentIn(**document))
        )
    else:
        row = (
            prompt_service.save_prompt(db, old, prompts.PromptUpdate(**document))
            if old
            else prompt_service.create_prompt(db, ctx, prompts.PromptIn(**document))
        )
    binding.local_id, binding.revision, binding.digest = (
        row.id,
        data.revision,
        _fingerprint(kind, row),
    )
    db.add(binding)
    audit.record(
        db,
        action="creative.install",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type=kind,
        target_id=row.id,
        detail={"revision": data.revision},
    )
    db.flush()
    return {"revision": binding.revision, "local_id": row.id}
