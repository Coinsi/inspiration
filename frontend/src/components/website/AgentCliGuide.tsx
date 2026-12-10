import { useEffect, useState } from "react";
import {
  ArrowDown,
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  Download,
  Laptop,
  MessageSquareText,
  Monitor,
  Terminal,
} from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { agentClient } from "@/lib/agentClients";
import { useCreativeMethods } from "@/lib/creativeMethods";
import {
  cliBinary,
  cliDownload,
  cliLogin,
  cliDownloadTarget,
  cliSystems,
  detectCliArch,
  type CliArch,
  type CliSystem,
} from "@/lib/nativeCli";
import { useCopyText } from "@/lib/use-copy-text";
import AgentClientTabs from "./AgentClientTabs";
import MethodStill from "./MethodStill";
import "@/pages/agent-cli.css";

const systemIcons = { windows: Monitor, macos: Laptop, linux: Terminal };
const examples = [
  { id: "check", name: "验证连接", command: "check", detail: "核对当前项目的名称和编号。" },
  {
    id: "overview",
    name: "读取分镜",
    command: "overview",
    detail: "查看项目中的分镜、角色和剧本，取得对象编号。",
  },
  {
    id: "search",
    name: "查找素材",
    command: 'search "雨夜街景" --mode annotated',
    detail: "按已有标注查找片段，读取素材版本和时间码。",
  },
  {
    id: "tools",
    name: "查看工具",
    command: "tools",
    detail: "查看工具和参数。用 call 提交修改提议，审阅后用 run 查看结果。",
  },
];

function CopyButton({
  text,
  label,
  compact = false,
}: {
  text: string;
  label: string;
  compact?: boolean;
}) {
  const { copyState, copy, fallback } = useCopyText(text);
  return (
    <div className="cli-copy-wrap">
      <button
        type="button"
        className="cli-copy"
        aria-label={label}
        title={label}
        onClick={() => void copy()}
      >
        {copyState === "copied" ? <Check size={16} /> : <Copy size={16} />}
        <span aria-hidden="true">
          {copyState === "copied" ? "已复制" : compact ? "复制" : label}
        </span>
      </button>
      <span className="sr-only" role="status">
        {copyState === "copied" ? "已复制到剪贴板" : ""}
      </span>
      {copyState === "manual" && (
        <textarea ref={fallback} aria-label="请选择并手动复制" readOnly value={text} />
      )}
    </div>
  );
}

function FirstCommand({
  system,
  setup,
  clientQuery,
}: {
  system?: CliSystem;
  setup: string;
  clientQuery: string;
}) {
  const methods = useCreativeMethods();
  return (
    <section className="cli-console" aria-labelledby="cli-first-command">
      <div className="cli-console-head">
        <h2 id="cli-first-command">
          <Terminal size={18} />
          {system ? "运行第一条命令" : "查看创作方法"}
        </h2>
        {system && <span>{system === "windows" ? "PowerShell" : "Terminal"}</span>}
      </div>
      {system ? (
        <>
          <p>
            在下载目录
            {system === "windows" ? "打开终端，列出创作方法。" : "解压程序，列出创作方法。"}
          </p>
          <div className="cli-shell-line">
            <pre>
              <code>{setup}</code>
            </pre>
            <CopyButton key={setup} compact label="复制快速开始命令" text={setup} />
          </div>
        </>
      ) : (
        <p>选好电脑系统，即可查看对应的运行命令。</p>
      )}
      {methods.data?.length ? (
        <div className="cli-filmstrip" aria-label="公开创作方法">
          {methods.data.map((method) => (
            <Link
              key={method.id}
              to={"/for-agents/" + method.id + clientQuery}
              className="cli-film"
            >
              <MethodStill method={method} />
              <span>
                {method.name}
                <ArrowUpRight size={13} />
              </span>
            </Link>
          ))}
        </div>
      ) : methods.isError ? (
        <div className="cli-method-status" role="status">
          方法目录暂时无法读取。
          <button type="button" onClick={() => void methods.refetch()}>
            重新加载
          </button>
        </div>
      ) : (
        <p className="cli-method-status" role="status">
          {methods.isPending ? "正在读取创作方法…" : "暂时没有公开的创作方法。"}
        </p>
      )}
    </section>
  );
}

