# Inspiration creative MCP bridge

Project settings → 外部 AI 连接 provides a Streamable HTTP endpoint and a revocable bearer token for one project. The public `/for-agents` directory has examples and instructions. This optional stdio process remains available for clients using a local bridge.

Use a separate Python 3.12 virtual environment and install `requirements.txt`. Configure the MCP client to launch its Python executable with the absolute path of `server.py`. Provide these environment variables using the client's secret configuration:

- `INSPIRATION_API_URL`: API root, e.g. `https://studio.example/api/v1`. HTTP is allowed only on localhost.
- `INSPIRATION_PROJECT_ID`: existing project UUID.
- `INSPIRATION_TOKEN`: the user's valid application access token. Its membership permissions remain enforced by the API. Replace it after expiry; never commit it to client configuration in a repository.

Tools: `check_connection`, `list_shots`, `read_creative_method`, `list_creative_tools`, `invoke_creative_tool`, `read_creative_run`, `list_creative_skills`. Use `list_shots` to read a complete storyboard in scene and shot order. Optionally pass a `scene_id` and continue with the returned `next_offset` until it is null. Read calls return project data. Write calls create a durable review request in the web Agent page. A new UUID `request_key` is required for each write; reuse it when retrying the same uncertain request. Approval uses the existing object permissions, current state check, immutable versions and execution logs. No shell, arbitrary file or SQL access is exposed.

The remote endpoint is `/api/v1/projects/{project_id}/mcp`. It accepts the project connection token issued in Settings. ChatGPT can authorize the same endpoint using OAuth with its published client metadata, S256 PKCE, and explicit per-project consent. The public `/for-agents/connect` page includes client-specific setup and creative prompts. This local bridge still uses an application access token for its REST calls. Open the review path in the web project to approve a proposal.

Verified with MCP Python SDK 2.2.0 over a real child-process stdio connection. See `docs/23-技能与外部工具验收.md` for application acceptance coverage.
