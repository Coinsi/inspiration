"""A model can propose an adoption, a review decision or a final cut.

Only the actor's specific, versioned review command may apply one. The
approval path runs the same domain services and permissions as the editors.
"""

import uuid
from typing import Literal

from pydantic import Field, PrivateAttr
from sqlalchemy import func, select

from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.models.generation import Generation, GenerationJob
from app.models.identity import Project
from app.models.material import GeneratedMaterialState
from app.models.review import Annotation
from app.models.shot import Shot
from app.modules.generation import adoption, jobs
from app.modules.harness import media_context
from app.modules.harness.authoring import Change, check_scope, ref, source, writable
from app.modules.harness.context import ContextReference
from app.modules.harness.project_changes import _pin
from app.modules.harness.target_plan import Destination, validate_destination_scope
from app.modules.media.timing import duration
from app.modules.review import schemas as review_schemas
from app.modules.review import service as reviews
from app.modules.timeline import service as timeline
from app.modules.tools.registry import fingerprint


def _media(db, ctx, ident):
    # Only project-visible, still playable candidates. Never carry a URL,
    # temporary token, prompt or provider snapshot in the review card.
    _, blob, info, _ = media_context._resolve(
        db, ctx, ContextReference(kind="generation", id=ident)
    )
    if info["media_type"] not in ("image", "video"):
        raise CapabilityUnsupported(msg("generation.pleaseSelectTheCompletedImageOrVideo"))
    result = db.execute(
        select(GenerationJob.status, GeneratedMaterialState.deleted_at)
        .select_from(Generation)
        .join(GenerationJob, GenerationJob.id == Generation.job_id)
        .outerjoin(GeneratedMaterialState, GeneratedMaterialState.generation_id == Generation.id)
        .where(
            Generation.project_id == ctx.project.id,
            Generation.id == ident,
            GenerationJob.project_id == ctx.project.id,
            Generation.output_blob_hash == blob.hash,
        )
    ).one_or_none()
    if not result or result.status != "succeeded":
        raise Conflict(msg("generation.waitForTheGenerationTaskToSucceedBeforeUsing"))
    if result.deleted_at:
        raise Conflict(msg("generation.restoreThisAssetFromTheTrashFirst"))
    return {
        "generation_id": str(ident),
        "blob_hash": blob.hash,
        "media_type": info["media_type"],
        "duration_ms": blob.duration_ms,
    }


def _previous(db, target, ident):
    # Deleted old footage must not prevent its replacement or leak a preview.
    if not ident:
        cover = getattr(target, "representative_blob_hash", None)
        return {"media_type": "image", "blob_hash": cover} if cover else None
    result = db.execute(
        select(Generation.output_type, Generation.output_blob_hash)
        .outerjoin(GeneratedMaterialState, GeneratedMaterialState.generation_id == Generation.id)
        .where(
            Generation.id == ident,
            Generation.project_id == target.project_id,
            Generation.target_id == target.id,
            GeneratedMaterialState.deleted_at.is_(None),
        )
    ).one_or_none()
    if result and result.output_blob_hash and result.output_type in ("image", "video"):
        return {"media_type": result.output_type, "blob_hash": result.output_blob_hash}
    return None


