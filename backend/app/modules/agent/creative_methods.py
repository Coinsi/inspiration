"""Public method directory and its project-scoped Streamable HTTP MCP transport."""

import uuid
from typing import Annotated, Any
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Request, Response
from mcp.server import MCPServer
from mcp.server.mcpserver import Context
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from pydantic import Field
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.core.auth_controls import token_hash
from app.core.database import get_db
from app.core.deps import get_project_context
from app.core.errors import Forbidden, NotFound, Unauthorized
from app.core.localization import LANGUAGES, match_language, msg, render_labels
from app.modules.agent import connections, mcp_oauth, schemas, service, tools
from app.modules.skill.methods import METHODS, get_method

router = APIRouter(tags=["creative methods"])
DB = Depends(get_db, scope="function")
PUBLIC_TOOLS = {
    "project.overview",
    "shot.list",
    "object.read",
    "object.propose_edit",
    "library.search",
    "canvas.read",
    "job.read",
    "generation.request",
}


def method_language(response: Response, lang: str | None = None):
    # A public JSON link can carry the language selected in the web app.
    locale = match_language(lang) if lang else None
    if locale:
        response.headers["Content-Language"] = LANGUAGES[locale]["tag"]
    return locale


MethodLanguage = Annotated[str | None, Depends(method_language)]


@router.get("/creative-methods")
def catalogue(locale: MethodLanguage = None):
    return render_labels([{"id": slug, **method} for slug, method in METHODS.items()], locale)


@router.get("/creative-methods/{slug}")
def method_detail(slug: str, locale: MethodLanguage = None):
    return render_labels({"id": slug, **get_method(slug)}, locale)


def _project_call(request, action, project_id=None, *, write=False, listing=False):
    with Session(request.state.mcp_bind) as db, db.begin():
        bound = request.state.mcp_project
        if request.state.oauth_resource:
            grant = mcp_oauth.get_access_grant(
                db, bound, request.state.mcp_digest, request.state.oauth_resource, record=True
            )
            ctx = mcp_oauth.member(db, grant)
            if write and mcp_oauth.SCOPE not in grant.scope.split():
                raise ToolError("This connection has read-only access.")
            if bound is None:
                if listing or project_id is None:
                    projects = mcp_oauth.shared_projects(
                        db, ctx, [uuid.UUID(v) for v in grant.project_ids]
                    )
                    if listing:
                        return {"projects": projects}
                    if len(projects) != 1:
                        raise ToolError("Choose a project from list_projects and pass project_id.")
                    project_id = uuid.UUID(projects[0]["project_id"])
                if str(project_id) not in grant.project_ids:
                    raise Forbidden("Project outside the authorized selection.")
                ctx = get_project_context(project_id, ctx, db)
        else:
            ctx = connections.authenticate(db, bound, request.state.mcp_digest)
            connections.record_use(db, ctx.project.id, request.state.mcp_digest)
        if bound and project_id and project_id != bound:
            raise Forbidden("Project outside the authorized selection.")
        if listing:
            return {"projects": [{"project_id": str(ctx.project.id), "name": ctx.project.name}]}
        return action(db, ctx)


