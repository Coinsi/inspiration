"""Compile independent chat generations into ordinary, reviewable task nodes."""

from typing import Literal

from pydantic import Field, model_validator

from app.core.errors import CapabilityUnsupported, Forbidden
from app.core.localization import msg
from app.modules.harness import schemas, video_timing
from app.modules.harness.media_tools import GenerateArgs
from app.modules.tools.registry import fingerprint

TOOL = "media.plan"


class Item(GenerateArgs):
    request_type: Literal["image", "video", "audio"]
    prompt: str = Field(min_length=1, max_length=6000)

    copies: int = Field(default=1, ge=1, le=64, strict=True)
    min_duration_ms: int | None = Field(
        default=None, strict=True, gt=0, le=1_800_000, exclude_if=lambda x: x is None,
    )
    max_duration_ms: int | None = Field(
        default=None, strict=True, gt=0, le=1_800_000, exclude_if=lambda x: x is None,
    )

    def limits(self):
        return self.model_dump(include={"min_duration_ms", "max_duration_ms"}, exclude_none=True)

    def generation(self):
        # count belongs to a single provider request. Independent copies
        # receive distinct task IDs and business keys only after approval.
        return GenerateArgs.model_validate(
            self.model_dump(exclude={"copies", "min_duration_ms", "max_duration_ms"})
        )

    @model_validator(mode="after")
    def usable(self):
        video_timing.normalize(self)
        if limits := self.limits():
            if self.request_type != "video" or "duration" not in self.provider_params:
                raise ValueError("Video timing limits require a nominal provider_params.duration")
            if not video_timing.within_bounds(self.provider_params["duration"] * 1000, limits):
                raise ValueError("Choose a supported duration within the requested bounds")
        self.prompt = self.prompt.strip()
        if not self.prompt:
            raise ValueError("empty prompt")
        return self


class Batch(schemas.Strict):
    items: list[Item] = Field(min_length=1, max_length=64)

    @model_validator(mode="after")
    def bounded(self):
        if sum(i.copies for i in self.items) > 64:
            raise ValueError("At most 64 independent requests in one batch")
        # Prevent a small model response from multiplying a large nested
        # provider payload into multi-megabyte plan and review snapshots.
        size = sum(len(i.model_dump_json(exclude={"copies"})) * i.copies for i in self.items)
        if size > 128_000:
            raise ValueError("Reduce the expanded size of this batch")
        return self


class Request(Batch):
    summary: str = Field(min_length=1, max_length=1000)


def propose(db, ctx, context, args):
    # Never submit from this read tool. The coordinator binds the quote under
    # its lease, then the normal control endpoint authorizes the frozen plan.
    if not context.input_context.get("conversation_id"):
        raise Forbidden(msg("harness.planInChatOnly"))
    tasks = []
    seen = set()
    timings, original = video_timing.match(context.input_context.get("story_timings"), args.items)
    shots = context.input_context.get("story_shots")
    if shots and (len(shots) != len(args.items) or any(i.copies != 1 for i in args.items)):
        raise CapabilityUnsupported(msg("harness.shotBatchCount"))
    for index, item in enumerate(args.items):
        arguments = item.generation().model_dump(mode="json")
        options = arguments["provider_params"]
        if index in timings:
            options["duration"] = timings[index]
        # Check the requested medium on first decode. A matching delivery can
        # then reuse that exact receipt without opening the file a second time.
        required = video_timing.acceptance(
            item.request_type, options, {"media_type": item.request_type, **item.limits()}
        )
        key = fingerprint({k: v for k, v in arguments.items() if k != "count"})
        if shots:
            key = (key, shots[index])
        if key in seen:
            raise CapabilityUnsupported(msg("harness.combineIdentical"))
        seen.add(key)
        for _ in range(item.copies):
            tasks.append(schemas.TaskSpec(
                key=f"generation_{len(tasks) + 1}",
                goal=item.prompt[:160],
                kind="tool",
                tool="media.generate",
                arguments=arguments,
                expected_output="artifact",
                output_requirements=required,
            ))
    plan = schemas.Plan(summary=args.summary, tasks=tasks)
    return {
        "plan": plan.model_dump(mode="json"), "submitted": False, "proposed_tasks": len(tasks),
        **({"shot_seconds": original} if original else {}),
    }


def signature(plan, outline=None):
    # Identical camera movements on different batches of shots are distinct.
    # Keep previously stored single-batch signatures valid on deployment.
    if outline and outline.get("window"):
        if len(outline.get("shots", [])) != len(plan.tasks):
            raise CapabilityUnsupported(msg("harness.shotBatchCount"))
        return fingerprint([
            (shot["id"], task.arguments)
            for shot, task in zip(outline["shots"], plan.tasks, strict=True)
        ])
    # Reordering, relabeling or repeating an approval is not a new creative intent.
    return fingerprint(sorted(fingerprint(task.arguments) for task in plan.tasks))
