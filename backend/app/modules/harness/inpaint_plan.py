"""Prepare a masked edit and bind its exact source, selection, price and routes.

An agent can request a preview. Only a user command with the preview identity
can turn it into a billable media.generate step. No image bytes or URLs enter
workflow history, the transcript or the model context through this tool.
"""

import base64
import hashlib
import hmac
import io
import uuid
from dataclasses import dataclass

from PIL import Image, ImageOps
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import String, cast, select

from app.adapters.contracts import ReferenceImage
from app.core.config import settings
from app.core.errors import CapabilityUnsupported, Conflict, Forbidden, NotFound
from app.core.localization import label_ref, msg, render_labels
from app.core.permissions import require
from app.models.generation import Generation
from app.models.harness import ProductionRun, ProductionTask
from app.models.storage import Blob
from app.modules.generation import editing, references, workbench
from app.modules.generation import schemas as generation_schemas
from app.modules.generation import service as generation
from app.modules.generation.model_routing import quote_providers
from app.modules.harness import schemas
from app.modules.harness.media_tools import GenerateArgs, _create_request, _points
from app.modules.identity.preferences import guide
from app.modules.tools.registry import fingerprint
from app.storage import cas


class Stroke(generation_schemas.MaskStroke):
    model_config = ConfigDict(extra="forbid")


class MaskPlan(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, allow_inf_nan=False)
    provider: str = Field(min_length=1, max_length=120)
    prompt: str = Field(min_length=1, max_length=6000)
    reference: references.Reference
    expected_blob_hash: str = Field(pattern=r"^[0-9a-f]{64}$")
    strokes: list[Stroke] = Field(min_length=1, max_length=64)

    @field_validator("reference")
    @classmethod
    def one_image(cls, value):
        if value.role != "reference":
            raise ValueError(render_labels(msg("mask.imageRequired")))
        return value

    @field_validator("strokes")
    @classmethod
    def bounded(cls, value):
        if sum(len(stroke.points) for stroke in value) > 1500:
            raise ValueError(
                render_labels(msg("generation.theBrushTrajectoryIsTooComplexPleaseSimplifyThe"))
            )
        return value


@dataclass
class Proposal:
    plan: schemas.Plan
    estimates: dict
    binding: dict

    @property
    def digest(self):
        return fingerprint(self.binding)


def _sha(data):
    return hashlib.sha256(data).hexdigest()


def _source(db, ctx, args):
    ref = args.reference
    item = references.resolve(db, ctx.project.id, ref, user_id=ctx.user.id)
    if item["kind"] != "image":
        raise CapabilityUnsupported(msg("mask.imageRequired"))
    if item["blob_hash"] != args.expected_blob_hash:
        raise Conflict(msg("mask.changed"))
    if item["size_bytes"] > 32 * 1024 * 1024:
        raise CapabilityUnsupported(msg("mask.imageSize"))
    # Asset/shot candidates keep their originating target. Ad hoc generations,
    # private attachments and fixed library versions get their own creation.
    target = ("creation", None)
    if ref.generation_id:
        kind, ident = db.execute(
            select(Generation.target_type, Generation.target_id).where(
                Generation.id == ref.generation_id, Generation.project_id == ctx.project.id
            )
        ).one()
        if kind in {"asset", "shot"}:
            target = kind, str(ident)
    return item, target


def _selection(db, args, *, preview=False):
    """Use the same rasterizer for quote, preview and provider payload."""
    blob = db.get(Blob, args.expected_blob_hash)
    try:
        data = cas.read_bytes(blob)
        if _sha(data) != args.expected_blob_hash:
            raise Conflict(msg("mask.changed"))
        with Image.open(io.BytesIO(data)) as source:
            size = source.size
            mask = editing.draw_mask(size, args.strokes)
            if getattr(source, "n_frames", 1) != 1 or source.getexif().get(274, 1) != 1:
                raise CapabilityUnsupported(msg("mask.orientation"))
            source.load()
            if not preview:
                return size, mask, None
            with Image.open(io.BytesIO(mask)) as selection:
                coverage = ImageOps.invert(selection.getchannel("A"))
            source.thumbnail((960, 960), Image.Resampling.LANCZOS)
            image = Image.new("RGB", source.size, (35, 37, 40))
            rgba = source.convert("RGBA")
            image.paste(rgba, mask=rgba.getchannel("A"))
            reduced = coverage.resize(image.size, Image.Resampling.BOX)
            alpha = reduced.point(lambda a: a * 0.62)
            image.paste((236, 173, 53), (0, 0, *image.size), alpha)
            output = io.BytesIO()
            image.save(output, "JPEG", quality=90)
            # The high contrast view remains legible on amber backgrounds.
            contrast = io.BytesIO()
            reduced.save(contrast, "PNG")
            return size, mask, {
                "image": base64.b64encode(output.getvalue()).decode("ascii"),
                "selection": base64.b64encode(contrast.getvalue()).decode("ascii"),
            }
    except (CapabilityUnsupported, Conflict):
        raise
    except (ValueError, OSError, Image.DecompressionBombError) as exc:
        raise CapabilityUnsupported(
            msg("generation.unableToReadTheOriginalImagePleaseCheckTheMaterial")
        ) from exc


