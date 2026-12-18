"""Narrow, versioned grants for the original project agent and public tools.

A declared contract alone does not publish an extension. Only the production
runtime owns job dispatch, billing, private dialogue and saved work grants.
"""

from app.core.errors import CapabilityUnsupported, Conflict
from app.core.localization import msg
from app.modules.tools import capabilities, registry
from app.modules.tools.contracts import ToolContext
from app.modules.tools.invocation import invoke

PUBLIC_TOOLS = frozenset({
    "project.overview", "shot.list", "object.read", "object.propose_edit",
    "library.search", "canvas.read", "job.read", "generation.request",
})
LEGACY_TOOLS = PUBLIC_TOOLS | {"present", "skill.load", "skill.read_file", "finish"}
_PROPOSALS = {"object.propose_edit": "candidate", "generation.request": "generate"}


def _permitted(name, public):
    if name not in (PUBLIC_TOOLS if public else LEGACY_TOOLS):
        return False
    tool = registry.CATALOG.get(name)
    policy = capabilities.policy_for(name)
    if not tool or not policy or policy.starts_job or policy.charges_on_invoke:
        return False
    if name in _PROPOSALS:
        return (
            tool.review and policy.effect == _PROPOSALS[name]
            and policy.scope == "target" and policy.idempotency == "proposal_only"
        )
    return not tool.review and policy.effect == "read" and policy.idempotency == "read_only"


def require_tool(name, *, public=False):
    if not _permitted(name, public):
        raise CapabilityUnsupported(msg("agent.externalToolUnavailable"))


def public_names():
    return {name for name in PUBLIC_TOOLS if _permitted(name, True)}


def context_for(run):
    return ToolContext(
        scope=run.scope or [],
        skill_snapshot=run.skill_snapshot or [],
        input_context={"conversation_id": (run.input_context or {}).get("conversation_id")},
    ) if run is not None else ToolContext()


def catalogue(ctx=None, run=None, *, public=False):
    if public:
        return registry.catalogue(names=public_names())
    scope = context_for(run)
    names = [
        name for name in LEGACY_TOOLS if _permitted(name, False)
        and capabilities.get_capability(name, ctx=ctx, context=scope).available
    ]
    return registry.catalogue(names=names)


def execute(db, ctx, run, name, arguments, *, public=False):
    require_tool(name, public=public)
    spec = registry.CATALOG[name]
    result = invoke(
        db, ctx, context_for(run), name, arguments, expected_version=spec.version,
        allowed_effects={_PROPOSALS.get(name, "read")}, propagate_errors=True,
    )
    if result.status == "failed":
        raise CapabilityUnsupported(result.error.message)
    return result.data


def contract(name):
    from app.modules.harness.plan_contracts import snapshot

    return snapshot(capabilities.get_capability(name))


def check_review(ctx, run, step):
    name = step["tool"]
    require_tool(name, public=run.engine == "external")
    if name not in _PROPOSALS:
        raise CapabilityUnsupported(msg("agent.externalToolUnavailable"))
    current = capabilities.get_capability(name, ctx=ctx, context=context_for(run))
    # Legacy v1 proposals predate contract snapshots. Their own target and price
    # checks still run inside apply_review. Never migrate those to a new version.
    original = step.get("contract")
    changed = contract(name) != original if "contract" in step else current.version != 1
    if not current.available or changed:
        raise Conflict(msg("harness.theToolVersionOrExecutionContractHasChangedConfirm"))
