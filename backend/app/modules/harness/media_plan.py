"""Compile independent chat generations into ordinary, reviewable task nodes."""

from typing import Literal

from pydantic import Field, model_validator

from app.core.errors import Forbidden
from app.core.localization import msg
from app.modules.harness import schemas
from app.modules.harness.media_tools import GenerateArgs
from app.modules.tools.registry import fingerprint

TOOL = "media.plan"


class Item(GenerateArgs):
    request_type: Literal["image", "video", "audio"]
    prompt: str = Field(min_length=1, max_length=6000)

    @model_validator(mode="after")
    def usable(self):
        self.prompt = self.prompt.strip()
        if not self.prompt:
            raise ValueError("empty prompt")
        return self


class Request(schemas.Strict):
    summary: str = Field(min_length=1, max_length=1000)
    items: list[Item] = Field(min_length=1, max_length=64)


def propose(db, ctx, context, args):
    # Never submit from this read tool. The coordinator binds the quote under
    # its lease, then the normal control endpoint authorizes the frozen plan.
    if not context.input_context.get("conversation_id"):
        raise Forbidden(msg("harness.planInChatOnly"))
    tasks = []
    seen = set()
    for index, item in enumerate(args.items, 1):
        arguments = item.model_dump(mode="json")
        key = fingerprint({k: v for k, v in arguments.items() if k != "count"})
        if key in seen:
            from app.core.errors import CapabilityUnsupported

            raise CapabilityUnsupported(msg("harness.combineIdentical"))
        seen.add(key)
        tasks.append(schemas.TaskSpec(
            key=f"generation_{index}",
            goal=item.prompt[:160],
            kind="tool",
            tool="media.generate",
            arguments=arguments,
            expected_output="artifact",
        ))
    plan = schemas.Plan(summary=args.summary, tasks=tasks)
    return {
        "plan": plan.model_dump(mode="json"), "submitted": False, "proposed_tasks": len(tasks)
    }


def signature(plan):
    # Reordering, relabeling or repeating an approval is not a new creative intent.
    return fingerprint(sorted(fingerprint(task.arguments) for task in plan.tasks))