def _identity(snapshot):
    """Load balancing may reorder the same eligible routes between quotes."""
    if route := snapshot.get("routing"):
        return fingerprint(
            [
                route["model_id"],
                route["revision"],
                sorted(
                    (r["profile_id"], r["channel_revision"], r["endpoint_hash"], r["model_profile"])
                    for r in route["candidates"]
                ),
            ]
        )
    return fingerprint(
        {key: snapshot.get(key) for key in ("model_profile", "endpoint_hash", "personal_service")}
    )


def _compile(db, ctx, context, args):
    require(ctx.role, "agent.run")
    require(ctx.role, "generation.trigger")
    item, target = _source(db, ctx, args)
    provider = quote_providers(db, ctx.project.id, ctx.user.id, [args.provider])[args.provider]
    caps = provider.capabilities()
    if "inpaint" not in caps.features:
        raise CapabilityUnsupported(msg("generation.inpaintUnsupported"))
    size, mask, _ = _selection(db, args)
    dimensions = f"{size[0]}x{size[1]}"
    # Some routed providers expose only an automatic output size. Never send
    # an arbitrary size outside the selected model's declared parameter set.
    sizes = caps.param_schema.get("size", {}).get("enum", [])
    params = {}
    if not caps.strict_parameters or dimensions in sizes:
        params["size"] = dimensions
    elif "auto" in sizes:
        params["size"] = "auto"
    arguments = GenerateArgs(
        provider=args.provider,
        prompt=args.prompt,
        provider_params=params,
        references=[args.reference],
        work_id=context.work_id,
    )
    data = _create_request(context, arguments, uuid.UUID(int=0))
    gen, refs = workbench._prepare_input(data, caps, [item])
    prompt = guide(db, ctx.project.id, args.prompt, "generation")
    request = generation._build_request(prompt, gen, refs)
    request.mask = ReferenceImage(blob_hash=_sha(mask), role="mask")
    provider.validate_request(request)
    points = _points(provider.estimate_cost(request).points)
    snapshot = (
        provider.snapshot()
        if hasattr(provider, "snapshot")
        else (generation.model_snapshot(db, ctx.project.id, args.provider))
    )
    binding = {
        "request": args.model_dump(mode="json"),
        "target_type": target[0],
        "target_id": target[1],
        "mask_hash": request.mask.blob_hash,
        "prompt_hash": fingerprint(prompt),
        "model": _identity(snapshot),
        "points": str(points),
        "params": request.provider_params,
        "size": list(size),
    }
    step = schemas.TaskSpec(
        key="masked_image",
        goal=label_ref("mask.goal", title=item["title"]),
        kind="tool",
        tool="media.generate",
        expected_output="artifact",
        arguments=arguments.model_dump(mode="json"),
    )
    estimate = {
        "estimated_points": float(points),
        "request_type": "image",
        "reference_count": 1,
        "requires_execution_authorization": True,
        "submitted": False,
        "inpaint": {
            "title": item["title"],
            "target_type": target[0],
            "size": list(size),
            "preview_key": fingerprint(binding),
        },
    }
    return Proposal(
        schemas.Plan(summary=label_ref("mask.summary"), tasks=[step]),
        {step.key: estimate},
        binding,
    )


def propose(db, ctx, context, args):
    proposal = _compile(db, ctx, context, args)
    return {
        "submitted": False,
        "approval": {
            "request": args.model_dump(mode="json"),
            "digest": proposal.digest,
            "plan": proposal.plan.model_dump(mode="json"),
            "estimates": proposal.estimates,
            "mask_hash": proposal.binding["mask_hash"],
        },
    }


