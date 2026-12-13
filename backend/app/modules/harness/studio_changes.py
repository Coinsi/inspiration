"""Creative studio proposals, never autonomous adoption or job submission."""

import uuid
from typing import Literal

from pydantic import Field
from sqlalchemy import select

from app.core.errors import CapabilityUnsupported, Conflict, NotFound
from app.core.localization import msg
from app.models.material import GeneratedMaterialState
from app.modules.canvas import schemas as canvas_schemas
from app.modules.canvas import service as canvas
from app.modules.director import schemas as director_schemas
from app.modules.director import service as director
from app.modules.harness import media_context
from app.modules.harness.authoring import Change, Model, Title, check_scope, ref, source, writable
from app.modules.harness.context import ContextReference
from app.modules.media.timing import duration
from app.modules.review import schemas as review_schemas
from app.modules.review import service as reviews
from app.modules.skill import schemas as skill_schemas
from app.modules.skill import service as skills
from app.modules.timeline import schemas as timeline_schemas
from app.modules.timeline import service as timeline
from app.modules.tools.registry import fingerprint


class CanvasDraft(Change):
    permission = "canvas.edit"
    name: str = Field(min_length=1, max_length=120)
    document: canvas_schemas.Document

    def preview(self, db, ctx, context, *, lock):
        doc, frozen, _, _ = canvas.inspect_document(
            db, ctx.project.id, self.document.model_dump(mode="json")
        )
        if not doc["nodes"]:
            raise CapabilityUnsupported(msg("authoring.emptyCanvas"))
        selected = {(str(item["id"]), item["revision"]) for item in context.skill_snapshot}
        for node in doc["nodes"]:
            if any(
                (s["id"], s["revision"]) not in selected
                for s in node["data"]["generate"].get("skills", [])
            ):
                raise CapabilityUnsupported(msg("tools.onlyTheSkillsSelectedByTheUserForThisTask"))
        return {
            "nodes": len(doc["nodes"]),
            "edges": len(doc["edges"]),
            "sources": fingerprint(frozen),
            "starts_jobs": False,
        }

    def apply(self, db, ctx, context, snapshot):
        return [
            ref(
                "canvas",
                canvas.create_canvas(
                    db, ctx, self.name, document=self.document.model_dump(mode="json")
                ),
            )
        ]


class DirectorDraft(Change):
    permission = "director.edit"
    name: str = Field(min_length=1, max_length=120)
    document: director_schemas.Document

    def apply(self, db, ctx, context, snapshot):
        return [ref("director", director.create_scene(db, ctx, self.name, self.document))]


class Transition(Model):
    type: Literal["dissolve", "fadeblack", "wipeleft"]
    duration_ms: int = Field(ge=100, le=2000)


class Clip(Model):
    generation_id: uuid.UUID
    in_point_ms: int = Field(default=0, ge=0, le=1_800_000)
    duration_ms: int = Field(ge=100, le=1_800_000)
    transition: Transition | None = None
    note: str | None = Field(default=None, max_length=240)


class Sequence(Change):
    permission = "timeline.edit"
    name: Title
    clips: list[Clip] = Field(min_length=1, max_length=100)

    def preview(self, db, ctx, context, *, lock):
        refs = [ContextReference(kind="generation", id=c.generation_id) for c in self.clips]
        sources = media_context._sources(db, ctx, refs)
        hidden = GeneratedMaterialState
        if db.scalar(
            select(hidden.generation_id)
            .where(hidden.generation_id.in_({r.id for r in refs}), hidden.deleted_at.is_not(None))
            .limit(1)
        ):
            raise NotFound(msg("generation.theMaterialIsNotFound"))
        from app.modules.harness.technical_validation import source_durations

        binding = context.input_context.get("assembly")
        durations = {} if binding else source_durations(
            db, ctx.project.id,
            ((row.id, row.output_type, blob) for row, _, blob in sources.values()),
        )
        pins, media = {}, {}
        for clip, reference in zip(self.clips, refs, strict=True):
            _, blob, info, _ = media_context._resolve(db, ctx, reference, sources=sources)
            end = clip.in_point_ms + clip.duration_ms
            if info["media_type"] == "image":
                if binding:
                    raise Conflict(msg("harness.assemblyBound"))
                if clip.in_point_ms:
                    raise CapabilityUnsupported(msg("harness.theSourcePointOfTheStaticImageMustBe"))
            elif info["media_type"] != "video" or (
                not binding and end > durations.get(reference.id, 0)
            ):
                raise CapabilityUnsupported(
                    msg("harness.theRecipeLacksValidSourceDurationOrExceedsTheFixed")
                )
            key = str(clip.generation_id)
            pins[key] = blob.hash
            if not binding:
                media[key] = {
                    "id": key, "media_type": info["media_type"], "blob_hash": blob.hash,
                    "duration_ms": durations.get(reference.id)
                    if info["media_type"] == "video" else None,
                }
        try:
            total = duration([clip.model_dump() for clip in self.clips])
        except ValueError as exc:
            raise CapabilityUnsupported(str(exc)) from exc
        if total > 1_800_000:
            raise CapabilityUnsupported(msg("timeline.theTimelineIsUpTo30MinutesLong"))
        snapshot = {"duration_ms": total, "clip_count": len(refs), "sources": fingerprint(pins)}
        if binding:
            from app.modules.harness import assembly

            # The hash-bound decoder receipt is available before thumbnails
            # and blob metadata. It pins both the order and the usable spans.
            snapshot["assembly"] = assembly.review(binding, self.clips, pins, total)
        else:
            # Reuse the authorized source rows already checked above. A clip may
            # use the same input twice with different in-points and durations.
            snapshot["clip_media"] = list(media.values())
        if context.work_id:
            snapshot["work"] = source(
                db, ctx, "work", uuid.UUID(str(context.work_id)), context=context
            )
        return snapshot

    def matches_review(self, current, reviewed):
        # A pre-upgrade manual proposal still pins all bytes via "sources"
        # and the exact trims and order via "fingerprint". Keep all checks.
        if "clip_media" not in reviewed and "clip_media" in current:
            current = {k: v for k, v in current.items() if k != "clip_media"}
        return current == reviewed

    def apply(self, db, ctx, context, snapshot):
        result = timeline.create_timeline(db, ctx, timeline_schemas.TimelineIn(name=self.name))
        timeline.set_items(
            db,
            ctx,
            result.id,
            [timeline_schemas.TimelineItemIn(**clip.model_dump()) for clip in self.clips],
            result.revision,
        )
        if context.work_id:
            from app.modules.conversation.works import TimelineLink, link_timeline

            link_timeline(
                uuid.UUID(str(context.work_id)), TimelineLink(timeline_id=result.id), ctx, db
            )
        return [ref("timeline", result)]


