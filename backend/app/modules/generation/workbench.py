"""Direct creation from the workbench, using normal jobs, quotas and provenance."""

import uuid
from typing import Literal

from fastapi import APIRouter, Depends, Query
from pydantic import ConfigDict, Field, PrivateAttr, field_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.adapters.contracts import ReferenceImage, reference_error
from app.core.database import get_db
from app.core.deps import ProjectContext, get_project_context, require_action
from app.core.errors import CapabilityUnsupported, Conflict
from app.core.localization import display, msg
from app.core.media_limits import GENERATION_REFERENCE_LIMIT
from app.models.creation import Creation
from app.models.generation import Generation, GenerationJob
from app.models.identity import Project
from app.modules.generation import jobs, schemas, service, shot_references
from app.modules.generation import references as reference_media
from app.modules.generation.references import Reference

router = APIRouter(prefix="/projects/{project_id}/workbench", tags=["workbench"])
DB = Depends(get_db, scope="function")
READ = Depends(get_project_context)
RUN = Depends(require_action("generation.trigger"))


class Create(schemas.GenerateIn):
    # Internal only. HTTP and tool requests cannot supply an asset hash or a receipt.
    _continuity: dict | None = PrivateAttr(default=None)
    _shot_sources: list = PrivateAttr(default_factory=list)
    _shot_labels: list = PrivateAttr(default_factory=list)

    work_id: uuid.UUID | None = None
    model_config = ConfigDict(extra="forbid")
    request_key: uuid.UUID
    prompt_override: str = Field(min_length=1, max_length=6000)
    provider: str = Field(min_length=1, max_length=120)
    references: list[Reference] = Field(default_factory=list, max_length=GENERATION_REFERENCE_LIMIT)

    @field_validator("prompt_override")
    @classmethod
    def not_blank(cls, value):
        if not value.strip():
            raise ValueError(display('generation.pleaseFillInYourCreativeIdea'))
        return value.strip()


def prepare(db, ctx, data):
    if data.work_id:
        from app.modules.conversation.works import get as get_work

        get_work(db, ctx.project.id, data.work_id)
    provider = service._provider_instance(db, ctx.project.id, data.provider, user_id=ctx.user.id)
    items = reference_media.resolve_many(
        db,
        ctx.project.id,
        data.references,
        user_id=ctx.user.id,
        allow_audio=data.request_type == "video",
    )
    gen, refs = _prepare_input(data, provider.capabilities(), items)
    return provider, gen, refs


def _prepare_input(data, caps, items):
    if data.request_type.value not in caps.modalities:
        raise CapabilityUnsupported(msg("generation.theModelDoesNotSupportTheCurrentCreationType"))
    refs = []
    unique = set()
    for ref in data.references:
        key = (ref.source_type, ref.source_id)
        if key in unique:
            raise CapabilityUnsupported(
                msg("generation.theSameMaterialCannotBeReferencedRepeatedly")
            )
        unique.add(key)
    for ref, item in zip(data.references, items, strict=True):
        if item["kind"] == "audio" and data.request_type.value != "video":
            raise CapabilityUnsupported(
                msg("generation.theCurrentInterfaceDoesNotSupportAudioReferencesAudio")
            )
        if item["kind"] == "video" and data.request_type.value != "video":
            raise CapabilityUnsupported(
                msg("generation.theReferenceVideoCanOnlyBeUsedForVideoGeneration")
            )
        if ref.role != "reference" and (
            data.request_type.value != "video" or ref.role not in caps.features
        ):
            raise CapabilityUnsupported(
                msg("generation.theSelectedModelDoesNotSupportThisInputFor")
            )
        if ref.role != "reference" and sum(r.role == ref.role for r in data.references) > 1:
            raise CapabilityUnsupported(msg('generation.onlyOneFrameCanBeSelectedForTheFirst'))
        refs.append(
            ReferenceImage(
                blob_hash=item["blob_hash"],
                role=ref.role,
                kind=item["kind"],
                mime=item["mime"],
                duration_ms=item["duration_ms"],
                size_bytes=item["size_bytes"],
                width=item.get("width"),
                height=item.get("height"),
            )
        )
    gen = schemas.GenerateIn.model_validate(
        data.model_dump(exclude={"request_key", "references", "work_id"})
    )
    if data._continuity:
        shot_references.apply(data, gen, caps, refs)
    if problem := reference_error(refs, caps):
        raise CapabilityUnsupported(problem)
    gen.use_references = False
    # The composer exposes one reference path. Avoid combining hidden legacy fields.
    if any((gen.source_generation_id, gen.first_frame_id, gen.last_frame_id)):
        raise CapabilityUnsupported(msg('generation.selectTheImageThroughTheReferenceContent'))
    return service._validated_input(gen, caps, refs), refs


