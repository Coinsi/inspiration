import { type ReactNode } from "react";
import { useCopyText } from "@/lib/use-copy-text";
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  Copy,
  Download,
  Terminal,
} from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { agentClient, agentClients, cliShellArgument, cliSystem, connectionPicker } from "@/lib/agentClients";
import { useCreativeMethods } from "@/lib/creativeMethods";

const script = "/cli/inspiration.py";
const examples = [
  {
    id: "check",
    name: "验证连接",
    command: "check",
    detail: "核对项目名称和编号，确认当前终端连接到了正确的项目。",
  },
  {
    id: "overview",
    name: "读取分镜",
    command: "overview",
    detail: "列出项目中的分镜、角色和剧本，取得后续操作需要的对象编号。",
  },
  {
    id: "search",
    name: "查找素材",
    command: 'search "雨夜街景" --mode annotated',
    detail: "按已有标注寻找片段，在结果中查看素材版本和时间码。",
  },
  {
    id: "tools",
    name: "查看工具",
    command: "tools",
    detail: "查看项目工具的参数。用 call 提交修改提议，在网页审阅后用 run 查看结果。",
  },
];

function CopyButton({ text, label }: { text: string; label: string }) {
  const { copyState: state, copy, fallback } = useCopyText(text);
  return (
    <div className="cli-copy-wrap">
      <button type="button" className="cli-copy" onClick={() => void copy()} aria-label={label}>
        {state === "copied" ? <Check key="check" size={15} /> : <Copy size={15} />}
        <span role="status">{state === "copied" ? "已复制" : label}</span>
      </button>
      {state === "manual" && (
        <textarea ref={fallback} aria-label="请选择并手动复制" readOnly value={text} />
      )}
    </div>
  );
}

export default function AgentCliGuide({ navigation }: { navigation: ReactNode }) {
  const [params, setParams] = useSearchParams();
  const system = cliSystem(params.get("os"));
  const windows = system === "windows";
  const active = examples.find((item) => item.id === params.get("command")) ?? examples[0];
  function update(key: string, value: string) {
    const next = new URLSearchParams(params);
    next.set(key, value);
    setParams(next, { replace: true, preventScrollReset: true });
  }
  const client = agentClient(params.get("client"));
  const methods = useCreativeMethods();
  const python = windows ? "python" : "python3";
  const origin = window.location.origin;
  const scriptUrl = cliShellArgument(origin + script, system);
  const download = windows
    ? "Invoke-WebRequest -UseBasicParsing -Uri " + scriptUrl + " -OutFile inspiration.py"
    : "curl -fsSL " + scriptUrl + " -o inspiration.py";
  const browse = python + " inspiration.py --site " + cliShellArgument(origin, system) + " methods";
  const setup = download + "\n" + browse;
  const command = python + " inspiration.py " + active.command;
  const prompt =
    "请在当前工作目录从 " +
    origin +
    script +
    " 下载 Inspiration CLI，用 Python 3 运行。先执行 " +
    browse +
    "，列出可用的创作方法让我选择。需要访问项目时，请让我在本机设置 INSPIRATION_MCP_URL 和 INSPIRATION_MCP_TOKEN，再用 check 核对项目名称。";
  return (
    <div className="cli-page">
      {navigation}
      <section className="method-width cli-hero" aria-labelledby="cli-title">
        <div className="cli-intro">
          <div className="cli-wordmark">
            <Terminal size={18} />
            Inspiration CLI
          </div>
          <h1 id="cli-title">
            在终端里
            <br />
            <em>打开创作项目</em>
          </h1>
          <p>用一条命令读取分镜、查找素材。把结果交给助手继续创作，回到项目里审阅修改。</p>
          <a className="cli-download" href={script} download="inspiration.py">
            <Download size={17} />
            下载 CLI 脚本
          </a>
          <span className="cli-runtime">Python 3.8+ · 无需额外依赖</span>
        </div>
        <div className="cli-console" aria-label="快速开始">
          <div className="cli-console-bar">
            <span>
              <Terminal size={16} />
              {windows ? "PowerShell" : "Terminal"}
            </span>
            <div className="cli-systems" role="group" aria-label="选择操作系统">
              <button type="button" aria-pressed={windows} onClick={() => update("os", "windows")}>
                Windows
              </button>
              <button type="button" aria-pressed={!windows} onClick={() => update("os", "unix")}>
                macOS / Linux
              </button>
            </div>
          </div>
          <div className="cli-console-body" key={python}>
            <div className="cli-console-action">
              <span className="cli-command-label">下载脚本</span>
              <CopyButton label="复制快速开始命令" text={setup} />
            </div>
            <pre>
              <code>{download}</code>
            </pre>
            <div className="cli-command-label">读取公开创作方法</div>
            <pre>
              <code>{browse}</code>
            </pre>
            {methods.data && (
              <div className="cli-output">
                <span>本站方法目录</span>
                {methods.data.map((item) => (
                  <Link
                    key={item.id}
                    to={
                      "/for-agents/" +
                      item.id +
                      (params.has("client") ? "?client=" + client.id : "")
                    }
                  >
                    <code>{item.id}</code>
                    {item.name}
                    <ArrowUpRight size={12} />
                  </Link>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      <div className="method-width cli-guides">
        <section className="cli-project" aria-labelledby="cli-project-title">
          <h2 id="cli-project-title">在自己的项目里使用</h2>
          <p>在项目连接页复制服务器地址和项目令牌。运行命令后，按终端提示输入。</p>
          <Link to={connectionPicker("cli") + "&os=" + system} className="cli-project-link">
            获取项目连接信息 <ArrowUpRight size={15} />
          </Link>
          <div className="cli-examples" role="group" aria-label="选择项目命令">
            {examples.map((item) => (
              <button
                type="button"
                key={item.id}
                aria-pressed={item.id === active.id}
                onClick={() => update("command", item.id)}
              >
                {item.name}
              </button>
            ))}
          </div>
          <div key={python + active.id} className="cli-example-result">
            <pre>
              <ChevronRight size={15} />
              <code>{command}</code>
            </pre>
            <p>{active.detail}</p>
            <CopyButton label="复制项目命令" text={command} />
          </div>
          <details className="cli-environment">
            <summary>让脚本复用项目连接</summary>
            <p>
              在本机环境变量 <code>INSPIRATION_MCP_URL</code> 中填写服务器地址，在{" "}
              <code>INSPIRATION_MCP_TOKEN</code>{" "}
              中填写项目令牌。随后启动的助手和脚本可以直接运行上述命令。
            </p>
          </details>
        </section>
        <section className="cli-handoff" aria-labelledby="cli-handoff-title">
          <h2 id="cli-handoff-title">交给你的助手</h2>
          <label>
            选择助手
            <select
              aria-label="选择助手"
              value={client.id}
              onChange={(ev) => update("client", ev.target.value)}
            >
              {agentClients.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          {client.id === "chatgpt" ? (
            <>
              <p>ChatGPT 网页版通过 MCP 授权连接项目。本页的 CLI 命令可以在你的本机终端运行。</p>
              <Link to="/for-agents/connect?client=chatgpt">
                打开 ChatGPT 接入指南 <ArrowRight size={15} />
              </Link>
            </>
          ) : (
            <>
              <p>
                把启动提示词发给能运行本地命令的 {client.name}。它会先列出本站的方法，供你选择。
              </p>
              <CopyButton key={client.id + python} label="复制 CLI 启动提示词" text={prompt} />
            </>
          )}
        </section>
      </div>
    </div>
  );
}