class AdoptMedia(Change):
    target_kinds = ("asset", "shot")
    permission = "generation.trigger"
    target: Destination
    generation_id: uuid.UUID

    def preview(self, db, ctx, context, *, lock):
        kind, ident = self.target.kind, self.target.id
        check_scope(context, {(kind, str(ident))})
        validate_destination_scope(context, {(kind, ident): self.target})
        if lock:
            # Match adoption and timeline edits: project before destination.
            db.scalar(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
        parent = source(db, ctx, kind, ident, lock, context=context)
        target = jobs.validate_target(db, ctx.project.id, kind, ident)
        if self.target.expected_updated_at != target.updated_at:
            raise Conflict(msg("projectTools.changed"))
        writable({"status": target.status})
        candidate = _media(db, ctx, self.generation_id)
        if kind == "asset" and candidate["media_type"] != "image":
            raise CapabilityUnsupported(
                msg("generation.theRepresentativeImagesOfCharactersAndScenesCanOnly")
            )
        previous = adoption.current(db, kind, target)
        return {
            "parent": parent,
            "candidate": candidate,
            "previous_id": str(previous) if previous else None,
            "previous": _previous(db, target, previous),
            "preserve_existing_clips": kind == "shot",
        }

    def apply(self, db, ctx, context, snapshot):
        result = adoption.adopt(
            db,
            ctx,
            self.generation_id,
            adoption.Adopt(
                target_type=self.target.kind,
                target_id=self.target.id,
                expected_generation_id=snapshot["previous_id"],
            ),
        )
        parent = snapshot["parent"]
        return [
            {
                "kind": self.target.kind,
                "name": parent.get("name") or parent["code"],
                "id": str(self.target.id),
                "generation_id": str(result.id),
            }
        ]


class DecideReview(Change):
    target_kinds = ("shot",)
    permission = "review.decide"
    review_id: uuid.UUID
    expected_round_no: int = Field(ge=1)
    decision: Literal["approve", "request_changes"]
    note: str = Field(min_length=1, max_length=3000)

    def preview(self, db, ctx, context, *, lock):
        row = source(db, ctx, "review", self.review_id, context=context)
        if row["name"] not in ("shot", "generation"):
            raise NotFound(msg("projectTools.notFound"))
        shot = None
        targets = set()
        if row["name"] == "shot":
            targets.add(("shot", row["target_id"]))
            # Match review.decide's shot -> review lock order.
            shot = source(db, ctx, "shot", uuid.UUID(row["target_id"]), lock, context=context)
        check_scope(context, targets)
        if lock and source(db, ctx, "review", self.review_id, True, context=context) != row:
            raise Conflict(msg("projectTools.changed"))
        if row["status"] != "pending" or row["round_no"] != self.expected_round_no:
            raise Conflict(msg("authoring.reviewResolved"))
        ident = row["generation_id"] if shot else row["target_id"]
        candidate = _media(db, ctx, uuid.UUID(ident)) if ident else None
        description = None
        if shot and not candidate:
            description = db.scalar(
                select(func.left(Shot.description, 3001)).where(
                    Shot.project_id == ctx.project.id, Shot.id == uuid.UUID(shot["id"])
                )
            )
        # A newly added annotation can change what the reviewer intended.
        annotations = db.execute(
            select(
                func.count().over().label("total"),
                func.max(Annotation.updated_at).over().label("last"),
                func.left(Annotation.comment, 240).label("comment"),
                Annotation.timecode_ms,
            )
            .where(Annotation.review_id == self.review_id)
            .order_by(Annotation.created_at.desc(), Annotation.id.desc())
            .limit(3)
        ).all()
        return {
            "review": row,
            "candidate": candidate,
            "parent": shot,
            "description": description[:3000] if description else None,
            "more_description": bool(description and len(description) > 3000),
            "annotation_count": annotations[0].total if annotations else 0,
            "last_annotation_at": annotations[0].last if annotations else None,
            "annotations": [{"text": r.comment, "timecode_ms": r.timecode_ms} for r in annotations],
            "decision": self.decision,
            "note": self.note,
            "current_selection": not shot or shot["selected_generation_id"] == ident,
        }

    def apply(self, db, ctx, context, snapshot):
        review = reviews.decide(
            db,
            ctx,
            self.review_id,
            review_schemas.DecideIn(approve=self.decision == "approve", note=self.note),
        )
        return [
            {
                **ref("review", review),
                "name": (snapshot["parent"] or {}).get("name"),
                "status": review.status,
            }
        ]


class FinalizeCut(Change):
    target_kinds = ("shot",)
    permission = "lock.baseline"
    cut_id: uuid.UUID
    expected_timeline_revision: int = Field(ge=0)
    _prepared: timeline.CutSnapshot | None = PrivateAttr(default=None)

    def preview(self, db, ctx, context, *, lock):
        prepared = timeline.prepare_cut(db, ctx, self.cut_id, lock=lock)
        cut, line = prepared.cut, prepared.timeline
        _pin(context, "cut", cut)
        _pin(context, "timeline", line)
        if line.revision != self.expected_timeline_revision:
            raise Conflict(msg("projectTools.changed"))
        check_scope(context, {("shot", str(key)) for key in prepared.shots})
        if any(shot.deleted_at for shot in prepared.shots.values()):
            raise NotFound(msg("projectTools.notFound"))
        try:
            total = duration(prepared.document["items"])
        except ValueError as exc:
            raise CapabilityUnsupported(str(exc)) from exc
        if lock:
            self._prepared = prepared
        return {
            "parent": ref("cut", cut),
            "timeline": ref("timeline", line),
            "duration_ms": total,
            "shots": len(prepared.shots),
            "cut_kind": cut.kind,
            "locks_baseline": True,
            "missing_media": sum(not c["generation_id"] for c in prepared.document["items"]),
            "tracks": {
                k: len(prepared.document[k]) for k in ("items", "visuals", "audio", "subtitles")
            },
            "content_digest": fingerprint(
                {
                    "sources": [
                        (kind, ident, value) for (kind, ident), value in prepared.versions.items()
                    ],
                    "shots": [
                        (row.id, row.updated_at, row.current_version_id)
                        for row in prepared.shots.values()
                    ],
                    "cut": cut.updated_at,
                }
            ),
        }

    def apply(self, db, ctx, context, snapshot):
        if self._prepared is None:
            raise Conflict(msg("projectTools.changed"))
        baseline = timeline.freeze_prepared_cut(db, ctx, self._prepared)
        return [
            {
                **ref("cut", self._prepared.cut),
                "baseline_id": str(baseline.id),
                "status": "locked",
                "timeline_revision": self.expected_timeline_revision,
            }
        ]


CHOICES = {
    "project.adopt_media": AdoptMedia,
    "project.decide_review": DecideReview,
    "project.finalize_cut": FinalizeCut,
}
