# Connect an external agent to Inspiration

[简体中文](/agent-connection.md)

Open the [assistant setup guide](/for-agents/connect), choose Qoder, ChatGPT, Claude Code, WorkBuddy, or Codex, and copy the setup prompt and creative example for that client.

A local terminal or an assistant with terminal access can use the [Inspiration CLI](/for-agents/cli). Download the program for your operating system and processor. Run `inspiration --lang en methods` to browse creative methods offline. Run `inspiration login` to choose and authorize a project in your browser, then `inspiration overview` to read the storyboard. Project members review proposed changes.

1. Choose an example in the [creative method directory](/for-agents). Each example lists the required input and expected output. Automated clients can read the [JSON directory](/api/v1/creative-methods?lang=en) for stable method IDs, revisions, steps, and required tools.
2. Add the full site URL ending in `/api/v1/mcp` to your assistant using Streamable HTTP and OAuth. Sign in to Inspiration in your browser, select the projects to share and choose read-only access or permission to submit proposals for review. Copy the server URL on the connection guide. Hosted clients need a reachable HTTPS endpoint.
3. Call `list_projects` and pass the selected `project_id` to project tools. For the CLI, run `inspiration projects` and switch with `inspiration use <project-id>`.
4. An access token lasts one hour. Clients can refresh it in the background. After 30 days without renewal, authorize again. Revoke an individual grant in [Authorized apps](/account/connections). Clients that require manual Bearer tokens can still use a 30-day [project-specific connection](/projects?launch=connections).
5. Ask the assistant to call `check_connection` and verify the project name and ID. Return to the task page and send the generated instructions to your assistant. Read the specified revision with `read_creative_method`, inspect tool parameters with `list_creative_tools`, and use `invoke_creative_tool` to read data or submit a proposal.
6. Use a fresh UUID as the `request_key` for each new write proposal. Reuse it when retrying that proposal. Combine the site origin and the returned `review_path` to give the creator a review link. After approval, call `read_creative_run` to verify the result.
