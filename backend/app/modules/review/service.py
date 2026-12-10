"""review 业务:评审、批注、返修与状态联动。"""

import uuid

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core import audit
from app.core.deps import ProjectContext
from app.core.errors import Conflict, NotFound
from app.core.localization import msg
from app.models.enums import ProductionStatus, ReviewStatus
from app.models.generation import Generation
from app.models.review import Annotation, Review, Revision
from app.models.shot import Shot
from app.modules.review import schemas
from app.modules.shot import service as shot_service

REVIEW_SHOT_STATUS = {
    ReviewStatus.pending: ProductionStatus.pending_review,
    ReviewStatus.approved: ProductionStatus.approved,
    ReviewStatus.rejected: ProductionStatus.revising,
}


def _latest_shot_round(db: Session, shot: Shot, generation_id: uuid.UUID | None):
    return db.scalar(
        select(Review)
        .where(
            Review.project_id == shot.project_id,
            Review.target_type == "shot",
            Review.target_id == shot.id,
            Review.generation_id == generation_id,
        )
        .order_by(Review.round_no.desc(), Review.created_at.desc(), Review.id.desc())
        .limit(1)
    )


def selected_frame_status(db: Session, shot: Shot, generation_id: uuid.UUID) -> ProductionStatus:
    """Reusing an explicitly reviewed frame also restores its own review outcome."""
    latest = _latest_shot_round(db, shot, generation_id)
    return REVIEW_SHOT_STATUS[latest.status] if latest else ProductionStatus.concept


def create_review(db: Session, ctx: ProjectContext, data: schemas.ReviewIn) -> Review:
    target_reviews = select(Review).where(
        Review.project_id == ctx.project.id,
        Review.target_type == data.target_type,
        Review.target_id == data.target_id,
    )
    generation_id = data.generation_id
    if data.target_type == "shot":
        shot = shot_service.get(db, ctx.project.id, data.target_id, lock=True)
        if (
            "expected_selected_generation_id" in data.model_fields_set
            and data.expected_selected_generation_id != shot.selected_generation_id
        ):
            raise Conflict(msg('review.theSelectedFrameHasChangedPleaseRefreshThePage'))
        generation_id = generation_id or shot.selected_generation_id
        if generation_id and generation_id != shot.selected_generation_id:
            generation = db.get(Generation, generation_id)
            if (
                not generation
                or generation.project_id != ctx.project.id
                or generation.target_type != "shot"
                or generation.target_id != shot.id
            ):
                raise NotFound(msg('review.unableToFindTheFootageVersionForThisShot'))
        if (
            generation_id == shot.selected_generation_id
            and shot.production_status != ProductionStatus.in_cut
        ):
            shot.production_status = ProductionStatus.pending_review
        last = _latest_shot_round(db, shot, generation_id)
        if last and last.status == ReviewStatus.pending:
            return last
    last_round = db.scalar(target_reviews.with_only_columns(func.max(Review.round_no)))
    r = Review(
        project_id=ctx.project.id,
        target_type=data.target_type,
        target_id=data.target_id,
        generation_id=generation_id,
        status=ReviewStatus.pending,
        round_no=(last_round or 0) + 1,
        requested_by=ctx.user.id,
    )
    db.add(r)
    db.flush()
    audit.record(
        db,
        action="review.create",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type=data.target_type,
        target_id=data.target_id,
        detail={"review": str(r.id)},
    )
    return r


def _get_review(db: Session, project_id: uuid.UUID, review_id: uuid.UUID) -> Review:
    r = db.get(Review, review_id)
    if r is None or r.project_id != project_id:
        raise NotFound(msg('review.theReviewDoesnTExist'))
    return r


def add_annotation(
    db: Session, ctx: ProjectContext, review_id: uuid.UUID, data: schemas.AnnotationIn
) -> Annotation:
    r = _get_review(db, ctx.project.id, review_id)
    a = Annotation(
        review_id=r.id,
        kind=data.kind,
        geometry=data.geometry,
        timecode_ms=data.timecode_ms,
        comment=data.comment,
        author_id=ctx.user.id,
    )
    db.add(a)
    db.flush()
    return a


def list_annotations(db: Session, project_id: uuid.UUID, review_id: uuid.UUID) -> list[Annotation]:
    _get_review(db, project_id, review_id)
    return list(
        db.scalars(
            select(Annotation)
            .where(Annotation.review_id == review_id)
            .order_by(Annotation.created_at)
        )
    )


def list_reviews(
    db: Session, project_id: uuid.UUID, target_type: str, target_id: uuid.UUID
) -> list[Review]:
    return list(
        db.scalars(
            select(Review)
            .where(
                Review.project_id == project_id,
                Review.target_type == target_type,
                Review.target_id == target_id,
            )
            .order_by(Review.round_no, Review.created_at, Review.id)
        )
    )


def decide(
    db: Session, ctx: ProjectContext, review_id: uuid.UUID, data: schemas.DecideIn
) -> Review:
    r = _get_review(db, ctx.project.id, review_id)
    shot = (
        shot_service.get(db, ctx.project.id, r.target_id, lock=True)
        if r.target_type == "shot"
        else None
    )
    db.refresh(r, with_for_update=True)
    if r.status != ReviewStatus.pending:
        raise Conflict(msg('review.thisReviewHasBeenClosed'))
    r.decision = data.note
    r.resolved_at = func.now()
    r.reviewer_id = ctx.user.id
    r.status = ReviewStatus.approved if data.approve else ReviewStatus.rejected

    if shot:
        if (
            r.generation_id == shot.selected_generation_id
            and shot.production_status != ProductionStatus.in_cut
        ):
            # Older databases could have multiple pending rounds for the same version.
            if _latest_shot_round(db, shot, r.generation_id) == r:
                shot.production_status = REVIEW_SHOT_STATUS[r.status]
        if not data.approve:
            db.add(Revision(review_id=r.id, shot_id=shot.id, round_no=r.round_no, note=data.note))

    audit.record(
        db,
        action="review.decide",
        user_id=ctx.user.id,
        project_id=ctx.project.id,
        target_type=r.target_type,
        target_id=r.target_id,
        detail={"approve": data.approve, "round": r.round_no},
    )
    db.flush()
    return r