function AssistantGuide({
  summary,
  details,
  hasTarget,
}: {
  summary: string;
  details: string;
  hasTarget: boolean;
}) {
  const instructions = summary + "\n\n" + details;
  const [params] = useSearchParams();
  const client = agentClient(params.get("client"));
  const web = client.id === "chatgpt";
  return (
    <section className="cli-handoff connect-surface" aria-labelledby="cli-handoff-title">
      <div className="connect-toolbar cli-assistant-toolbar">
        <h2 id="cli-handoff-title">交给你的助手</h2>
        <AgentClientTabs panelId="cli-assistant-panel" />
      </div>
      <div
        id="cli-assistant-panel"
        role="tabpanel"
        aria-labelledby={"cli-assistant-panel-tab-" + client.id}
        tabIndex={0}
      >
        <div className="cli-handoff-body" key={client.id}>
          <div className="cli-assistant-intro">
            <h3>{web ? "在 ChatGPT 中连接项目" : "在 " + client.name + " 中使用 CLI"}</h3>
            <p>
              {web
                ? "ChatGPT 网页版通过 MCP 连接。在接入页选择项目，并在浏览器里确认授权。"
                : "把提示词发到允许执行本地命令的对话里。需要访问项目时，助手会请你授权。"}
            </p>
          </div>
          {web ? (
            <div className="cli-prompt cli-web-note">
              <Terminal size={20} />
              <div>
                <h4>本机终端</h4>
                <p>下载程序后，在终端登录项目即可使用。</p>
                <a href={hasTarget ? "#cli-project" : "#cli-platforms"}>
                  {hasTarget ? "项目登录与命令" : "选择电脑系统"} <ArrowDown size={14} />
                </a>
              </div>
            </div>
          ) : (
            <div className="cli-prompt">
              <div className="cli-prompt-label">
                <MessageSquareText size={15} />
                启动提示词
              </div>
              <p>{summary}</p>
              <details key={instructions}>
                <summary>
                  <span className="cli-show">查看完整提示词</span>
                  <span className="cli-hide">收起提示词</span>
                  <ChevronDown size={14} />
                </summary>
                <pre>{details}</pre>
              </details>
            </div>
          )}
          <div className="cli-assistant-action">
            {web ? (
              <Link className="cli-primary" to="/for-agents/connect?client=chatgpt">
                打开 ChatGPT 接入指南 <ArrowRight size={16} />
              </Link>
            ) : (
              <CopyButton key={instructions} label="复制 CLI 启动提示词" text={instructions} />
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

export default function AgentCliGuide() {
  const [params, setParams] = useSearchParams();
  const currentSystem = cliDownloadTarget(null);
  const system = cliDownloadTarget(params.get("os"));
  const [detectedArch, setDetectedArch] = useState<CliArch>();
  useEffect(() => {
    if (currentSystem) void detectCliArch().then(setDetectedArch);
  }, [currentSystem]);
  const requestedArch = params.get("arch");
  const arch =
    requestedArch === "arm64" || requestedArch === "amd64"
      ? requestedArch
      : (system === currentSystem && detectedArch) || (system === "macos" ? "arm64" : "amd64");
  const windows = system === "windows";
  const archNames =
    system === "macos" ? { amd64: "Intel", arm64: "Apple 芯片" } : { amd64: "x64", arm64: "ARM64" };
  const download = system && cliDownload(system, arch);
  const binary = system ? cliBinary(system) : "";
  const client = agentClient(params.get("client"));
  const active = examples.find((item) => item.id === params.get("command")) ?? examples[0];
  function update(key: string, value: string) {
    const next = new URLSearchParams(params);
    next.set(key, value);
    if (key === "os" && value !== system) next.delete("arch");
    setParams(next, { replace: true, preventScrollReset: true });
  }
  const origin = window.location.origin;
  const setup = download
    ? (windows ? "" : "tar -xzf " + download.file + "\n") + binary + " methods"
    : "";
  const login = system ? cliLogin(system, origin) : "";
  const command = binary + " " + active.command;
  const summary = system
    ? `请在当前目录下载 ${cliSystems[system]}（${archNames[arch]}）版 Inspiration CLI，列出可用的创作方法，让我选一项开始。`
    : "请为当前电脑下载合适的 Inspiration CLI，列出可用的创作方法，让我选一项开始。";
  const details = download
    ? [
        "下载地址：" + origin + download.href,
        "在下载目录运行：\n" + setup,
        "需要访问我的项目时，运行 " +
          login +
          "。等我在浏览器中确认授权，再用 " +
          binary +
          " check 核对项目名称。",
      ].join("\n\n")
    : "请在 " +
      origin +
      "/for-agents/cli 选择当前电脑的系统和处理器，按页面提供的命令运行。需要访问项目时，请让我在浏览器中确认授权。";
  return (
    <div className="cli-page">
      <div className="cli-layout">
        <section className="cli-mast" aria-labelledby="cli-title">
          <div className="cli-download-desk">
            <h1 id="cli-title">
              Inspiration <em>CLI</em>
            </h1>
            <p className="cli-deck">在终端读取分镜、查找素材，把修改提议送回项目审阅。</p>
            {!system && <p className="cli-choose-target">选择要安装 CLI 的电脑系统</p>}
            <div
              id="cli-platforms"
              tabIndex={-1}
              className="cli-platforms"
              role="group"
              aria-label="选择操作系统"
            >
              {(Object.keys(cliSystems) as CliSystem[]).map((id) => {
                const Icon = systemIcons[id];
                return (
                  <button
                    type="button"
                    aria-pressed={system === id}
                    key={id}
                    onClick={() => update("os", id)}
                  >
                    <Icon size={17} />
                    {cliSystems[id]}
                  </button>
                );
              })}
            </div>
            {system && download && (
              <>
                <fieldset className="cli-architecture">
                  <legend className="sr-only">处理器架构</legend>
                  <span aria-hidden="true">处理器</span>
                  {(["amd64", "arm64"] as const).map((id) => (
                    <label key={id}>
                      <input
                        type="radio"
                        name="cli-architecture"
                        value={id}
                        checked={arch === id}
                        onChange={() => update("arch", id)}
                      />
                      <span>{archNames[id]}</span>
                    </label>
                  ))}
                </fieldset>
                <div className="cli-actions">
                  <a className="cli-primary" href={download.href} download={download.file}>
                    <Download size={17} />
                    下载 {cliSystems[system]} 版
                  </a>
                  <a className="cli-jump" href="#cli-project">
                    项目登录与命令 <ArrowDown size={15} />
                  </a>
                </div>
                <p className="cli-meta">
                  {windows ? ".exe · 可直接双击运行" : ".tgz · 解压后运行"}
                  <a href="/cli/downloads/sha256sums.txt">SHA-256 校验值</a>
                </p>
              </>
            )}
          </div>
          <FirstCommand
            system={system}
            setup={setup}
            clientQuery={params.has("client") ? "?client=" + client.id : ""}
          />
        </section>

        <AssistantGuide summary={summary} details={details} hasTarget={!!system} />

        {system && (
          <section
            id="cli-project"
            tabIndex={-1}
            className="cli-reference"
            aria-labelledby="cli-project-title"
          >
            <h2 id="cli-project-title">在终端中使用项目</h2>
            <div className="cli-reference-columns">
              <div>
                <h3>登录项目</h3>
                <p>运行命令，在浏览器中选定项目并授权。再次登录可切换项目。</p>
                <div className="cli-command-row">
                  <code>{login}</code>
                  <CopyButton key={login} compact label="复制登录命令" text={login} />
                </div>
                <p className="cli-reference-note">
                  退出并撤销本机授权 <code>{binary} logout</code>
                </p>
              </div>
              <div>
                <h3>项目命令</h3>
                <div className="cli-examples" role="group" aria-label="选择项目命令">
                  {examples.map((item) => (
                    <button
                      type="button"
                      key={item.id}
                      aria-pressed={active.id === item.id}
                      onClick={() => update("command", item.id)}
                    >
                      {item.name}
                    </button>
                  ))}
                </div>
                <div className="cli-command-row">
                  <code>{command}</code>
                  <CopyButton key={command} compact label="复制项目命令" text={command} />
                </div>
                <p className="cli-reference-note">{active.detail}</p>
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