def estimate_many(db, ctx, requests, *, on_prepared=None):
    """Resolve shared inputs once, validating each prompt and price independently."""
    from app.modules.conversation.works import get as get_work
    from app.modules.generation.model_routing import quote_providers
    from app.modules.identity.preferences import guide
    from app.modules.skill.service import compose_documents, version_batches

    requests = list(requests)
    for ident in dict.fromkeys(item.work_id for item in requests if item.work_id):
        get_work(db, ctx.project.id, ident)
    direct = {} if on_prepared is not None else None
    providers = quote_providers(
        db, ctx.project.id, ctx.user.id, (item.provider for item in requests),
        direct_snapshots=direct,
    )
    limits = {key: provider.capabilities() for key, provider in providers.items()}
    skills = version_batches(
        db, ctx.project.id,
        [item.skills if item.request_type != "audio" else [] for item in requests],
        actor_id=ctx.user.id,
    )
    media = reference_media.resolve_many(
        db, ctx.project.id, [ref for item in requests for ref in item.references],
        user_id=ctx.user.id, allow_audio=any(item.request_type == "video" for item in requests),
    )
    costs, offset = [], 0
    for item, documents in zip(requests, skills, strict=True):
        end = offset + len(item.references)
        gen, refs = _prepare_input(item, limits[item.provider], media[offset:end])
        offset = end
        prompt = gen.prompt_override
        provenance = []
        if gen.request_type != "audio":
            prompt = guide(db, ctx.project.id, prompt, "generation")
            prompt, provenance = compose_documents(documents, prompt)
        provider = providers[item.provider]
        request = service._build_request(prompt, gen, refs)
        provider.validate_request(request)
        costs.append(provider.estimate_cost(request))
        if on_prepared is not None:
            model = provider.snapshot() if hasattr(provider, "snapshot") else direct[item.provider]
            on_prepared(item, request, model, provenance)
    return costs


@router.post("/estimate")
def estimate(data: Create, ctx: ProjectContext = RUN, db: Session = DB):
    return estimate_many(db, ctx, [data])[0]


@router.post("/generate", response_model=schemas.JobOut)
def generate(data: Create, ctx: ProjectContext = RUN, db: Session = DB):
    job = create_job(db, ctx, data)
    if job.status != "pending" or (job.cost_raw or {}).get("events"):
        return service.describe_job(db, job)
    return service.describe_job(db, jobs.dispatch(db, job))


def create_job(db, ctx, data):
    """Create without dispatch so callers can atomically attach business records."""
    db.scalar(select(Project).where(Project.id == ctx.project.id).with_for_update())
    payload = data.model_dump(mode="json", exclude={"request_key"})
    if payload.get("work_id") is None:
        payload.pop("work_id", None)
    prior = db.scalar(
        select(Creation).where(
            Creation.project_id == ctx.project.id,
            Creation.created_by == ctx.user.id,
            Creation.request_key == data.request_key,
        )
    )
    if prior:
        if prior.request != payload:
            raise Conflict(msg('generation.thisSubmissionHasBeenUsedForAnotherCreationPlease'))
        return db.scalar(
            select(GenerationJob)
            .where(
                GenerationJob.project_id == ctx.project.id,
                GenerationJob.target_type == "creation",
                GenerationJob.target_id == prior.id,
            )
            .order_by(GenerationJob.created_at, GenerationJob.id)
        )
    _, gen, refs = prepare(db, ctx, data)
    return _persist_job(db, ctx, data, gen, refs, payload)


def create_masked_job(db, ctx, data, target, mask):
    """Called under an agent lease. Never expose a raw mask field on Create."""
    if (
        len(data.references) != 1 or data.references[0].role != "reference"
        or data.request_type.value != "image" or data.count != 1
    ):
        raise CapabilityUnsupported(msg("mask.imageRequired"))
    db.scalar(select(Project.id).where(Project.id == ctx.project.id).with_for_update())
    _, gen, refs = prepare(db, ctx, data)
    payload = data.model_dump(mode="json", exclude={"request_key"})
    payload.update(operation="inpaint", mask_hash=mask.blob_hash)
    return _persist_job(db, ctx, data, gen, refs, payload, target=target, mask=mask)