def create_server():
    server = MCPServer(
        "Inspiration",
        instructions=(
            "Use list_projects to find authorized projects. Pass project_id to project tools. "
            "Read the specified creative method and revision. "
            "Use list_shots to page through a storyboard in scene order. "
            "Use the supplied object IDs. Submit changes for human review in the project."
        ),
    )

    read_only = ToolAnnotations(read_only_hint=True, open_world_hint=False)

    @server.tool(annotations=read_only)
    async def list_projects(ctx: Context) -> dict[str, Any]:
        """List the projects this user explicitly shared with this client and can still access."""
        return await run_in_threadpool(
            _project_call, ctx.request_context.request, None, listing=True
        )

    @server.tool(annotations=read_only)
    async def check_connection(ctx: Context, project_id: uuid.UUID | None = None) -> dict[str, Any]:
        """Return the connected project ID and name to verify the task's destination."""
        return await run_in_threadpool(
            _project_call,
            ctx.request_context.request,
            lambda db, p: {"project_id": str(p.project.id), "name": p.project.name},
            project_id,
        )

    @server.tool(annotations=read_only)
    async def list_shots(
        ctx: Context,
        scene_id: uuid.UUID | None = None,
        offset: Annotated[int, Field(ge=0)] = 0,
        limit: Annotated[int, Field(ge=1, le=100)] = 50,
        project_id: uuid.UUID | None = None,
    ) -> dict[str, Any]:
        """List shot IDs and titles in storyboard order, optionally for one scene.
        Pass next_offset as offset with the same filter until it is null.
        """
        arguments = tools.ShotListArgs(scene_id=scene_id, offset=offset, limit=limit)
        data = schemas.ToolInvocation(tool="shot.list", arguments=arguments.model_dump(mode="json"))
        return await run_in_threadpool(
            _project_call,
            ctx.request_context.request,
            lambda db, p: service.invoke_external(db, p, data)["result"],
            project_id,
        )

    @server.tool(annotations=read_only)
    async def read_creative_method(method_id: str, revision: int) -> dict[str, Any]:
        """Read a public method's instructions, required materials and expected output."""
        record = method_detail(method_id)
        if record["revision"] != revision:
            raise ValueError(render_labels(msg("agent.methodRevisionChanged")))
        return record

    @server.tool(annotations=read_only)
    async def list_creative_tools() -> list[dict[str, Any]]:
        """List the supported project operations and their argument schemas."""
        return [item for item in tools.catalogue() if item["name"] in PUBLIC_TOOLS]

    @server.tool(annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False))
    async def invoke_creative_tool(
        ctx: Context,
        tool: str,
        arguments: dict,
        request_key: uuid.UUID | None = None,
        project_id: uuid.UUID | None = None,
    ) -> dict[str, Any]:
        """Execute a read or stage a write for web review. Reuse the UUID on retries."""
        if tool not in PUBLIC_TOOLS:
            raise ValueError(render_labels(msg("agent.externalToolUnavailable")))
        data = schemas.ToolInvocation(tool=tool, arguments=arguments, request_key=request_key)

        def invoke(db, p):
            result = service.invoke_external(db, p, data)
            if result["kind"] == "review":
                result["review_path"] = f"/projects/{p.project.id}/agent?run={result['run']['id']}"
            return result

        return await run_in_threadpool(
            _project_call,
            ctx.request_context.request,
            invoke,
            project_id,
            write=tools.CATALOG[tool].review,
        )

    @server.tool(annotations=read_only)
    async def read_creative_run(
        ctx: Context, run_id: uuid.UUID, project_id: uuid.UUID | None = None
    ) -> dict[str, Any]:
        """Read the status and actual result of an external proposal after human review."""

        def read(db, p):
            run = service.get_run(db, p, run_id)
            if run.engine != "external" or run.created_by != p.user.id:
                raise NotFound(msg("agent.externalProposalNotFound"))
            return service.out(run)

        return await run_in_threadpool(_project_call, ctx.request_context.request, read, project_id)

    server.streamable_http_app(stateless_http=True, json_response=True, host="0.0.0.0")
    return server


class McpResponse(Response):
    async def __call__(self, scope, receive, send):
        await scope["app"].state.creative_mcp.handle_request(scope, receive, send)


@router.api_route(
    "/projects/{project_id}/mcp", methods=["GET", "POST", "DELETE"], include_in_schema=False
)
def transport(project_id: uuid.UUID, request: Request, db: Session = DB):
    return serve_mcp(request, db, project_id)


@router.api_route("/mcp", methods=["GET", "POST", "DELETE"], include_in_schema=False)
def account_transport(request: Request, db: Session = DB):
    return serve_mcp(request, db, None)


def serve_mcp(request, db, project_id):
    origin = request.headers.get("origin")
    if origin:
        try:
            site = urlsplit(origin)
            valid_origin = site.scheme in {"http", "https"} and site.netloc == request.url.netloc
        except ValueError:
            valid_origin = False
        if not valid_origin:
            raise Forbidden(msg("agent.connectionOriginDenied"))
    scheme, _, secret = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer":
        return mcp_oauth.challenge(request, project_id)
    request.state.mcp_project = project_id
    request.state.mcp_digest = token_hash(secret)
    request.state.oauth_resource = None
    try:
        if secret.startswith("insp_oauth_"):
            request.state.oauth_resource = mcp_oauth.resource_url(request, project_id)
            mcp_oauth.authenticate(
                db, project_id, request.state.mcp_digest, request.state.oauth_resource
            )
        elif project_id and secret.startswith("insp_mcp_"):
            connections.authenticate(db, project_id, request.state.mcp_digest)
        else:
            return mcp_oauth.challenge(request, project_id)
    except Unauthorized:
        return mcp_oauth.challenge(request, project_id)
    request.state.mcp_bind = db.get_bind()
    return McpResponse()
