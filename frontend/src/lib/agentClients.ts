export const agentClients = [
  {
    id: "qoder",
    name: "Qoder",
    docs: "https://docs.qoder.com/qoderwork/connectors",
    steps:
      "在 QoderWork 打开「扩展 → 连接器」，或在 Qoder IDE 打开「设置 → MCP → 我的服务器」。添加远程 MCP，填写项目地址，并将 Authorization 请求头设为 Bearer 加一个空格和项目令牌。",
    format: "连接器表单",
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    docs: "https://developers.openai.com/api/docs/guides/custom-mcp-server",
    steps:
      "在 ChatGPT 网页版的插件或应用设置中添加自定义 MCP，粘贴项目的公网 HTTPS 地址。认证选 OAuth，客户端注册选 CIMD（客户端 ID 元数据文档）。在 Inspiration 授权页确认项目，再回到对话中启用该应用。",
    format: "OAuth 授权",
  },
  {
    id: "claude",
    name: "Claude Code",
    docs: "https://code.claude.com/docs/en/mcp",
    steps:
      "把项目连接页的配置加入当前工作目录的 .mcp.json，将令牌保存在环境变量 INSPIRATION_MCP_TOKEN。重新打开 Claude Code，确认启用这个服务器，再用 /mcp 检查连接。",
    format: "HTTP MCP 配置",
  },
  {
    id: "workbuddy",
    name: "WorkBuddy",
    docs: "https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Connector",
    steps:
      "在 WorkBuddy 的「连接器」管理页添加自定义连接器。选远程 HTTP，填写项目的服务器地址和 Authorization 请求头，保存后在当前任务中启用。支持 JSON 的编辑器也可使用项目连接页的配置。",
    format: "自定义连接器",
  },
  {
    id: "codex",
    name: "Codex",
    docs: "https://developers.openai.com/codex/mcp/",
    steps:
      "把项目连接页的 TOML 加入 Codex 的 config.toml，将项目令牌保存在客户端环境变量 INSPIRATION_MCP_TOKEN 中。重新打开 Codex 后，在 MCP 列表中查看 Inspiration。",
    format: "TOML 配置",
  },
] as const;

export type AgentClientId = (typeof agentClients)[number]["id"];
export function agentClient(id: string | null) {
  return agentClients.find((item) => item.id === id) ?? agentClients[0];
}

export const connectionClients = [
  ...agentClients,
  {
    id: "cli",
    name: "Inspiration CLI",
    steps: "把服务器地址和项目令牌复制到本机终端，运行 check 核对项目。",
  },
] as const;
export type ConnectionClientId = (typeof connectionClients)[number]["id"];
export function connectionClient(id: string | null) {
  return connectionClients.find((item) => item.id === id) ?? agentClients[0];
}

export function connectionPicker(id: ConnectionClientId) {
  return `/projects?launch=connections&client=${id}`;
}

export function cliSystem(value: string | null) {
  if (value === "windows" || value === "unix") return value;
  return /Windows/i.test(navigator.userAgent) ? "windows" : "unix";
}

export function cliShellArgument(value: string, system: string | null) {
  const escapedQuote = cliSystem(system) === "windows" ? "''" : `'"'"'`;
  return "'" + value.replace(/'/g, escapedQuote) + "'";
}

export function clientConfig(
  id: ConnectionClientId,
  endpoint: string,
  system: string | null = null,
) {
  if (id === "cli")
    return (
      (cliSystem(system) === "windows" ? "python" : "python3") +
      " inspiration.py --endpoint " +
      cliShellArgument(endpoint, system) +
      " check"
    );
  if (id === "chatgpt") return endpoint;
  if (id === "codex")
    return `[mcp_servers.inspiration]\nurl = ${JSON.stringify(endpoint)}\nbearer_token_env_var = "INSPIRATION_MCP_TOKEN"`;
  const type = id === "qoder" ? "streamable-http" : id === "workbuddy" ? "streamableHttp" : "http";
  return JSON.stringify(
    {
      mcpServers: {
        inspiration: {
          type,
          url: endpoint,
          headers: {
            Authorization:
              id === "claude" ? "Bearer ${INSPIRATION_MCP_TOKEN}" : "Bearer <项目令牌>",
          },
        },
      },
    },
    null,
    2,
  );
}

export function connectionPrompt(id: AgentClientId, origin: string) {
  const item = agentClient(id);
  return [
    `帮我把 Inspiration 项目接入 ${item.name}。连接后先读出项目名称和编号，我确认后再开始创作。`,
    `请先让我打开 ${origin}${connectionPicker(id)} 选择项目，取得专属 MCP 地址。`,
    item.steps,
    id === "chatgpt" ? "由我在浏览器完成授权。" : "令牌由我填写到客户端的私有配置。",
    "连接后请调用 check_connection，把项目名称和编号发给我核对。创作时用 list_creative_tools 查看工具参数，再用 invoke_creative_tool 调用所选操作。",
  ].join("\n\n");
}

export const creativeStarters = [
  {
    id: "trailer",
    name: "制作产品预告",
    text: [
      "为一盏便携露营灯构思一支 15 秒新品预告。先给我三个镜头的创意，再和我确认画幅、产品卖点、可用素材和交付清单。",
      "调用 check_connection 确认 Inspiration 项目，用 project.overview 查看已有角色、分镜和剧本。缺产品参考图或目标镜头时，先告诉我需要补什么，并让我确认要使用的对象。",
      "根据确认的素材准备脚本和分镜建议。对已有镜头的改动逐条提交审阅。要生成图片或视频时，先提交 generation.request 和费用估算，附上项目审阅链接，等我批准。",
      "批准后用 read_creative_run 和 job.read 查实际状态。最后给我镜头文案、已完成的结果编号和待补素材清单。",
    ].join("\n\n"),
  },
  {
    id: "continuity",
    name: "检查分镜穿帮",
    text: [
      "我在为一部雨夜短片做分镜检查。请用 Inspiration 找出相邻镜头中可能穿帮的动作和道具。",
      "先用 check_connection 确认项目，再读「镜头连续性检查」的方法说明。用 project.overview 找到项目里的镜头，让我确认要对比的两个镜头。",
      "逐镜对比持物的手、进出画方向和道具位置。每处有依据的冲突都列出镜头、原文和建议稿，保留我的剧情和台词。",
      "每条建议分别提交给我审阅，把审阅链接发回来。等我确认后再核对实际改动。",
    ].join("\n\n"),
  },
  {
    id: "footage",
    name: "寻找素材片段",
    text: [
      "请在 Inspiration 项目里找一段适合作为雨夜开场的街景。我想要有人撑伞走过、路面有灯光倒影的四到六秒素材。",
      "先核对项目并读取「素材证据检索」方法。用 library.search 查素材，区分真实画面标注、语义相似结果和台词命中。",
      "按相关程度列出候选素材名称、版本、起止时间码和依据。如果只有模糊匹配，请指出哪些片段需要我回看。",
    ].join("\n\n"),
  },
] as const;