def _persist_job(db, ctx, data, gen, refs, payload, *, target=("creation", None), mask=None):
    kind, ident = target
    if kind == "creation":
        ident = _new_creation(db, ctx, data, payload)
    else:
        ident = uuid.UUID(ident)
    job = service.submit(
        db, ctx, kind, ident, gen, extra_references=refs, defer_dispatch=True, mask=mask,
    )
    job.input_snapshot = {
        **job.input_snapshot,
        "work_id": str(data.work_id) if data.work_id else None,
        "reference_sources": shot_references.sources(data),
        **({"shot_dependencies": shot_references.lineage(data, refs)} if data._continuity else {}),
    }
    if mask:
        generation_id = data.references[0].generation_id
        job.input_snapshot["edit_source_id"] = str(generation_id) if generation_id else None
    return job


def _new_creation(db, ctx, data, payload):
    row = Creation(
        project_id=ctx.project.id,
        created_by=ctx.user.id,
        request_key=data.request_key,
        title=data.prompt_override[:120],
        work_id=data.work_id,
        request=payload,
    )
    db.add(row)
    db.flush()
    return row.id


@router.get("/creations")
def history(
    ctx: ProjectContext = READ,
    db: Session = DB,
    offset: int = Query(0, ge=0),
    work_id: uuid.UUID | None = None,
):
    if work_id:
        from app.modules.conversation.works import get as get_work

        get_work(db, ctx.project.id, work_id)
    rows = list(
        db.scalars(
            select(Creation)
            .where(Creation.project_id == ctx.project.id)
            .where(Creation.work_id == work_id if work_id else True)
            .order_by(Creation.created_at.desc(), Creation.id)
            .offset(offset)
            .limit(12)
        )
    )
    if not rows:
        return []
    from app.modules.generation.billing import reservations_for_jobs

    ids = [row.id for row in rows]
    jobs_by_target = {ident: [] for ident in ids}
    jobs = list(
        db.scalars(
            select(GenerationJob)
            .where(
                GenerationJob.project_id == ctx.project.id,
                GenerationJob.target_type == "creation",
                GenerationJob.target_id.in_(ids),
            )
            .order_by(GenerationJob.created_at.desc(), GenerationJob.id)
        )
    )
    reservations = reservations_for_jobs(db, jobs)
    for job in jobs:
        jobs_by_target[job.target_id].append(
            service.describe_job(db, job, reservations=reservations)
        )
    outputs = {ident: [] for ident in ids}
    for output in db.scalars(
        select(Generation)
        .where(
            Generation.project_id == ctx.project.id,
            Generation.target_type == "creation",
            Generation.target_id.in_(ids),
        )
        .order_by(Generation.created_at.desc(), Generation.id.desc())
    ):
        outputs[output.target_id].append(schemas.GenerationOut.model_validate(output))
    return [
        {
            "id": row.id,
            "title": row.title,
            "work_id": row.work_id,
            "request": row.request,
            "jobs": jobs_by_target[row.id],
            "outputs": outputs[row.id],
        }
        for row in rows
    ]


@router.get("/references/{reference_id}")
def reference_detail(
    reference_id: uuid.UUID,
    ctx: ProjectContext = READ,
    db: Session = DB,
    source_type: Literal["generation", "media_version", "attachment"] = "generation",
):
    field = {
        "media_version": "media_version_id",
        "generation": "generation_id",
        "attachment": "attachment_id",
    }[source_type]
    return reference_media.resolve(
        db,
        ctx.project.id,
        Reference(**{field: reference_id}),
        user_id=ctx.user.id,
        allow_audio=True,
    )


@router.get("/references")
def references(
    ctx: ProjectContext = READ,
    db: Session = DB,
    offset: int = Query(0, ge=0),
    query: str = Query("", max_length=100),
    media_type: Literal["image", "video", "audio", "all", "any"] = "image",
):
    return reference_media.catalog(
        db, ctx.project.id, query=query, media_type=media_type, offset=offset
    )