class NewCut(Change):
    permission = "timeline.edit"
    name: Title
    timeline_id: uuid.UUID
    kind: Literal["rough", "fine", "final"]

    def preview(self, db, ctx, context, *, lock):
        parent = source(db, ctx, "timeline", self.timeline_id, lock, context=context)
        return {"parent": parent, "finalized": False}

    def apply(self, db, ctx, context, snapshot):
        return [
            ref(
                "cut",
                timeline.create_cut(
                    db, ctx, timeline_schemas.CutIn(**self.model_dump(exclude={"summary"}))
                ),
            )
        ]


class ShotReview(Change):
    target_kinds = ("shot",)
    permission = "review.submit"
    shot_id: uuid.UUID
    comment: str | None = Field(default=None, min_length=1, max_length=3000)

    def preview(self, db, ctx, context, *, lock):
        check_scope(context, {("shot", str(self.shot_id))})
        shot = source(db, ctx, "shot", self.shot_id, lock, context=context)
        writable(shot)
        return {"parent": shot}

    def apply(self, db, ctx, context, snapshot):
        review = reviews.create_review(
            db,
            ctx,
            review_schemas.ReviewIn(
                target_id=self.shot_id,
                expected_selected_generation_id=snapshot["parent"]["selected_generation_id"],
            ),
        )
        result = [{
            **ref("review", review), "name": snapshot["parent"]["name"],
            "round_no": review.round_no, "status": review.status,
        }]
        if self.comment:
            annotation = reviews.add_annotation(
                db, ctx, review.id, review_schemas.AnnotationIn(comment=self.comment)
            )
            result.append({**ref("annotation", annotation), "name": self.comment[:100]})
        return result


class Comment(Change):
    target_kinds = ("shot",)
    permission = "review.submit"
    review_id: uuid.UUID
    comment: str = Field(min_length=1, max_length=3000)
    timecode_ms: int | None = Field(default=None, ge=0, le=86_400_000)

    def preview(self, db, ctx, context, *, lock):
        review = source(db, ctx, "review", self.review_id, lock, context=context)
        check_scope(context, {("shot", review["target_id"])} if review["name"] == "shot" else set())
        if review["status"] != "pending":
            raise Conflict(msg("authoring.reviewResolved"))
        return {"parent": review}

    def apply(self, db, ctx, context, snapshot):
        data = review_schemas.AnnotationIn(
            kind="comment" if self.timecode_ms is None else "video_timecode",
            comment=self.comment,
            timecode_ms=self.timecode_ms,
        )
        annotation = reviews.add_annotation(db, ctx, self.review_id, data)
        return [{**ref("annotation", annotation), "name": self.comment[:100]}]


class SkillDraft(Change):
    permission = "skill.edit"
    name: str = Field(min_length=1, max_length=120)
    description: str = Field(min_length=1, max_length=1000)
    instructions: str = Field(min_length=1, max_length=20000)
    category: Literal["general", "story", "character", "shot", "edit"] = "general"

    def apply(self, db, ctx, context, snapshot):
        result = skills.create(
            db,
            ctx,
            skill_schemas.SkillIn(
                name=self.name,
                description=self.description,
                instructions=self.instructions,
                category=self.category,
                source="Inspiration",
            ),
        )
        return [
            {
                "kind": "skill",
                "id": str(result["id"]),
                "name": result["name"],
                "revision": result["revision"],
            }
        ]


STUDIO_TOOLS = {
    "project.create_canvas": CanvasDraft,
    "project.create_director_scene": DirectorDraft,
    "project.create_timeline": Sequence,
    "project.create_cut": NewCut,
    "project.request_review": ShotReview,
    "project.add_comment": Comment,
    "project.create_skill": SkillDraft,
}
