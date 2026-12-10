# Inspiration creative MCP bridge

### Remote clients

Add `https://<your-site>/api/v1/mcp` as a Streamable HTTP server. The client discovers the authorization server from the resource's HTTP 401 challenge and the server's OAuth metadata. The browser asks which projects to share and whether the app may submit edits for review. Call `list_projects`, then pass a returned `project_id` to the project tools. Each request checks current membership. The user can revoke a single connection in `/account/connections`.

Public clients can POST their name, exact redirect URIs and `token_endpoint_auth_method: "none"` to the advertised registration endpoint. Use the returned client ID with the authorization code flow and S256 PKCE. Use HTTPS callbacks for web clients and a loopback callback for installed clients. Project scopes are `project:read` and `project:creative`. Use `offline_access` to request continuing access. Access tokens last one hour. Persist each rotated refresh token before sending another refresh request. A connection expires after 30 days without renewal.

### Native and identity-only integrations

Inspiration CLI and the first-party desktop client have public IDs `inspiration-cli` and `inspiration-desktop`. Bind an ephemeral port on 127.0.0.1, then open the system browser at the advertised authorization endpoint with `response_type=code`, a random state (32 random bytes in base64url), `code_challenge_method=S256`, the PKCE challenge, client ID, scope, resource and `redirect_uri=http://127.0.0.1:<port>/callback`. Validate the callback state and issuer. Exchange the code at the token endpoint with the original redirect URI, resource, client ID and verifier. Store the refresh token in the application's credential store. Revoke it at the advertised revocation endpoint on disconnect.

For account identity alone, use `resource=https://<your-site>/api/v1/oauth/userinfo` and `scope=profile offline_access`. A bearer-authenticated GET on that resource returns the account ID (`sub`) and display name (`name`). Project access requires separate consent. The downloadable CLI implements the project flow. Run `inspiration login`, `inspiration projects` and `inspiration use <project-id>`.

### Project-specific and local bridge connections

Project settings → 外部 AI 连接 also provides a Streamable HTTP endpoint and a revocable bearer token for one project. The public `/for-agents` directory has examples and instructions. This optional stdio process remains available for clients using a local bridge.

Use a separate Python 3.12 virtual environment and install `requirements.txt`. Configure the MCP client to launch its Python executable with the absolute path of `server.py`. Provide these environment variables using the client's secret configuration:

- `INSPIRATION_API_URL`: API root, e.g. `https://studio.example/api/v1`. HTTP is allowed only on localhost.
- `INSPIRATION_PROJECT_ID`: existing project UUID.
- `INSPIRATION_TOKEN`: the user's valid application access token. Its membership permissions remain enforced by the API. Replace it after expiry; never commit it to client configuration in a repository.

Tools: `check_connection`, `list_shots`, `read_creative_method`, `list_creative_tools`, `invoke_creative_tool`, `read_creative_run`, `list_creative_skills`. Use `list_shots` to read a complete storyboard in scene and shot order. Optionally pass a `scene_id` and continue with the returned `next_offset` until it is null. Read calls return project data. Write calls create a durable review request in the web Agent page. A new UUID `request_key` is required for each write; reuse it when retrying the same uncertain request. Approval uses the existing object permissions, current state check, immutable versions and execution logs. No shell, arbitrary file or SQL access is exposed.

The remote endpoint is `/api/v1/projects/{project_id}/mcp`. It accepts the project connection token issued in Settings. ChatGPT can authorize the same endpoint using OAuth with its published client metadata, S256 PKCE, and explicit per-project consent. The public `/for-agents/connect` page includes client-specific setup and creative prompts. This local bridge still uses an application access token for its REST calls. Open the review path in the web project to approve a proposal.

Verified with MCP Python SDK 2.2.0 over a real child-process stdio connection. See `docs/23-技能与外部工具验收.md` for application acceptance coverage.
