"""Read-only model discovery using the same catalog and adapters as the composer.

Only public capability fields cross the tool boundary. This does not probe a
provider, submit media, or grant permission to spend its credentials.
"""

import json
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from app.core.localization import display, label_ref
from app.core.permissions import can
from app.modules.generation import schemas, service
from app.modules.harness.context import revalidate_context
from app.modules.tools import registry
from app.modules.tools.capabilities import ToolPolicy, register_contract


class Models(BaseModel):
    model_config = ConfigDict(extra="forbid")
    modality: Literal["text", "image", "video", "audio"] | None = None
    offset: int = Field(default=0, ge=0, le=10000)
    limit: int = Field(default=30, ge=1, le=100)


def _prioritize(items, text):
    # Only rank already-authorized rows. A name in a goal cannot make an
    # unavailable or hidden profile selectable or change the composer default.
    if not text:
        return
    goal = text.casefold()

    def match(item):
        return max((
            len(value) for value in (item["provider"], item["name"])
            if value and value.casefold() in goal
        ), default=0)

    items.sort(key=match, reverse=True)


def _size(item):
    return len(json.dumps(item, ensure_ascii=False, default=str)) + 2


def _page(rows, args, budget):
    # Keep the tool transcript structured within runtime's 24k receipt limit.
    # A long parameter schema must not hide the pagination cursor.
    values = rows[args.offset:args.offset + args.limit]
    sizes = [_size(item) for item in values]
    if sum(sizes) <= budget:
        return values
    result = []
    remaining = budget
    for index, (item, size) in enumerate(zip(values, sizes, strict=True)):
        if size > remaining or (index > 0 and "capabilities" in item):
            summary = {
                key: value for key, value in item.items()
                if key not in {"input_capabilities", "capabilities", "param_schema"}
            }
            summary["name"] = summary["name"][:160]
            if "reason" not in item:
                if size <= budget:
                    summary["detail_offset"] = args.offset + index
                else:
                    summary["parameters_omitted"] = True
            item, size = summary, _size(summary)
        if size > remaining:
            break
        result.append(item)
        remaining -= size
    return result


def list_models(db, ctx, context, args):
    ctx = revalidate_context(db, ctx)
    models, unavailable = [], []
    # Keep the composer's order and hidden/disabled filtering. A routed model
    # replaces its hidden backing profiles, and personal services are user-owned.
    for raw in service.list_providers(db, ctx.project.id, user_id=ctx.user.id):
        row = schemas.ProviderConfigOut.model_validate(raw)
        config = row.config or {}
        modality = config.get("modality") or ("text" if row.kind == "llm" else None)
        if (
            not row.enabled
            or config.get("hidden_from_catalog")
            or modality not in {"text", "image", "video", "audio"}
            or row.kind != ("llm" if modality == "text" else "generation")
            or (args.modality and args.modality != modality)
        ):
            continue
        item = {
            "provider": row.provider_name,
            "name": row.display_name or row.provider_name,
            "kind": row.kind,
            "modality": modality,
            "scope": config.get("scope") if config.get("scope") in {"personal", "platform"}
            else "project",
            "is_default": bool(config.get("is_default")),
        }
        caps = row.catalog_capabilities
        if caps is None:
            unavailable.append({**item, "reason": display("models.configurationUnavailable")})
            continue
        if modality == "text":
            item["input_capabilities"] = caps
            item["param_schema"] = {}
        else:
            if modality not in caps["modalities"]:
                unavailable.append({**item, "reason": display("models.adapterModalityMismatch")})
                continue
            item["capabilities"] = caps
            item["param_schema"] = caps["param_schema"]
            item["generation_allowed"] = can(ctx.role, "generation.trigger")
            item["is_mock"] = config.get("protocol", row.provider_name) == "mock"
        item["available"] = True
        models.append(item)
    defaults, suggested = {}, {}
    for modality in ("text", "image", "video", "audio"):
        selected = [item for item in models if item["modality"] == modality]
        default = next((item for item in selected if item["is_default"]), None)
        defaults[modality] = default["provider"] if default else None
        suggested[modality] = (default or selected[0])["provider"] if selected else None
    goal = context.input_context.get("model_goal")
    _prioritize(models, goal)
    _prioritize(unavailable, goal)
    page = _page(models, args, 14_000)
    missing = _page(unavailable, args, 4_000)
    # Page both lists together so a long list of disabled configurations
    # cannot drop later selectable models or leave an unreachable tail.
    width = args.limit
    for rows, chunk in ((models, page), (unavailable, missing)):
        if args.offset + len(chunk) < len(rows):
            width = min(width, len(chunk))
    end = args.offset + width
    return {
        "models": page[:width],
        "total": len(models),
        "next_offset": end if end < max(len(models), len(unavailable)) else None,
        "defaults": defaults,
        "suggested": suggested,
        "unavailable": missing[:width],
        "unavailable_total": len(unavailable),
        "note": display("models.discoveryNote"),
    }


def register_tools():
    registry.register(
        registry.Tool(
            "media.models",
            label_ref("tools.listAvailableModels"),
            Models,
            group="media",
        ),
        list_models,
    )
    register_contract(
        "media.models",
        ToolPolicy(
            effect="read",
            scope="project",
            idempotency="read_only",
            cancellation="not_applicable",
            recovery="repeat_read",
            output_kind="model_catalog",
        ),
    )