def _review_id(user_id, task_id, digest):
    # Stateless across API replicas. A task id and public estimate alone
    # cannot be turned into the token of a fetched preview.
    message = f"mask-review-v1/{user_id}/{task_id}/{digest}".encode()
    signature = hmac.digest(settings.secret_key.encode(), message, "sha256")
    return uuid.UUID(bytes=signature[:16], version=4)


def preview(db, ctx, run_id, preview_key):
    require(ctx.role, "generation.trigger")
    run, task = ProductionRun, ProductionTask
    row = db.execute(
        select(task.id, task.state["pending_inpaint"].label("pending"))
        .join(run, run.id == task.run_id)
        .where(
            run.id == run_id,
            run.project_id == ctx.project.id,
            run.created_by == ctx.user.id,
            run.conversation_id.is_not(None),
            run.status == "needs_plan_approval",
            task.status == "waiting_plan",
            run.context["pending_plan_task_id"].astext == cast(task.id, String),
            task.state["pending_inpaint"]["digest"].astext == preview_key,
        )
        .limit(2)
    ).all()
    if len(row) != 1:
        raise NotFound(msg("mask.expired"))
    parent, pending = row[0]
    args = MaskPlan.model_validate(pending["request"])
    _source(db, ctx, args)
    _, mask, image = _selection(db, args, preview=True)
    if _sha(mask) != pending["mask_hash"]:
        raise Conflict(msg("mask.changed"))
    return {**image, "review_id": str(_review_id(ctx.user.id, parent, preview_key))}


def review(db, ctx, run, parent, plan, review_id):
    from app.modules.harness.plan_contracts import assert_frozen_tool, tool_context

    pending = parent.state["pending_inpaint"]
    if review_id != _review_id(ctx.user.id, parent.id, pending["digest"]):
        raise Conflict(msg("mask.reviewFirst"))
    context = tool_context(run, parent.specification)
    contract = parent.state.get("contract") or parent.specification.get("contract", {})
    assert_frozen_tool("media.inpaint_plan", contract, ctx=ctx, context=context)
    proposal = _compile(db, ctx, context, MaskPlan.model_validate(pending["request"]))
    if proposal.digest != pending["digest"] or proposal.plan != plan:
        raise Conflict(msg("mask.changed"))
    return proposal


def bind(db, ctx, run, tasks, proposal):
    (task,) = tasks
    task.specification = {**task.specification, "inpaint_binding": proposal.binding}


def validate_job(task, job, snapshot):
    """Fence changes at submit and on receipt, including altered mask bytes."""
    binding = task.specification.get("inpaint_binding")
    if not binding:
        raise Forbidden(msg("mask.reviewFirst"))
    request = binding["request"]
    source = request["reference"]
    if (
        job.provider != request["provider"]
        or job.target_type != binding["target_type"]
        or (binding["target_id"] and str(job.target_id) != binding["target_id"])
        or snapshot.get("mask") != {"role": "mask", "blob_hash": binding["mask_hash"]}
        or snapshot.get("operation") != "inpaint"
        or snapshot.get("count") != 1
        or snapshot.get("request_type") != "image"
        or snapshot.get("reference_sources") != [source]
        or snapshot.get("references")
        != [{"role": "reference", "kind": "image", "blob_hash": request["expected_blob_hash"]}]
        or snapshot.get("provider_params") != binding["params"]
        or _identity(snapshot) != binding["model"]
        or fingerprint(snapshot.get("prompt")) != binding["prompt_hash"]
        or _points(job.estimated_cost) != _points(binding["points"])
    ):
        raise Conflict(msg("mask.changed"))


def submit(db, ctx, run, task, args, data, binding):
    if (
        task.state.get("plan_grant") not in run.context.get("plan_grants", [])
        or args.model_dump(mode="json") != task.specification["arguments"]
        or fingerprint(binding)
        != task.specification["contract"]["preflight"]["inpaint"]["preview_key"]
    ):
        raise Forbidden(msg("mask.reviewFirst"))
    approved = MaskPlan.model_validate(binding["request"])
    _, target = _source(db, ctx, approved)
    if target != (binding["target_type"], binding["target_id"]):
        raise Conflict(msg("mask.changed"))
    size, mask, _ = _selection(db, approved)
    if _sha(mask) != binding["mask_hash"] or list(size) != binding["size"]:
        raise Conflict(msg("mask.changed"))
    material = cas.put_bytes(db, mask, "image/png", width=size[0], height=size[1])
    job = workbench.create_masked_job(
        db, ctx, data, target, ReferenceImage(blob_hash=material.hash, role="mask")
    )
    validate_job(task, job, job.input_snapshot)
    return job
