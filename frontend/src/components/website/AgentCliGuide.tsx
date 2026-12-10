import { useEffect, useState } from "react";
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
import { agentClient, agentClients } from "@/lib/agentClients";
import {
  cliBinary,
  cliDownload,
  cliLogin,
  cliSystem,
  cliSystems,
  detectCliArch,
  type CliArch,
} from "@/lib/nativeCli";
import { useCreativeMethods } from "@/lib/creativeMethods";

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

export default function AgentCliGuide() {
  const [params, setParams] = useSearchParams();
  const detectedSystem = cliSystem(null);
  const system = cliSystem(params.get("os"));
  const [detectedArch, setDetectedArch] = useState<CliArch>();
  useEffect(() => {
    void detectCliArch().then(setDetectedArch);
  }, []);
  const requestedArch = params.get("arch");
  const arch =
    requestedArch === "amd64" || requestedArch === "arm64"
      ? requestedArch
      : (system === detectedSystem && detectedArch) || (system === "macos" ? "arm64" : "amd64");
  const windows = system === "windows";
  const download = cliDownload(system, arch);
  const binary = cliBinary(system);
  const client = agentClient(params.get("client"));
  const methods = useCreativeMethods();
  const active = examples.find((item) => item.id === params.get("command")) ?? examples[0];
  function update(key: string, value: string) {
    const next = new URLSearchParams(params);
    next.set(key, value);
    if (key === "os") next.delete("arch");
    setParams(next, { replace: true, preventScrollReset: true });
  }
  const origin = window.location.origin;
  const extract = windows ? "" : "tar -xzf " + download.file + "\n";
  const browse = binary + " methods";
  const setup = extract + browse;
  const login = cliLogin(system, origin);
  const command = binary + " " + active.command;
  const prompt = [
    "请从 " + origin + download.href + " 下载适合这台设备的 Inspiration CLI 到当前目录。",
    "运行以下命令列出创作方法，让我选择：\n" + setup,
    "需要我的项目时，请运行 " +
      login +
      "，让我在浏览器里选项目并确认授权。之后运行 " +
      binary +
      " check 核对项目名称。",
  ].join("\n\n");
  return (
    <div className="cli-page">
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
          <p>下载后就能查看创作方法。登录项目后，在终端读取分镜、查找素材，回到网页审阅修改。</p>
          <div className="cli-platforms" role="group" aria-label="选择操作系统">
            {Object.entries(cliSystems).map(([id, label]) => (
              <button
                type="button"
                key={id}
                aria-pressed={system === id}
                onClick={() => update("os", id)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="cli-download-row">
            <a className="cli-download" href={download.href} download={download.file}>
              <Download size={17} />
              下载 {cliSystems[system]} 版
            </a>
            <select
              aria-label="处理器架构"
              value={arch}
              onChange={(ev) => update("arch", ev.target.value)}
            >
              <option value="amd64">{system === "macos" ? "Intel 芯片" : "x64"}</option>
              <option value="arm64">{system === "macos" ? "Apple 芯片（M 系列）" : "ARM64"}</option>
            </select>
          </div>
          <span className="cli-runtime">
            {windows ? "独立可执行文件 · 可直接双击" : "独立可执行文件 · 解压后运行"}
            <a href="/cli/downloads/sha256sums.txt">SHA-256 校验值</a>
          </span>
        </div>
        <div className="cli-console" aria-label="快速开始">
          <div className="cli-console-bar">
            <span>
              <Terminal size={16} />
              {windows ? "PowerShell" : "Terminal"}
            </span>
            <span>快速开始</span>
          </div>
          <div className="cli-console-body" key={download.href}>
            <div className="cli-console-action">
              <span className="cli-command-label">
                在下载目录{windows ? "打开终端" : "解压并运行"}
              </span>
              <CopyButton label="复制快速开始命令" text={setup} />
            </div>
            <pre>
              <code>{setup}</code>
            </pre>
            {methods.data && (
              <div className="cli-output">
                <span>创作方法</span>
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
          <p>运行登录命令，在浏览器中选一个项目并允许连接。回到终端，后续命令会沿用这次授权。</p>
          <div className="cli-login-line">
            <code>{login}</code>
            <CopyButton key={login} label="复制登录命令" text={login} />
          </div>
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
          <div key={system + active.id} className="cli-example-result">
            <pre>
              <ChevronRight size={15} />
              <code>{command}</code>
            </pre>
            <p>{active.detail}</p>
            <CopyButton label="复制项目命令" text={command} />
          </div>
          <p className="cli-exit-hint">
            换项目时再次运行 <code>login</code>。运行 <code>logout</code> 可撤销这台设备的授权。
          </p>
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
              <CopyButton
                key={client.id + download.href}
                label="复制 CLI 启动提示词"
                text={prompt}
              />
            </>
          )}
        </section>
      </div>
    </div>
  );
}
