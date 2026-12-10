"""Stdio MCP bridge; writes become review requests in the existing web app."""

import os
import uuid

import httpx
from mcp.server import MCPServer

server = MCPServer(
    "Inspiration Creative Tools",
    instructions=(
        "Read project data through the registered catalogue. Mutating tools create web review "
        "requests. Check the run for approval and completion before reporting a change. "
        "Reuse the same request_key when retrying an uncertain request."
    ),
)


def settings():
    base = os.environ.get("INSPIRATION_API_URL", "http://127.0.0.1:8003/api/v1").rstrip("/")
    project = str(uuid.UUID(os.environ["INSPIRATION_PROJECT_ID"]))
    token = os.environ.get("INSPIRATION_TOKEN", "")
    if not token:
        raise ValueError("Set INSPIRATION_TOKEN to a valid application access token")
    if not base.startswith(("https://", "http://127.0.0.1:", "http://localhost:")):
        raise ValueError("Use HTTPS for remote API servers")
    return base, project, token


async def request(method, path, data=None, *, public=False):
    base, project, token = settings()
    headers = {} if public else {"Authorization": f"Bearer {token}"}
    language = os.environ.get("INSPIRATION_LANG")
    if language:
        headers["Accept-Language"] = language
    async with httpx.AsyncClient(timeout=90, follow_redirects=False) as client:
        r = await client.request(
            method,
            f"{base}/{path}" if public else f"{base}/projects/{project}/{path}",
            headers=headers,
            json=data,
        )
    if r.is_error:
        try:
            message = r.json().get("error", {}).get("message") or f"API returned {r.status_code}"
        except ValueError:
            message = f"API returned {r.status_code}"
        raise ValueError(message)
    return r.json()


@server.tool()
async def check_connection() -> dict:
    """Verify this client's configured project before acting on a task."""
    _, project, _ = settings()
    result = await request(
        "POST", "agent/tool-invocations", {"tool": "project.overview", "arguments": {}}
    )
    return {"project_id": project, "name": result["result"]["name"]}


@server.tool()
async def list_shots(scene_id: uuid.UUID | None = None, offset: int = 0, limit: int = 50) -> dict:
    """Page through shot IDs and titles in storyboard order. Pass next_offset until null."""
    result = await request("POST", "agent/tool-invocations", {
        "tool": "shot.list",
        "arguments": {"scene_id": str(scene_id) if scene_id else None, "offset": offset, "limit": limit},
    })
    return result["result"]


@server.tool()
async def read_creative_method(method_id: str, revision: int) -> dict:
    """Read the selected public method and verify its revision."""
    import re

    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", method_id):
        raise ValueError("Invalid creative method ID")
    method = await request("GET", f"creative-methods/{method_id}", public=True)
    if method["revision"] != revision:
        raise ValueError("Creative method version changed; reopen the example")
    return method


@server.tool()
async def list_creative_tools() -> list[dict]:
    """List available project tool schemas, capabilities and review requirements."""
    rows = await request("GET", "agent/tools")
    return [
        r for r in rows if r["name"] not in ("finish", "present", "skill.load", "skill.read_file")
    ]


@server.tool()
async def invoke_creative_tool(tool: str, arguments: dict, request_key: str | None = None) -> dict:
    """Call a registered creative tool.

    Writes require a new UUID request_key and go to web review. Reuse that UUID on retries.
    """
    if request_key:
        request_key = str(uuid.UUID(request_key))
    result = await request(
        "POST",
        "agent/tool-invocations",
        {"tool": tool, "arguments": arguments, "request_key": request_key},
    )
    if result["kind"] == "review":
        _, project, _ = settings()
        result["review_path"] = f"/projects/{project}/agent?run={result['run']['id']}"
    return result


@server.tool()
async def read_creative_run(run_id: str) -> dict:
    """Read actual execution/review status and results for a project Agent run."""
    return await request("GET", f"agent/runs/{uuid.UUID(run_id)}")


@server.tool()
async def list_creative_skills(offset: int = 0) -> list[dict]:
    """Read project creative skills, versions, instructions and provenance.

    These guide the task. Project permissions and review still apply.
    """
    if offset < 0:
        raise ValueError("offset must be nonnegative")
    return await request("GET", f"skills?offset={offset}")


if __name__ == "__main__":
    settings()
    server.run(transport="stdio")
