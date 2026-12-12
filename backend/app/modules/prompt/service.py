"""prompt 业务:提示词与片段 CRUD。"""
import uuid
from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.deps import ProjectContext
from app.core.errors import NotFound, Conflict
from app.core.localization import msg
from app.models.consistency import VisualIdentity
from app.models.prompt import Prompt, PromptFragment
from app.modules.prompt import schemas
from app.platform import coding


def create_prompt(db: Session, ctx: ProjectContext, data: schemas.PromptIn) -> Prompt:
    p = Prompt(
        project_id=ctx.project.id, code=coding.next_code(db, ctx.project, "prompt"),
        name=data.name, positive=data.positive, negative=data.negative,
        cover_image=data.cover_image, tags=data.tags, created_by=ctx.user.id,
    )
    db.add(p)
    db.flush()
    return p


def update_prompt(db: Session, ctx: ProjectContext, prompt_id: uuid.UUID, data: schemas.PromptUpdate) -> Prompt:
    p = db.get(Prompt, prompt_id)
    if p is None or p.project_id != ctx.project.id or p.deleted_at is not None:
        raise NotFound(msg('prompt.promptDoesNotExist'))
    return save_prompt(db, p, data)


def save_prompt(db: Session, p: Prompt, data: schemas.PromptUpdate) -> Prompt:
    for f in ("name", "positive", "negative", "tags", "cover_image"):
        v = getattr(data, f)
        if v is not None:
            setattr(p, f, v)
    db.flush()
    return p


def list_prompts(db: Session, project_id: uuid.UUID) -> list[Prompt]:
    return list(
        db.scalars(
            select(Prompt).where(Prompt.project_id == project_id, Prompt.deleted_at.is_(None))
            .order_by(Prompt.created_at.desc())
        )
    )


def create_fragment(db: Session, ctx: ProjectContext, data: schemas.FragmentIn) -> PromptFragment:
    f = PromptFragment(
        project_id=ctx.project.id, code=coding.next_code(db, ctx.project, "prompt_fragment"),
        cover_image=data.cover_image, category=data.category, name=data.name, text=data.text, created_by=ctx.user.id,
    )
    db.add(f)
    db.flush()
    return f


def list_fragments(db: Session, project_id: uuid.UUID, category: str | None = None) -> list[PromptFragment]:
    stmt = select(PromptFragment).where(
        PromptFragment.project_id == project_id, PromptFragment.deleted_at.is_(None)
    )
    if category:
        stmt = stmt.where(PromptFragment.category == category)
    return list(db.scalars(stmt.order_by(PromptFragment.created_at.desc())))


def get_fragment_for_update(db: Session, project_id: uuid.UUID, fragment_id: uuid.UUID) -> PromptFragment:
    fragment = db.scalar(select(PromptFragment).where(PromptFragment.id == fragment_id, PromptFragment.project_id == project_id).with_for_update())
    if fragment is None or fragment.deleted_at is not None:
        raise NotFound(msg('prompt.thePromptWordSegmentDoesNotExist'))
    return fragment


def update_fragment(db: Session, ctx: ProjectContext, fragment_id: uuid.UUID, data: schemas.FragmentUpdate) -> PromptFragment:
    fragment = get_fragment_for_update(db, ctx.project.id, fragment_id)
    return save_fragment(db, fragment, data)


def save_fragment(
    db: Session, fragment: PromptFragment, data: schemas.FragmentUpdate
) -> PromptFragment:
    if fragment.updated_at != data.expected_updated_at:
        raise Conflict(msg('prompt.thisSegmentHasBeenUpdatedByOtherOperationsPlease'))
    fragment.name, fragment.text, fragment.category = data.name.strip(), data.text, data.category
    if data.cover_image is not None:
        fragment.cover_image = data.cover_image
    if not fragment.name:
        raise Conflict(msg('prompt.theSegmentNameCannotBeEmpty'))
    db.flush()
    return fragment


def delete_fragment(db: Session, ctx: ProjectContext, fragment_id: uuid.UUID, expected_updated_at: datetime) -> None:
    fragment = get_fragment_for_update(db, ctx.project.id, fragment_id)
    if fragment.updated_at != expected_updated_at:
        raise Conflict(msg('prompt.thisSegmentHasBeenUpdatedByOtherOperationsPleaseService'))
    if db.scalar(select(VisualIdentity.id).where(VisualIdentity.prompt_fragment_id == fragment_id).limit(1)):
        raise Conflict(msg('prompt.theClipIsStillReferencedByTheAssetS'))
    fragment.deleted_at = datetime.now(timezone.utc)
    db.flush()
