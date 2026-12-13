"""Compact contract diagnostics for model corrections and tool receipts."""

from functools import lru_cache

from pydantic import ValidationError


@lru_cache(maxsize=256)
def schema_fields(model):
    # A validation path can contain arbitrary dictionary keys supplied by a
    # model or a user. Only property names from the declared schema are public.
    schema = model.model_json_schema()
    shapes = [schema, *schema.get("$defs", {}).values()]
    return frozenset(k for shape in shapes for k in shape.get("properties", {}))


def validation_fields(
    error: ValidationError, *, root: str, permitted=None, expected_tags=""
):
    """Omit input, URLs, arbitrary messages and validator exception text."""
    fields = []
    for issue in error.errors(include_input=False, include_url=False)[:4]:
        kind = issue["type"]
        path = issue["loc"]
        if kind in {"extra_forbidden", "invalid_key"}:
            # The unexpected name is model output too.
            path = path[:-1]
        # Pydantic reports one segment for the union and one for the plan property.
        if len(path) > 1 and path[0] == path[1] == "plan":
            path = path[1:]
        context = issue.get("ctx", {})
        if kind == "literal_error":
            kind += " " + context["expected"]
        elif kind in {"union_tag_invalid", "union_tag_not_found"}:
            tags = context.get("expected_tags") or expected_tags
            if tags:
                kind += " " + tags
        elif kind in {"too_short", "string_too_short", "too_long", "string_too_long"}:
            key = "min_length" if kind.endswith("short") else "max_length"
            if key in context:
                kind += f" {key}={context[key]}"
        if permitted is not None:
            path = [
                part if type(part) is int or part in permitted else "*" for part in path
            ]
        where = ".".join(map(str, path)) or root
        fields.append(f"{where} ({kind})")
    return ", ".join(fields)[:800]
