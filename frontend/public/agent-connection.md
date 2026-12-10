# Inspiration 外部 Agent 接入

[English](/agent-connection.en.md)

从[按客户端接入](/for-agents/connect)开始。可切换 Qoder、ChatGPT、Claude Code、WorkBuddy 和 Codex，复制对应的启动提示词与完整的创作示例。

本机终端和有终端权限的助手也可以使用 [Inspiration CLI](/for-agents/cli)。按系统和芯片下载独立程序。运行 `inspiration methods` 可离线浏览内置创作方法，`inspiration login` 会打开浏览器选择和授权项目。之后可用 `inspiration overview` 读取分镜，修改提议仍由项目成员审阅。

1. 在公开的[创作方法目录](/for-agents)选择案例，查看需要提供什么、能拿到什么。自动化客户端可以直接读取 [JSON 目录](/api/v1/creative-methods)，每个方法都有固定标识、版本、步骤和所需工具。
2. 在案例中点「交给外部 Agent」，选定项目与本次对象。首次使用时打开「连接外部助手」，复制服务器地址，按所选助手完成项目令牌配置或 OAuth 授权。也可以[直接选择要连接的项目](/projects?launch=connections)。
3. Qoder、Claude Code、WorkBuddy 和 Codex 使用项目令牌。在支持 Streamable HTTP 的 MCP 客户端中填写服务器地址，将令牌设为 Bearer 凭据。有自定义请求头的客户端应发送 `Authorization: Bearer <项目令牌>`。Codex 的配置示例在项目设置中。令牌由当前项目成员签发，30 天有效，可以替换或停用。令牌只填写在客户端凭据配置中。
4. ChatGPT 网页版需要支持自定义 MCP 的工作区与公网 HTTPS 项目地址。选择 OAuth 与 CIMD，以公开客户端方式完成 S256 授权。在 Inspiration 打开的授权页核对项目并确认；可在项目设置切到 ChatGPT，查看状态或撤销授权。
5. 让助手调用 `check_connection` 核对连接的项目名称和编号。回到任务页，把生成的任务说明发送给助手。按给定版本调用 `read_creative_method`，再用 `list_creative_tools` 查询工具参数、用 `invoke_creative_tool` 读取或提交提议。
6. 每条写入提议使用新的 UUID 作为 `request_key`。重试同一条提议时复用该值。把站点地址与返回的 `review_path` 拼成审阅链接交给创作者。创作者批准后，调用 `read_creative_run` 核实结果。
