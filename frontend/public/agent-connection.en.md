# Connect an external agent to Inspiration

[简体中文](/agent-connection.md)

Open the [assistant setup guide](/for-agents/connect), choose Qoder, ChatGPT, Claude Code, WorkBuddy, or Codex, and copy the setup prompt and creative example for that client.

A local terminal or an assistant with terminal access can use the [Inspiration CLI](/for-agents/cli). Download the program for your operating system and processor. Run `inspiration --lang en methods` to browse creative methods offline. Run `inspiration login` to choose and authorize a project in your browser, then `inspiration overview` to read the storyboard. Project members review proposed changes.

1. Choose an example in the [creative method directory](/for-agents). Each example lists the required input and expected output. Automated clients can read the [JSON directory](/api/v1/creative-methods?lang=en) for stable method IDs, revisions, steps, and required tools.
2. Choose **Send to an external agent**, then select your project and the objects for this task. On first use, open **Connect an external assistant**, copy the server URL, and configure a project token or authorize via OAuth as directed for your client. You can also [choose a project directly](/projects?launch=connections).
3. Qoder, Claude Code, WorkBuddy, and Codex use project tokens. In an MCP client that supports Streamable HTTP, enter the server URL and supply the token as a Bearer credential. Clients with custom headers should send `Authorization: Bearer <project-token>`. Project settings include a Codex configuration example. A project member issues the token. It is valid for 30 days and can be replaced or revoked. Enter the token only in the client’s credential settings.
4. ChatGPT on the web requires a workspace that supports custom MCP and a publicly accessible HTTPS project URL. Select OAuth with CIMD and use S256 as a public client. Check the project and approve access on the Inspiration authorization page. Select ChatGPT in project settings to view or revoke access.
5. Ask the assistant to call `check_connection` and verify the project name and ID. Return to the task page and send the generated instructions to your assistant. Read the specified revision with `read_creative_method`, inspect tool parameters with `list_creative_tools`, and use `invoke_creative_tool` to read data or submit a proposal.
6. Use a fresh UUID as the `request_key` for each new write proposal. Reuse it when retrying that proposal. Combine the site origin and the returned `review_path` to give the creator a review link. After approval, call `read_creative_run` to verify the result.
