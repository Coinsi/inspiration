# Inspiration 外部 Agent 接入

[English](/agent-connection.en.md)

从[按客户端接入](/for-agents/connect)开始。可切换 Qoder、ChatGPT、Claude Code、WorkBuddy 和 Codex，复制对应的启动提示词与完整的创作示例。

本机终端和有终端权限的助手也可以使用 [Inspiration CLI](/for-agents/cli)。按系统和芯片下载独立程序。运行 `inspiration methods` 可离线浏览内置创作方法，`inspiration login` 会打开浏览器选择和授权项目。之后可用 `inspiration overview` 读取分镜，修改提议仍由项目成员审阅。

1. 在公开的[创作方法目录](/for-agents)选择案例，查看需要提供什么、能拿到什么。自动化客户端可以直接读取 [JSON 目录](/api/v1/creative-methods)，每个方法都有固定标识、版本、步骤和所需工具。
2. 在助手里添加本站的 `/api/v1/mcp` 完整地址，选择 Streamable HTTP 和 OAuth。在浏览器登录 Inspiration，勾选要共享的项目，选择只读或允许提交创作提议。接入页可直接复制地址。云端助手需要可访问的 HTTPS 地址。
3. 让助手调用 `list_projects`，然后将所选的 `project_id` 传给项目工具。CLI 使用 `inspiration projects` 列出项目，使用 `inspiration use <项目编号>` 切换已授权项目。
4. 访问令牌有效期为一小时。支持刷新的客户端会在后台续期，连续 30 天未续期后需要重新授权。在[已授权的应用](/account/connections)里可以撤销单个连接。仅支持手动 Bearer 令牌的助手仍可使用[项目专用连接](/projects?launch=connections)，该令牌有效期为 30 天。
5. 让助手调用 `check_connection` 核对连接的项目名称和编号。回到任务页，把生成的任务说明发送给助手。按给定版本调用 `read_creative_method`，再用 `list_creative_tools` 查询工具参数、用 `invoke_creative_tool` 读取或提交提议。
6. 每条写入提议使用新的 UUID 作为 `request_key`。重试同一条提议时复用该值。把站点地址与返回的 `review_path` 拼成审阅链接交给创作者。创作者批准后，调用 `read_creative_run` 核实结果。
